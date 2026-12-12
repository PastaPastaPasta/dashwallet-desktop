import CoreLocation
import Tauri
import UIKit
import WebKit

/// Whether the user is in the app (src/lib.rs `Presence`):
/// - "front": back from the background (`willEnterForeground`, before any prompt the return
///   brings up) or from under a system surface (`didBecomeActive`);
/// - "covered": still in the app with a system surface of ours on top (a Face ID prompt, a
///   permission alert, Control Center or Notification Center pulled down), `willResignActive`
///   with no background after it;
/// - "away": the user left (home, another app, the lock screen), `didEnterBackground`.
/// A share sheet, a photo picker or the camera are views of this app: they send nothing.
struct PresenceEvent: Encodable {
  let state: String
}

struct PastedEvent: Encodable {
  let text: String
}

struct BrightArgs: Decodable {
  var on: Bool
}

/// Where the renderer wants the system Paste button, in the web view's points (CSS pixels), or no
/// `x` to remove it.
struct PasteButtonArgs: Decodable {
  var x: Double?
  var y: Double?
  var width: Double?
  var height: Double?
  /// `#rrggbb` or `#rrggbbaa`.
  var background: String?
  var foreground: String?
  /// "label", "icon" or "iconAndLabel" (default).
  var mode: String?
}

extension DevicePlugin {
  /// Called from `load`: the presence events, and the screen brightness kept only while in front.
  func followPresence() {
    let center = NotificationCenter.default
    center.addObserver(
      self, selector: #selector(presenceCovered), name: UIApplication.willResignActiveNotification,
      object: nil)
    center.addObserver(
      self, selector: #selector(presenceAway), name: UIApplication.didEnterBackgroundNotification,
      object: nil)
    center.addObserver(
      self, selector: #selector(presenceFront), name: UIApplication.willEnterForegroundNotification,
      object: nil)
    center.addObserver(
      self, selector: #selector(presenceFront), name: UIApplication.didBecomeActiveNotification,
      object: nil)
  }

  private func send(_ next: String) {
    guard presence != next else { return }
    presence = next
    NSLog("dw-presence: %@", next)
    try? trigger("presence", data: PresenceEvent(state: next))
  }

  @objc func presenceCovered() {
    guard presence == "front" else { return }
    send("covered")
  }

  @objc func presenceAway() {
    away = true
    restoreBrightness()
    // The renderer places it again for its button on return; nothing pastes while away.
    pasteControl?.removeFromSuperview()
    pasteControl = nil
    send("away")
  }

  /// The time away ends as the app comes back (`willEnterForeground`): a lock screen's biometric
  /// prompt may keep it from becoming active for a while after that, and the user's unlock there
  /// must not be followed by a lock for the time away.
  @objc func presenceFront() {
    away = false
    if brightWanted && savedBrightness == nil { applyBrightness() }
    send("front")
  }

  // MARK: Screen brightness

  /// Full brightness and no auto-lock of the phone while `on` (a gift card's code at a till). The
  /// user's brightness comes back with `off`, and whenever the app leaves the front; it is set again
  /// on return while still on.
  @objc public func setScreenBright(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(BrightArgs.self)
    DispatchQueue.main.async {
      self.brightWanted = args.on
      if args.on && !self.away {
        self.applyBrightness()
      } else if !args.on {
        self.restoreBrightness()
      }
      invoke.resolve()
    }
  }

  private var screen: UIScreen {
    hostWebView?.window?.screen ?? UIScreen.main
  }

  func applyBrightness() {
    if savedBrightness == nil { savedBrightness = screen.brightness }
    screen.brightness = 1
    UIApplication.shared.isIdleTimerDisabled = true
    NSLog("dw-bright: on (was %.2f)", Double(savedBrightness ?? -1))
  }

  func restoreBrightness() {
    if let saved = savedBrightness {
      screen.brightness = saved
      savedBrightness = nil
      NSLog("dw-bright: restored %.2f", Double(saved))
    }
    UIApplication.shared.isIdleTimerDisabled = false
  }

  // MARK: Settings

  /// The app's page in the Settings app (a camera or location permission to turn back on).
  @objc public func openAppSettings(_ invoke: Invoke) {
    DispatchQueue.main.async {
      guard let url = URL(string: UIApplication.openSettingsURLString) else {
        invoke.resolve(["opened": false])
        return
      }
      UIApplication.shared.open(url) { opened in invoke.resolve(["opened": opened]) }
    }
  }

  // MARK: Paste

  /// Whether the pasteboard holds text, without reading it: no prompt, no banner.
  @objc public func pasteHint(_ invoke: Invoke) {
    DispatchQueue.main.async {
      invoke.resolve(["hasText": UIPasteboard.general.hasStrings])
    }
  }

  /// The pasteboard's text. iOS 16 and later ask the user first ("Allow Paste") unless the app's
  /// "Paste from Other Apps" setting allows it, and answer nothing when refused; iOS 15 reads it
  /// and shows the "pasted from" banner.
  @objc public func pasteText(_ invoke: Invoke) {
    DispatchQueue.main.async {
      let board = UIPasteboard.general
      guard board.hasStrings, let text = board.string else {
        invoke.resolve([:])
        return
      }
      invoke.resolve(["text": text])
    }
  }

  /// iOS 16 and later: the system's own Paste button (`UIPasteControl`) over the renderer's, at
  /// `x`/`y`/`width`/`height` in the web view. One tap pastes, with no prompt: the text arrives as
  /// a `pasted` event. No `x`: removes it. Answers whether it is shown.
  @objc public func pasteButton(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(PasteButtonArgs.self)
    DispatchQueue.main.async {
      self.pasteControl?.removeFromSuperview()
      self.pasteControl = nil
      guard #available(iOS 16.0, *), let x = args.x, let y = args.y, let width = args.width,
        let height = args.height, width > 0, height > 0, let host = self.hostWebView
      else {
        invoke.resolve(["shown": false])
        return
      }
      let target = self.pasteTarget ?? PasteTarget()
      target.pasted = { [weak self] text in
        try? self?.trigger("pasted", data: PastedEvent(text: text))
      }
      if target.superview !== host {
        target.isHidden = true
        host.addSubview(target)
      }
      self.pasteTarget = target
      var conf = UIPasteControl.Configuration()
      conf.cornerStyle = .capsule
      switch args.mode {
      case "label": conf.displayMode = .labelOnly
      case "icon": conf.displayMode = .iconOnly
      default: conf.displayMode = .iconAndLabel
      }
      if let c = args.background.flatMap(Self.color) { conf.baseBackgroundColor = c }
      if let c = args.foreground.flatMap(Self.color) { conf.baseForegroundColor = c }
      let control = UIPasteControl(configuration: conf)
      control.target = target
      control.frame = CGRect(x: x, y: y, width: width, height: height)
      host.addSubview(control)
      self.pasteControl = control
      invoke.resolve(["shown": true])
    }
  }

  static func color(_ hex: String) -> UIColor? {
    var s = hex.trimmingCharacters(in: .whitespaces)
    if s.hasPrefix("#") { s.removeFirst() }
    guard s.count == 6 || s.count == 8, let v = UInt64(s, radix: 16) else { return nil }
    let rgba = s.count == 6 ? (v << 8) | 0xff : v
    return UIColor(
      red: CGFloat((rgba >> 24) & 0xff) / 255, green: CGFloat((rgba >> 16) & 0xff) / 255,
      blue: CGFloat((rgba >> 8) & 0xff) / 255, alpha: CGFloat(rgba & 0xff) / 255)
  }

  // MARK: Location

  /// Where the device is, once, at about a hundred metres: "found" with `lat`/`lon`, "denied" (the
  /// user or a restriction said no; asked once, then Settings), or "unavailable" (no fix within
  /// 20 s of permission, location services off).
  @objc public func locate(_ invoke: Invoke) {
    DispatchQueue.main.async {
      // One fix at a time: an earlier call still waiting answers "unavailable" now.
      self.locating?.cancel()
      var once: LocateOnce?
      once = LocateOnce { [weak self] reply in
        invoke.resolve(reply)
        if let self, self.locating === once { self.locating = nil }
      }
      self.locating = once
      once?.start()
    }
  }
}

/// What a `UIPasteControl` pastes into: hidden, it takes plain text and hands it on.
final class PasteTarget: UIView {
  var pasted: (String) -> Void = { _ in }

  override init(frame: CGRect) {
    super.init(frame: frame)
    pasteConfiguration = UIPasteConfiguration(forAccepting: NSString.self)
  }

  required init?(coder: NSCoder) { nil }

  override func canPaste(_ itemProviders: [NSItemProvider]) -> Bool {
    itemProviders.contains { $0.canLoadObject(ofClass: NSString.self) }
  }

  override func paste(itemProviders: [NSItemProvider]) {
    guard let provider = itemProviders.first(where: { $0.canLoadObject(ofClass: NSString.self) })
    else { return }
    _ = provider.loadObject(ofClass: NSString.self) { [weak self] value, _ in
      guard let text = value as? String else { return }
      DispatchQueue.main.async { self?.pasted(text) }
    }
  }
}

/// One location fix behind the when-in-use permission (NSLocationWhenInUseUsageDescription).
final class LocateOnce: NSObject, CLLocationManagerDelegate {
  private let manager = CLLocationManager()
  private var reply: (([String: Any]) -> Void)?
  private var asked = false
  private var requested = false
  private var prompting = false

  init(reply: @escaping ([String: Any]) -> Void) {
    self.reply = reply
    super.init()
  }

  func start() {
    manager.desiredAccuracy = kCLLocationAccuracyHundredMeters
    // Location services off for the whole phone: the app's own setting cannot help. Asked off the
    // main thread, which the check may hold up.
    DispatchQueue.global(qos: .userInitiated).async {
      let on = CLLocationManager.locationServicesEnabled()
      DispatchQueue.main.async {
        guard on else { return self.finish(["kind": "unavailable"]) }
        // The delegate hears the current authorization at once (iOS 14+), which starts the fix.
        self.manager.delegate = self
      }
    }
  }

  func cancel() {
    finish(["kind": "unavailable"])
  }

  private func endPrompt() {
    if prompting {
      prompting = false
      OwnPrompts.end()
    }
  }

  private func finish(_ value: [String: Any]) {
    endPrompt()
    guard let reply else { return }
    self.reply = nil
    manager.delegate = nil
    NSLog("dw-locate: %@", (value["kind"] as? String) ?? "?")
    reply(value)
  }

  func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
    if manager.authorizationStatus != .notDetermined { endPrompt() }
    switch manager.authorizationStatus {
    case .notDetermined:
      guard !asked else { return }
      asked = true
      // Its alert is the app's own: no switcher cover while it is up.
      OwnPrompts.begin()
      prompting = true
      manager.requestWhenInUseAuthorization()
    case .denied, .restricted:
      finish(["kind": "denied"])
    default:
      guard !requested else { return }
      requested = true
      manager.requestLocation()
      DispatchQueue.main.asyncAfter(deadline: .now() + 20) { [weak self] in
        self?.finish(["kind": "unavailable"])
      }
    }
  }

  func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
    guard let at = locations.last else { return }
    finish(["kind": "found", "lat": at.coordinate.latitude, "lon": at.coordinate.longitude])
  }

  func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
    // `locationUnknown` is a transient miss: a later update or the timeout answers.
    if let e = error as? CLError, e.code == .locationUnknown { return }
    if let e = error as? CLError, e.code == .denied {
      finish(["kind": "denied"])
    } else {
      finish(["kind": "unavailable"])
    }
  }
}

import Tauri
import UIKit
import WebKit

/// The app's own system prompts in flight (a biometric prompt, the location permission alert):
/// iOS resigns the app for them, but the user has not left it, so no switcher cover goes up.
/// Main thread only.
enum OwnPrompts {
  static private(set) var count = 0
  static func begin() { count += 1 }
  static func end() { count = max(0, count - 1) }
}

extension DevicePlugin {
  /// The app switcher keeps a snapshot of the window as the app leaves, and shows the live window
  /// while it is open: both must show the launch screen (the Dash mark on the app's background,
  /// light and dark), never a balance, an address, a code or a PIN. The cover goes up as the app
  /// resigns, unless one of its own prompts is the cause, and always as it enters the background.
  /// It comes off when the app is active again; after a time away past Auto-Lock it waits for the
  /// lock screen to be drawn first, so no frame of the wallet shows. The user's own screenshots in
  /// the app are untouched: the cover is up only while the app is not active.
  func followSnapshots() {
    let center = NotificationCenter.default
    center.addObserver(
      self, selector: #selector(snapshotResigning),
      name: UIApplication.willResignActiveNotification, object: nil)
    center.addObserver(
      self, selector: #selector(snapshotBackground),
      name: UIApplication.didEnterBackgroundNotification, object: nil)
    center.addObserver(
      self, selector: #selector(snapshotActive),
      name: UIApplication.didBecomeActiveNotification, object: nil)
  }

  @objc func snapshotResigning() {
    guard OwnPrompts.count == 0 else { return }
    showSnapshotCover()
  }

  @objc func snapshotBackground() {
    backgroundSince = Date()
    showSnapshotCover()
  }

  @objc func snapshotActive() {
    let away = backgroundSince.map { Date().timeIntervalSince($0) }
    backgroundSince = nil
    guard snapshotCover != nil else { return }
    let generation = coverGeneration
    if let away, Self.lockDue(after: away) {
      waitForLockScreen(generation: generation, deadline: Date().addingTimeInterval(1.5))
    } else {
      hideSnapshotCover(generation: generation)
    }
  }

  private func showSnapshotCover() {
    coverGeneration += 1
    guard snapshotCover == nil, let window = hostWebView?.window else { return }
    let cover =
      UIStoryboard(name: "LaunchScreen", bundle: nil).instantiateInitialViewController()?.view
      ?? UIView()
    if cover.backgroundColor == nil {
      cover.backgroundColor = UIColor(named: "LaunchBackground") ?? .systemBackground
    }
    cover.frame = window.bounds
    cover.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    window.addSubview(cover)
    snapshotCover = cover
  }

  private func hideSnapshotCover(generation: Int) {
    guard generation == coverGeneration, let cover = snapshotCover else { return }
    snapshotCover = nil
    UIView.animate(
      withDuration: 0.12, delay: 0, options: .curveEaseOut, animations: { cover.alpha = 0 },
      completion: { _ in cover.removeFromSuperview() })
  }

  /// Polls the page until the lock screen is in the DOM (the shell locks the vault as the app comes
  /// back; the renderer draws the lock screen a moment later), then lifts the cover one frame on.
  private func waitForLockScreen(generation: Int, deadline: Date) {
    guard generation == coverGeneration, let webview = hostWebView else { return }
    webview.evaluateJavaScript(
      "!!document.querySelector('[data-testid=\"lock-screen\"]')"
    ) { [weak self] value, _ in
      guard let self else { return }
      if (value as? Bool) == true || Date() >= deadline {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) {
          self.hideSnapshotCover(generation: generation)
        }
      } else {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) {
          self.waitForLockScreen(generation: generation, deadline: deadline)
        }
      }
    }
  }

  /// Whether `away` seconds pass the Auto-Lock the user set (`<data root>/settings.json`
  /// `autoLockSecs`, written by dw-app; a phone's default is 60, `null` is never).
  static func lockDue(after away: TimeInterval) -> Bool {
    guard
      let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)
        .first,
      let bundle = Bundle.main.bundleIdentifier
    else { return away >= 60 }
    let file = support.appendingPathComponent(bundle).appendingPathComponent("settings.json")
    guard let data = try? Data(contentsOf: file),
      let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    else { return away >= 60 }
    guard let value = json["autoLockSecs"] else { return away >= 60 }
    guard let secs = value as? Double else { return false }
    return away >= secs
  }

  /// Third-party keyboards never see what is typed in the app (a recovery phrase, a passphrase,
  /// an address): `application(_:shouldAllowExtensionPointIdentifier:)` refuses the keyboard
  /// extension point on tao's app delegate. Added here, as the plugin is made, before
  /// UIApplicationMain makes the delegate; nothing in the generated Xcode project changes, so
  /// `tauri ios init` cannot drop it.
  func refuseKeyboardExtensions() {
    guard let appDelegate: AnyClass = NSClassFromString("AppDelegate") else {
      NSLog("dw-device: no AppDelegate class; keyboard extensions not refused")
      return
    }
    let refuse: @convention(block) (AnyObject, UIApplication, UIApplication.ExtensionPointIdentifier)
      -> Bool = { _, _, point in point != .keyboard }
    let added = class_addMethod(
      appDelegate,
      #selector(UIApplicationDelegate.application(_:shouldAllowExtensionPointIdentifier:)),
      imp_implementationWithBlock(refuse), "B@:@@")
    NSLog("dw-device: keyboard extensions refused: %@", added ? "yes" : "already handled")
  }
}

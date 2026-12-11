import SwiftRs
import Tauri
import UIKit
import WebKit

struct PingArgs: Decodable {
  var value: String?
}

struct BarArgs: Decodable {
  /// "light": light icons (a dark app); "dark": dark icons.
  var style: String
}

struct SecureArgs: Decodable {
  var on: Bool
}

struct ShareArgs: Decodable {
  var title: String?
  var text: String?
  var url: String?
  /// A file in the app's caches `share/` directory (src/lib.rs writes it).
  var path: String?
  var mimeType: String?
}

/// DashPay's iOS shims (src/lib.rs). android/src/main/java/DevicePlugin.kt has the same methods.
class DevicePlugin: Plugin {
  private var secure = false
  private var inactive = false
  private var cover: UIView?

  override func load(webview: WKWebView) {
    // The window's own background shows until the page paints: no white flash.
    webview.isOpaque = false
    webview.backgroundColor = .clear
    // The web view reports env(safe-area-inset-*) itself (viewport-fit=cover): no CSS variables.
    webview.scrollView.contentInsetAdjustmentBehavior = .never
    let center = NotificationCenter.default
    // applicationState is still .active while willResignActive is posted, and the app switcher's
    // snapshot is taken after didEnterBackground: the events themselves say "inactive".
    center.addObserver(
      self, selector: #selector(resignActive), name: UIApplication.willResignActiveNotification,
      object: nil)
    center.addObserver(
      self, selector: #selector(resignActive), name: UIApplication.didEnterBackgroundNotification,
      object: nil)
    center.addObserver(
      self, selector: #selector(becomeActive), name: UIApplication.didBecomeActiveNotification,
      object: nil)
    center.addObserver(
      self, selector: #selector(updateCover), name: UIScreen.capturedDidChangeNotification,
      object: nil)
    installQuickActions()
  }

  /// Home-screen quick actions (Info.ios.plist `UIApplicationShortcutItems`): each item's type is a
  /// `dashwallet://shortcut/…` link, opened as the app's own link so it reaches the deep-link
  /// intake (RunEvent::Opened) like any other. Tauri's app delegate has no handler: one is added.
  private func installQuickActions() {
    guard let delegate = UIApplication.shared.delegate,
      let delegateClass = object_getClass(delegate)
    else { return }
    let selector = #selector(
      UIApplicationDelegate.application(_:performActionFor:completionHandler:))
    let handler: @convention(block)
      (AnyObject, UIApplication, UIApplicationShortcutItem, @escaping (Bool) -> Void) -> Void = {
        _, app, item, done in
        guard let url = URL(string: item.type) else { return done(false) }
        app.open(url, options: [:], completionHandler: done)
      }
    let types = "v@:@@@?"
    class_addMethod(delegateClass, selector, imp_implementationWithBlock(handler), types)
  }

  @objc public func ping(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(PingArgs.self)
    invoke.resolve(["value": args.value ?? ""])
  }

  /// What this device has.
  @objc public func info(_ invoke: Invoke) {
    let camera = UIImagePickerController.isSourceTypeAvailable(.camera)
    invoke.resolve(["haptics": UIDevice.current.userInterfaceIdiom == .phone, "camera": camera])
  }

  /// The status bar follows the window's interface style.
  @objc public func setStatusBar(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(BarArgs.self)
    DispatchQueue.main.async {
      self.window()?.overrideUserInterfaceStyle = args.style == "light" ? .dark : .light
      invoke.resolve()
    }
  }

  /// iOS cannot block a screenshot. While on: the app switcher's snapshot and any screen recording,
  /// mirroring or AirPlay show a cover instead of the window.
  @objc public func setSecure(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(SecureArgs.self)
    DispatchQueue.main.async {
      self.secure = args.on
      self.updateCover()
      invoke.resolve()
    }
  }

  @objc private func resignActive() {
    inactive = true
    updateCover()
  }

  @objc private func becomeActive() {
    inactive = false
    updateCover()
  }

  @objc private func updateCover() {
    let hide = secure && (inactive || UIScreen.main.isCaptured)
    guard let window = window() else { return }
    if hide && cover == nil {
      // Opaque, in the launch screen's colour: a blur can leave large words readable.
      let plain = UIView(frame: window.bounds)
      plain.backgroundColor = UIColor(named: "LaunchBackground") ?? .systemBackground
      plain.autoresizingMask = [.flexibleWidth, .flexibleHeight]
      window.addSubview(plain)
      cover = plain
    } else if !hide {
      cover?.removeFromSuperview()
      cover = nil
    }
  }

  /// The share sheet; answers "shared" when the user completed an activity, "cancelled" otherwise.
  @objc public func share(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(ShareArgs.self)
    var items: [Any] = []
    if let text = args.text { items.append(text) }
    if let url = args.url.flatMap(URL.init(string:)) { items.append(url) }
    if let path = args.path { items.append(URL(fileURLWithPath: path)) }
    DispatchQueue.main.async {
      guard let root = self.window()?.rootViewController else {
        invoke.reject("no window")
        return
      }
      let sheet = UIActivityViewController(activityItems: items, applicationActivities: nil)
      if let title = args.title { sheet.setValue(title, forKey: "subject") }
      sheet.popoverPresentationController?.sourceView = root.view
      sheet.popoverPresentationController?.sourceRect = CGRect(
        x: root.view.bounds.midX, y: root.view.bounds.midY, width: 0, height: 0)
      sheet.completionWithItemsHandler = { _, completed, _, _ in
        invoke.resolve(["outcome": completed ? "shared" : "cancelled"])
      }
      root.present(sheet, animated: true)
    }
  }

  private func window() -> UIWindow? {
    UIApplication.shared.connectedScenes
      .compactMap { $0 as? UIWindowScene }
      .flatMap { $0.windows }
      .first { $0.isKeyWindow } ?? UIApplication.shared.windows.first
  }
}

@_cdecl("init_plugin_dw_device")
func initPlugin() -> Plugin {
  return DevicePlugin()
}

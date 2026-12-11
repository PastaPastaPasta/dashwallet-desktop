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

struct ShortcutArg: Decodable {
  let id: String
  let title: String
  let url: String
}

struct ShortcutsArgs: Decodable {
  let shortcuts: [ShortcutArg]
}

struct ThemeArgs: Decodable {
  /// "light", "dark" or "system".
  var theme: String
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
class DevicePlugin: Plugin, UIGestureRecognizerDelegate {
  private var secure = false
  private var cover: UIView?

  override func load(webview: WKWebView) {
    // The window's own background shows until the page paints: no white flash.
    webview.isOpaque = false
    webview.backgroundColor = .clear
    // The web view reports env(safe-area-inset-*) itself (viewport-fit=cover): no CSS variables.
    webview.scrollView.contentInsetAdjustmentBehavior = .never
    let center = NotificationCenter.default
    // Covered as soon as the app starts to leave (the app switcher's snapshot comes after
    // willResignActive, when applicationState may still read `.active`), uncovered when active.
    center.addObserver(
      self, selector: #selector(resigning), name: UIApplication.willResignActiveNotification,
      object: nil)
    center.addObserver(
      self, selector: #selector(resigning), name: UIApplication.didEnterBackgroundNotification,
      object: nil)
    center.addObserver(
      self, selector: #selector(becameActive), name: UIApplication.didBecomeActiveNotification,
      object: nil)
    center.addObserver(
      self, selector: #selector(updateCover), name: UIScreen.capturedDidChangeNotification,
      object: nil)
    installQuickActions()
    followKeyboard(webview)
    installBackSwipe(webview)
  }

  // MARK: back swipe

  /// A swipe in from the left edge goes back, the page following the finger as in a navigation
  /// controller. The renderer keeps one history entry while it can go back (`installSystemBack` in
  /// app/navigation.ts), so `canGoBack` says whether there is anything to go back to, and
  /// `history.back()` runs the renderer's own back. WebKit's own swipe stays off: it skips entries a
  /// script pushed outside a tap, which the guard entry often is.
  ///
  /// The previous page does not exist until the renderer shows it, so while the finger moves a
  /// snapshot of the current page slides over the canvas colour; on release the renderer goes back
  /// under the snapshot, which slides away. A cancelled swipe slides back. As on iOS, a tab's root
  /// has no back swipe: the renderer marks what back would do (`data-back` on <html>), and a swipe
  /// that would only switch to the Home tab does nothing.
  private weak var swipedWebView: WKWebView?
  private var swipePage: UIView?
  private var swipeRefused = false
  private var swipeBackdrop: UIView?
  private static let swipeEdge: CGFloat = 24

  private func installBackSwipe(_ webview: WKWebView) {
    swipedWebView = webview
    let pan = UIPanGestureRecognizer(target: self, action: #selector(backSwipe(_:)))
    // It only watches until it starts: the page gets every other touch.
    pan.cancelsTouchesInView = false
    pan.delaysTouchesEnded = false
    pan.delegate = self
    DispatchQueue.main.async { (webview.superview ?? webview).addGestureRecognizer(pan) }
  }

  func gestureRecognizerShouldBegin(_ recognizer: UIGestureRecognizer) -> Bool {
    guard let pan = recognizer as? UIPanGestureRecognizer, let view = pan.view,
      let webview = swipedWebView, webview.canGoBack
    else { return false }
    let start = pan.location(in: view).x - pan.translation(in: view).x
    let velocity = pan.velocity(in: view)
    return start <= Self.swipeEdge && velocity.x > abs(velocity.y)
  }

  func gestureRecognizer(
    _ recognizer: UIGestureRecognizer,
    shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer
  ) -> Bool { true }

  @objc private func backSwipe(_ pan: UIPanGestureRecognizer) {
    guard let webview = swipedWebView, let host = webview.superview else { return }
    let width = max(webview.bounds.width, 1)
    let moved = max(0, pan.translation(in: host).x)
    if pan.state == .began { swipeRefused = false }
    if swipeRefused { return }
    switch pan.state {
    case .began:
      webview.evaluateJavaScript("document.documentElement.dataset.back ?? ''") { [weak self] value, _ in
        guard let self, (value as? String) == "tab" else { return }
        // Only a tab switch: drop the slide without going back.
        self.swipeRefused = true
        let page = self.swipePage
        let backdrop = self.swipeBackdrop
        self.swipePage = nil
        self.swipeBackdrop = nil
        UIView.animate(
          withDuration: 0.15, animations: { page?.transform = .identity },
          completion: { _ in
            page?.removeFromSuperview()
            backdrop?.removeFromSuperview()
          })
      }
      guard let page = webview.snapshotView(afterScreenUpdates: false) else { return }
      let backdrop = UIView(frame: webview.frame)
      backdrop.backgroundColor = UIColor(named: "LaunchBackground") ?? .systemBackground
      page.frame = webview.frame
      page.layer.shadowColor = UIColor.black.cgColor
      page.layer.shadowOpacity = 0.25
      page.layer.shadowRadius = 8
      page.layer.shadowOffset = CGSize(width: -2, height: 0)
      host.addSubview(backdrop)
      host.addSubview(page)
      swipeBackdrop = backdrop
      swipePage = page
    case .changed:
      swipePage?.transform = CGAffineTransform(translationX: moved, y: 0)
    case .ended where moved > width * 0.3 || pan.velocity(in: host).x > 600:
      webview.evaluateJavaScript("history.back()", completionHandler: nil)
      swipeBackdrop?.removeFromSuperview()
      swipeBackdrop = nil
      let page = swipePage
      swipePage = nil
      UIView.animate(
        withDuration: 0.22, delay: 0, options: .curveEaseOut,
        animations: { page?.transform = CGAffineTransform(translationX: width, y: 0) },
        completion: { _ in page?.removeFromSuperview() })
    case .ended, .cancelled, .failed:
      let page = swipePage
      let backdrop = swipeBackdrop
      swipePage = nil
      swipeBackdrop = nil
      UIView.animate(
        withDuration: 0.2, delay: 0, options: .curveEaseOut,
        animations: { page?.transform = .identity },
        completion: { _ in
          page?.removeFromSuperview()
          backdrop?.removeFromSuperview()
        })
    default:
      break
    }
  }

  /// iOS 17+: the web view ends at the keyboard's top edge through the keyboard layout guide, which
  /// also follows a hardware keyboard's bar, ignores an undocked iPad keyboard and animates with the
  /// keyboard. Left under the keyboard, WebKit scrolls the whole document to show the field.
  /// Earlier systems: shell/ios.rs resizes the web view on UIKeyboardWillChangeFrame.
  private func followKeyboard(_ webview: WKWebView) {
    guard #available(iOS 17.0, *) else { return }
    DispatchQueue.main.async {
      guard let host = webview.superview else { return }
      // Without a keyboard the guide's top is the view's bottom, not the home indicator's top.
      host.keyboardLayoutGuide.usesBottomSafeArea = false
      webview.translatesAutoresizingMaskIntoConstraints = false
      NSLayoutConstraint.activate([
        webview.leadingAnchor.constraint(equalTo: host.leadingAnchor),
        webview.trailingAnchor.constraint(equalTo: host.trailingAnchor),
        webview.topAnchor.constraint(equalTo: host.topAnchor),
        webview.bottomAnchor.constraint(equalTo: host.keyboardLayoutGuide.topAnchor),
      ])
    }
    keyboardWebView = webview
    NotificationCenter.default.addObserver(
      self, selector: #selector(keyboardWillChange(_:)),
      name: UIResponder.keyboardWillChangeFrameNotification, object: nil)
  }

  private weak var keyboardWebView: WKWebView?
  private var keyboardOpen = false

  /// The page learns that a keyboard covers the bottom of the screen (`data-keyboard` on <html>):
  /// the web view already ends above it, so the visual viewport says nothing, and the phone layout
  /// hides the tab bar and the home indicator's margin while it is up.
  @objc private func keyboardWillChange(_ note: Notification) {
    guard let webview = keyboardWebView,
      let end = (note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? NSValue)?.cgRectValue,
      let screen = webview.window?.screen
    else { return }
    let open = end.height > 0 && end.minY < screen.bounds.height - 1
    guard open != keyboardOpen else { return }
    keyboardOpen = open
    let js =
      open
      ? "document.documentElement.setAttribute('data-keyboard', '')"
      : "document.documentElement.removeAttribute('data-keyboard')"
    webview.evaluateJavaScript(js, completionHandler: nil)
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

  /// Whether the app is active now (shell::mobile's Auto-Lock in the background).
  @objc public func foreground(_ invoke: Invoke) {
    DispatchQueue.main.async {
      invoke.resolve(["active": UIApplication.shared.applicationState == .active])
    }
  }

  /// What this device has.
  @objc public func info(_ invoke: Invoke) {
    let camera = UIImagePickerController.isSourceTypeAvailable(.camera)
    // Dynamic Type against the default body size (17 pt).
    let textScale = UIFontMetrics(forTextStyle: .body).scaledValue(for: 17) / 17
    invoke.resolve([
      "haptics": UIDevice.current.userInterfaceIdiom == .phone, "camera": camera,
      "textScale": textScale,
    ])
  }

  /// The status bar's style itself (Info.ios.plist sets UIViewControllerBasedStatusBarAppearance
  /// to false): the window's interface style would also flip the page's prefers-color-scheme.
  @objc public func setStatusBar(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(BarArgs.self)
    DispatchQueue.main.async {
      let style: UIStatusBarStyle = args.style == "light" ? .lightContent : .darkContent
      UIApplication.shared.setStatusBarStyle(style, animated: true)
      invoke.resolve()
    }
  }

  /// Android hands the taps from before shell::mobile listened over here; on iOS the notification
  /// plugin's delegate reports a tap with the notification's id (a cold tap is still to be checked
  /// on a device, docs/mobile.md).
  @objc public func launchNotification(_ invoke: Invoke) {
    invoke.resolve(["ids": []])
  }

  /// The home-screen quick actions, titled in the user's language. Each item's type is its link,
  /// which the quick-action handler opens.
  @objc public func setShortcuts(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(ShortcutsArgs.self)
    let symbols = ["receive": "arrow.down", "send": "arrow.up", "scan": "qrcode.viewfinder"]
    DispatchQueue.main.async {
      UIApplication.shared.shortcutItems = args.shortcuts.map { s in
        UIApplicationShortcutItem(
          type: s.url, localizedTitle: s.title, localizedSubtitle: nil,
          icon: symbols[s.id].map { UIApplicationShortcutIcon(systemImageName: $0) },
          userInfo: nil)
      }
      invoke.resolve()
    }
  }

  /// The app's appearance: the window's interface style (the web view's prefers-color-scheme
  /// follows it, as the renderer's own theme does).
  @objc public func setTheme(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(ThemeArgs.self)
    DispatchQueue.main.async {
      self.window()?.overrideUserInterfaceStyle =
        args.theme == "dark" ? .dark : args.theme == "light" ? .light : .unspecified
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

  private var resigned = false

  @objc private func becameActive() {
    resigned = false
    updateCover()
  }

  @objc private func resigning() {
    resigned = true
    updateCover()
  }

  @objc private func updateCover() {
    let hide = secure && (resigned || UIScreen.main.isCaptured)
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
      guard var root = self.window()?.rootViewController else {
        invoke.reject("no window")
        return
      }
      // Present over whatever is already up (a sheet, an alert), or `present` does nothing.
      while let top = root.presentedViewController { root = top }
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

// Drives a running macOS app through the Accessibility API, for the installed-app release smoke on
// a GitHub macOS runner (never on a developer's Mac). WKWebView has no WebDriver, but its content
// is in the accessibility tree: elements are found by their visible text or label.
//
//   ax trusted
//   ax dump PID FILE
//   ax wait PID REGEX [SECONDS]              an element whose text matches
//   ax press PID REGEX [SECONDS] [ROLE]      AXPress the first enabled match (buttons first)
//   ax set PID FIELD TEXT                    FIELD: secure:N, textarea:N, field:N or field:REGEX
//   ax texts PID REGEX                       static texts that match, one per line, in tree order
//   ax buttons PID REGEX                     button titles that match
//   ax key PID CODE [cmd,shift,...]          one key press posted to the app
//   ax type PID TEXT                         key events for TEXT
//   ax sheet-press PID REGEX [SECONDS]       AXPress a button of an open sheet or dialog
//   ax sheet-select PID REGEX [SECONDS]      select the row of an open sheet whose text matches
//   ax clip-png PID FILE                     put FILE (a PNG) on the general pasteboard
import AppKit
import ApplicationServices
import Foundation

func attr(_ e: AXUIElement, _ name: String) -> AnyObject? {
    var v: AnyObject?
    return AXUIElementCopyAttributeValue(e, name as CFString, &v) == .success ? v : nil
}
func str(_ e: AXUIElement, _ name: String) -> String {
    if let s = attr(e, name) as? String { return s }
    if let n = attr(e, name) as? NSNumber { return n.stringValue }
    return ""
}
func role(_ e: AXUIElement) -> String { str(e, kAXRoleAttribute) }
func subrole(_ e: AXUIElement) -> String { str(e, kAXSubroleAttribute) }
func label(_ e: AXUIElement) -> String {
    [kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute, kAXHelpAttribute, kAXPlaceholderValueAttribute]
        .map { str(e, $0) }.filter { !$0.isEmpty }.joined(separator: " | ")
}
/// Whether any one of the element's texts matches, or all of them joined.
func hit(_ r: NSRegularExpression, _ e: AXUIElement) -> Bool {
    let parts = [kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute, kAXHelpAttribute, kAXPlaceholderValueAttribute].map { str(e, $0) }
    return parts.contains { !$0.isEmpty && matches(r, $0) } || matches(r, label(e))
}
func enabled(_ e: AXUIElement) -> Bool { (attr(e, kAXEnabledAttribute) as? Bool) ?? true }

func walk(_ e: AXUIElement, depth: Int = 0, _ visit: (AXUIElement, Int) -> Void) {
    visit(e, depth)
    guard depth < 80, let kids = attr(e, kAXChildrenAttribute) as? [AXUIElement] else { return }
    for k in kids { walk(k, depth: depth + 1, visit) }
}
func all(_ pid: pid_t) -> [AXUIElement] {
    let app = AXUIElementCreateApplication(pid)
    var out: [AXUIElement] = []
    for w in (attr(app, kAXWindowsAttribute) as? [AXUIElement]) ?? [] { walk(w) { e, _ in out.append(e) } }
    return out
}
func re(_ p: String) -> NSRegularExpression { try! NSRegularExpression(pattern: p, options: [.caseInsensitive]) }
func matches(_ r: NSRegularExpression, _ s: String) -> Bool { r.firstMatch(in: s, range: NSRange(s.startIndex..., in: s)) != nil }

func poll<T>(_ seconds: Double, _ probe: () -> T?) -> T? {
    let until = Date().addingTimeInterval(seconds)
    repeat {
        if let v = probe() { return v }
        usleep(250_000)
    } while Date() < until
    return nil
}

let pressable: Set<String> = ["AXButton", "AXCheckBox", "AXRadioButton", "AXLink", "AXMenuItem", "AXPopUpButton", "AXTab", "AXDisclosureTriangle"]

func post(_ pid: pid_t, _ code: CGKeyCode, _ flags: CGEventFlags = [], unicode: UInt16? = nil) {
    let src = CGEventSource(stateID: .hidSystemState)
    for down in [true, false] {
        guard let ev = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: down) else { continue }
        ev.flags = flags
        if var c = unicode { ev.keyboardSetUnicodeString(stringLength: 1, unicodeString: &c) }
        ev.postToPid(pid)
        usleep(12_000)
    }
}
func typeText(_ pid: pid_t, _ text: String) {
    for ch in text.utf16 { post(pid, 0, unicode: ch) }
}
/// Select all and delete in the focused field.
func clearField(_ pid: pid_t) {
    post(pid, 0, .maskCommand)
    post(pid, 51)
}

func findField(_ pid: pid_t, _ spec: String) -> AXUIElement? {
    let parts = spec.split(separator: ":", maxSplits: 1).map(String.init)
    let kind = parts[0], arg = parts.count > 1 ? parts[1] : "0"
    let els = all(pid)
    let fields: [AXUIElement]
    switch kind {
    case "secure": fields = els.filter { subrole($0) == "AXSecureTextField" }
    case "textarea": fields = els.filter { role($0) == "AXTextArea" }
    default: fields = els.filter { (role($0) == "AXTextField" || role($0) == "AXComboBox") && subrole($0) != "AXSecureTextField" }
    }
    if let n = Int(arg) { return n < fields.count ? fields[n] : nil }
    let r = re(arg)
    return fields.first { matches(r, label($0)) }
}

let a = CommandLine.arguments
func die(_ m: String) -> Never { FileHandle.standardError.write("ax: \(m)\n".data(using: .utf8)!); exit(1) }
guard a.count >= 2 else { die("usage") }
if a[1] == "trusted" { print(AXIsProcessTrusted()); exit(AXIsProcessTrusted() ? 0 : 1) }
guard a.count >= 3, let pid = pid_t(a[2]) else { die("need a pid") }

switch a[1] {
case "dump":
    let app = AXUIElementCreateApplication(pid)
    var lines: [String] = []
    for w in (attr(app, kAXWindowsAttribute) as? [AXUIElement]) ?? [] {
        walk(w) { e, d in
            // Lowercase single words could be a recovery phrase: never written to a dump.
            var l = label(e).replacingOccurrences(of: "\n", with: " ")
            if l.range(of: "^[a-z]{3,8}$", options: .regularExpression) != nil { l = "<word>" }
            lines.append("\(String(repeating: " ", count: d))\(role(e))\(subrole(e).isEmpty ? "" : "/" + subrole(e))\(enabled(e) ? "" : " [disabled]") \(l.prefix(160))")
        }
    }
    try! lines.joined(separator: "\n").write(toFile: a[3], atomically: true, encoding: .utf8)
    print("\(lines.count) elements")
case "wait":
    let r = re(a[3]), secs = a.count > 4 ? Double(a[4])! : 60
    guard let found = poll(secs, { all(pid).first { hit(r, $0) } }) else { die("timed out waiting for /\(a[3])/") }
    print(label(found))
case "press":
    let r = re(a[3]), secs = a.count > 4 ? Double(a[4])! : 60, want = a.count > 5 ? a[5] : nil
    let target = poll(secs) { () -> AXUIElement? in
        let els = all(pid).filter { hit(r, $0) }
        let ranked = els.filter { want == nil ? pressable.contains(role($0)) : role($0) == want } + (want == nil ? els.filter { !pressable.contains(role($0)) } : [])
        return ranked.first { enabled($0) }
    }
    guard let el = target else { die("nothing enabled matches /\(a[3])/") }
    let err = AXUIElementPerformAction(el, kAXPressAction as CFString)
    print("pressed \(role(el)) \(label(el).prefix(80)) (\(err.rawValue))")
    if err != .success { die("AXPress failed: \(err.rawValue)") }
case "set":
    guard a.count >= 5 else { die("set PID FIELD TEXT") }
    guard let f = poll(60, { findField(pid, a[3]) }) else { die("no field \(a[3])") }
    AXUIElementSetAttributeValue(f, kAXFocusedAttribute as CFString, kCFBooleanTrue)
    usleep(200_000)
    let secure = subrole(f) == "AXSecureTextField"
    // Key events, as a user types: the page's own input handlers see them. A secure field reads
    // back as bullets of the same length.
    let want = a[4].count
    var how = "typed"
    for attempt in 0..<3 {
        AXUIElementSetAttributeValue(f, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        usleep(200_000)
        clearField(pid)
        if attempt < 2 {
            typeText(pid, a[4])
        } else {
            // Last resort: set the value, then one key and its deletion so the page sees an input event.
            how = "set+key"
            AXUIElementSetAttributeValue(f, kAXValueAttribute as CFString, a[4] as CFString)
            typeText(pid, " ")
            post(pid, 51)
        }
        usleep(400_000)
        if str(f, kAXValueAttribute).count == want { break }
    }
    let held = str(f, kAXValueAttribute)
    print("set \(a[3]) (\(secure ? "secure" : role(f))): \(how), length \(held.count)/\(want)")
    if held.count != want { die("\(a[3]) holds \(held.count) characters, not \(want)") }
case "texts":
    let r = re(a[3])
    for e in all(pid) where role(e) == "AXStaticText" {
        let v = str(e, kAXValueAttribute)
        if matches(r, v) { print(v) }
    }
case "buttons":
    let r = re(a[3])
    for e in all(pid) where pressable.contains(role(e)) {
        if hit(r, e) { print(label(e)) }
    }
case "key":
    guard a.count >= 4, let code = UInt16(a[3]) else { die("key PID CODE [mods]") }
    var flags: CGEventFlags = []
    for m in (a.count > 4 ? a[4] : "").split(separator: ",") {
        switch m {
        case "cmd": flags.insert(.maskCommand)
        case "shift": flags.insert(.maskShift)
        case "alt": flags.insert(.maskAlternate)
        case "ctrl": flags.insert(.maskControl)
        default: die("unknown modifier \(m)")
        }
    }
    post(pid, code, flags)
    print("key \(code) \(flags.rawValue)")
case "type":
    guard a.count >= 4 else { die("type PID TEXT") }
    typeText(pid, a[3])
    print("typed \(a[3].count) characters")
case "sheet-press", "sheet-select":
    let r = re(a[3]), secs = a.count > 4 ? Double(a[4])! : 30
    func sheetEls() -> [AXUIElement] {
        var out: [AXUIElement] = []
        let app = AXUIElementCreateApplication(pid)
        for w in (attr(app, kAXWindowsAttribute) as? [AXUIElement]) ?? [] {
            walk(w) { e, _ in
                if role(e) == "AXSheet" || (role(e) == "AXWindow" && subrole(e) == "AXDialog") { walk(e) { k, _ in out.append(k) } }
            }
        }
        return out
    }
    if a[1] == "sheet-press" {
        guard let el = poll(secs, { sheetEls().first { role($0) == "AXButton" && hit(r, $0) && enabled($0) } }) else { die("no enabled sheet button /\(a[3])/") }
        let err = AXUIElementPerformAction(el, kAXPressAction as CFString)
        print("pressed sheet button \(label(el)) (\(err.rawValue))")
        if err != .success { die("AXPress failed") }
    } else {
        guard let el = poll(secs, { sheetEls().first { (role($0) == "AXStaticText" || role($0) == "AXTextField") && hit(r, $0) } }) else { die("no sheet text /\(a[3])/") }
        var row: AXUIElement? = el
        while let cur = row, role(cur) != "AXRow" {
            var parent: AnyObject?
            row = AXUIElementCopyAttributeValue(cur, kAXParentAttribute as CFString, &parent) == .success ? (parent as! AXUIElement) : nil
        }
        guard let target = row else { die("no row holds /\(a[3])/") }
        let err = AXUIElementSetAttributeValue(target, kAXSelectedAttribute as CFString, kCFBooleanTrue)
        print("selected row \(label(el)) (\(err.rawValue))")
        if err != .success { die("AXSelected failed") }
    }
case "fullscreen":
    let app = AXUIElementCreateApplication(pid)
    guard let w = ((attr(app, kAXWindowsAttribute) as? [AXUIElement]) ?? []).first else { die("no window") }
    let err = AXUIElementSetAttributeValue(w, "AXFullScreen" as CFString, kCFBooleanTrue)
    print("AXFullScreen set (\(err.rawValue))")
case "clip-png":
    guard a.count >= 4, let data = FileManager.default.contents(atPath: a[3]) else { die("clip-png PID FILE") }
    let pb = NSPasteboard.general
    pb.clearContents()
    print("pasteboard png set: \(pb.setData(data, forType: .png))")
default:
    die("unknown command \(a[1])")
}

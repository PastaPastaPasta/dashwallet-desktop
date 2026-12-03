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

func typeText(_ pid: pid_t, _ text: String) {
    let src = CGEventSource(stateID: .hidSystemState)
    for ch in text.utf16 {
        var c = ch
        for down in [true, false] {
            guard let ev = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: down) else { continue }
            ev.keyboardSetUnicodeString(stringLength: 1, unicodeString: &c)
            ev.postToPid(pid)
            usleep(8_000)
        }
    }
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
            let l = label(e).replacingOccurrences(of: "\n", with: " ")
            lines.append("\(String(repeating: " ", count: d))\(role(e))\(subrole(e).isEmpty ? "" : "/" + subrole(e))\(enabled(e) ? "" : " [disabled]") \(l.prefix(160))")
        }
    }
    try! lines.joined(separator: "\n").write(toFile: a[3], atomically: true, encoding: .utf8)
    print("\(lines.count) elements")
case "wait":
    let r = re(a[3]), secs = a.count > 4 ? Double(a[4])! : 60
    guard let hit = poll(secs, { all(pid).first { matches(r, label($0)) } }) else { die("timed out waiting for /\(a[3])/") }
    print(label(hit))
case "press":
    let r = re(a[3]), secs = a.count > 4 ? Double(a[4])! : 60, want = a.count > 5 ? a[5] : nil
    let hit = poll(secs) { () -> AXUIElement? in
        let els = all(pid).filter { matches(r, label($0)) }
        let ranked = els.filter { want == nil ? pressable.contains(role($0)) : role($0) == want } + (want == nil ? els.filter { !pressable.contains(role($0)) } : [])
        return ranked.first { enabled($0) }
    }
    guard let el = hit else { die("nothing enabled matches /\(a[3])/") }
    let err = AXUIElementPerformAction(el, kAXPressAction as CFString)
    print("pressed \(role(el)) \(label(el).prefix(80)) (\(err.rawValue))")
    if err != .success { die("AXPress failed: \(err.rawValue)") }
case "set":
    guard a.count >= 5 else { die("set PID FIELD TEXT") }
    guard let f = poll(60, { findField(pid, a[3]) }) else { die("no field \(a[3])") }
    AXUIElementSetAttributeValue(f, kAXFocusedAttribute as CFString, kCFBooleanTrue)
    usleep(200_000)
    let secure = subrole(f) == "AXSecureTextField"
    let setErr = AXUIElementSetAttributeValue(f, kAXValueAttribute as CFString, a[4] as CFString)
    usleep(300_000)
    let got = str(f, kAXValueAttribute)
    // A secure field may read back empty: then a successful set is taken as done.
    if setErr != .success || !(got.count == a[4].count || (secure && got.isEmpty)) {
        // Type it instead: clear, then each character.
        AXUIElementSetAttributeValue(f, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        AXUIElementSetAttributeValue(f, kAXValueAttribute as CFString, "" as CFString)
        typeText(pid, a[4])
        usleep(300_000)
    }
    let held = str(f, kAXValueAttribute)
    print("set \(a[3]) (\(secure ? "secure" : role(f))): set=\(setErr.rawValue) length \(held.count)/\(a[4].count)")
    if !secure && held.count != a[4].count { die("\(a[3]) holds \(held.count) characters, not \(a[4].count)") }
case "texts":
    let r = re(a[3])
    for e in all(pid) where role(e) == "AXStaticText" {
        let v = str(e, kAXValueAttribute)
        if matches(r, v) { print(v) }
    }
case "buttons":
    let r = re(a[3])
    for e in all(pid) where pressable.contains(role(e)) {
        let l = label(e)
        if matches(r, l) { print(l) }
    }
default:
    die("unknown command \(a[1])")
}

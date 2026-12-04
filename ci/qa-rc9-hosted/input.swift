import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import Vision

let args = Array(CommandLine.arguments.dropFirst())

func attribute(_ element: AXUIElement, _ key: String) -> CFTypeRef? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, key as CFString, &value) == .success else { return nil }
    return value
}

func inspectAccessibility(_ element: AXUIElement, depth: Int = 0) {
    guard depth < 35 else { return }
    let role = attribute(element, kAXRoleAttribute) as? String ?? ""
    let observed = [
        "AXWindow", "AXWebArea", "AXHeading", "AXButton", "AXMenuButton",
        "AXTextField", "AXTextArea", "AXRadioButton", "AXCheckBox", "AXPopUpButton", "AXLink",
    ]
    if observed.contains(role) {
        let values = [
            attribute(element, kAXTitleAttribute) as? String,
            attribute(element, kAXDescriptionAttribute) as? String,
            attribute(element, kAXHelpAttribute) as? String,
        ]
        let label = values.compactMap { $0 }.first { !$0.isEmpty } ?? ""
        var p = CGPoint.zero
        var size = CGSize.zero
        if let raw = attribute(element, kAXPositionAttribute) {
            AXValueGetValue(raw as! AXValue, .cgPoint, &p)
        }
        if let raw = attribute(element, kAXSizeAttribute) {
            AXValueGetValue(raw as! AXValue, .cgSize, &size)
        }
        print("\(role)\t\(Int(p.x + size.width / 2))\t\(Int(p.y + size.height / 2))\t\(label.replacingOccurrences(of: "\n", with: " "))")
    }
    if let children = attribute(element, kAXChildrenAttribute) as? [AXUIElement] {
        for child in children { inspectAccessibility(child, depth: depth + 1) }
    }
}

switch args.first {
case "status":
    print("Accessibility trusted: \(AXIsProcessTrusted())")
    print("Screen capture access: \(CGPreflightScreenCaptureAccess())")
    print("Session: \(String(describing: CGSessionCopyCurrentDictionary()))")
    print("Display: \(CGDisplayPixelsWide(CGMainDisplayID()))×\(CGDisplayPixelsHigh(CGMainDisplayID()))")
case "key":
    let code = CGKeyCode(args[1])!
    for down in [true, false] {
        let event = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down)
        if args.count > 2 && args[2] == "cmd" { event?.flags = .maskCommand }
        event?.post(tap: .cghidEventTap)
        usleep(90_000)
    }
case "click":
    let point = CGPoint(x: Double(args[1])!, y: Double(args[2])!)
    for type: CGEventType in [.mouseMoved, .leftMouseDown, .leftMouseUp] {
        CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: .left)?
            .post(tap: .cghidEventTap)
        usleep(90_000)
    }
case "access":
    let application = AXUIElementCreateApplication(Int32(args[1])!)
    AXUIElementSetAttributeValue(application, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
    let windows = attribute(application, kAXWindowsAttribute) as? [AXUIElement] ?? []
    for window in windows { inspectAccessibility(window) }
case "paste":
    let bytes = FileHandle.standardInput.readDataToEndOfFile()
    guard let text = String(data: bytes, encoding: .utf8) else { exit(2) }
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(text, forType: .string)
    for down in [true, false] {
        let event = CGEvent(keyboardEventSource: nil, virtualKey: 9, keyDown: down)
        event?.flags = .maskCommand
        event?.post(tap: .cghidEventTap)
        usleep(180_000)
    }
    usleep(700_000)
    NSPasteboard.general.clearContents()
case "ocr":
    let path = URL(fileURLWithPath: args[1])
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    try VNImageRequestHandler(url: path).perform([request])
    let display = CGDisplayBounds(CGMainDisplayID())
    for item in request.results ?? [] {
        guard let text = item.topCandidates(1).first?.string else { continue }
        let point = item.boundingBox
        print("\(Int(point.midX * display.width))\t\(Int((1 - point.midY) * display.height))\t\(text)")
    }
default:
    exit(2)
}

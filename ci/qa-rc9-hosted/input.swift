import ApplicationServices
import CoreGraphics
import Foundation
import Vision

let args = Array(CommandLine.arguments.dropFirst())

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

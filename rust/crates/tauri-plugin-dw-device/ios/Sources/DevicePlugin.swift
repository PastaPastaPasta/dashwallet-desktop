import SwiftRs
import Tauri
import UIKit
import WebKit

struct PingArgs: Decodable {
  var value: String?
}

/// DashPay's iOS shims (src/lib.rs). android/src/main/java/DevicePlugin.kt has the same methods.
class DevicePlugin: Plugin {
  @objc public func ping(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(PingArgs.self)
    invoke.resolve(["value": args.value ?? ""])
  }
}

@_cdecl("init_plugin_dw_device")
func initPlugin() -> Plugin {
  return DevicePlugin()
}

package org.dash.wallet.device

import android.app.Activity
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

@InvokeArg
class PingArgs {
  var value: String? = null
}

/** DashPay's Android shims (src/lib.rs). ios/Sources/DevicePlugin.swift has the same methods. */
@TauriPlugin
class DevicePlugin(private val activity: Activity) : Plugin(activity) {
  @Command
  fun ping(invoke: Invoke) {
    val args = invoke.parseArgs(PingArgs::class.java)
    invoke.resolve(JSObject().put("value", args.value ?: ""))
  }
}

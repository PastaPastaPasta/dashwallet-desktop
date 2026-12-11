package org.dash.wallet.device

import android.app.Activity
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Vibrator
import android.view.View
import android.view.WindowManager
import android.webkit.WebView
import androidx.activity.result.ActivityResult
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.File

@InvokeArg
class PingArgs {
  var value: String? = null
}

@InvokeArg
class BarArgs {
  /** "light": light icons (a dark app); "dark": dark icons. */
  var style: String = "dark"
}

@InvokeArg
class SecureArgs {
  var on: Boolean = false
}

@InvokeArg
class ShareArgs {
  var title: String? = null
  var text: String? = null
  var url: String? = null
  /** A file in the app's cache `share/` directory (src/lib.rs writes it). */
  var path: String? = null
  var mimeType: String? = null
}

/** DashPay's Android shims (src/lib.rs). ios/Sources/DevicePlugin.swift has the same methods. */
@TauriPlugin
class DevicePlugin(private val activity: Activity) : Plugin(activity) {
  private var webView: WebView? = null
  /** The system bars' and the cutout's insets, in CSS pixels: top, right, bottom, left. */
  private var insets = intArrayOf(0, 0, 0, 0)
  private var shareChosen = false

  override fun load(webView: WebView) {
    this.webView = webView
    // The theme's window background (the renderer's canvas) shows until the page paints: no white flash.
    webView.setBackgroundColor(Color.TRANSPARENT)
    // The web view draws under the system bars (MainActivity's enableEdgeToEdge). Android's web
    // view may report env(safe-area-inset-*) as zero there, so the insets go to the renderer as
    // CSS variables (styles/compact.css reads them first). The keyboard pads the content view, so
    // the web view ends at the keyboard's top edge as adjustResize did.
    val content = activity.findViewById<View>(android.R.id.content)
    ViewCompat.setOnApplyWindowInsetsListener(content) { view, all ->
      val bars = all.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
      val ime = all.getInsets(WindowInsetsCompat.Type.ime())
      val density = activity.resources.displayMetrics.density
      val keyboard = ime.bottom > bars.bottom
      view.setPadding(0, 0, 0, if (keyboard) ime.bottom else 0)
      insets = intArrayOf(
        kotlin.math.ceil(bars.top / density).toInt(),
        kotlin.math.ceil(bars.right / density).toInt(),
        if (keyboard) 0 else kotlin.math.ceil(bars.bottom / density).toInt(),
        kotlin.math.ceil(bars.left / density).toInt(),
      )
      pushInsets()
      all
    }
    ViewCompat.requestApplyInsets(content)
  }

  /** A new page (a reload) starts without the variables: send them again. */
  override fun onWebViewHistoryChanged(webView: WebView) {
    pushInsets()
  }

  private fun pushInsets() {
    val names = arrayOf("top", "right", "bottom", "left")
    val js = names.indices.joinToString("") {
      "s.setProperty('--dw-native-safe-${names[it]}','${insets[it]}px');"
    }
    webView?.post {
      webView?.evaluateJavascript("(function(){var s=document.documentElement&&document.documentElement.style;if(s){$js}})()", null)
    }
  }

  @Command
  fun ping(invoke: Invoke) {
    val args = invoke.parseArgs(PingArgs::class.java)
    invoke.resolve(JSObject().put("value", args.value ?: ""))
  }

  /** What this device has. */
  @Command
  fun info(invoke: Invoke) {
    val vibrator = ContextCompat.getSystemService(activity, Vibrator::class.java)
    val ret = JSObject()
    ret.put("haptics", vibrator?.hasVibrator() == true)
    ret.put("camera", activity.packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY))
    invoke.resolve(ret)
  }

  @Command
  fun setStatusBar(invoke: Invoke) {
    val args = invoke.parseArgs(BarArgs::class.java)
    activity.runOnUiThread {
      val controller = WindowCompat.getInsetsController(activity.window, activity.window.decorView)
      val darkIcons = args.style != "light"
      controller.isAppearanceLightStatusBars = darkIcons
      controller.isAppearanceLightNavigationBars = darkIcons
      invoke.resolve()
    }
  }

  /** FLAG_SECURE: no screenshots, recordings, casting or app-switcher thumbnail. Answers once set. */
  @Command
  fun setSecure(invoke: Invoke) {
    val args = invoke.parseArgs(SecureArgs::class.java)
    activity.runOnUiThread {
      if (args.on) {
        activity.window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
      } else {
        activity.window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
      }
      val set = activity.window.attributes.flags and WindowManager.LayoutParams.FLAG_SECURE != 0
      if (set == args.on) invoke.resolve() else invoke.reject("the window did not take FLAG_SECURE")
    }
  }

  /** The share sheet; answers "shared" when the user picked a target, "cancelled" otherwise. */
  @Command
  fun share(invoke: Invoke) {
    val args = invoke.parseArgs(ShareArgs::class.java)
    val send = Intent(Intent.ACTION_SEND)
    val text = listOfNotNull(args.text, args.url).joinToString("\n")
    if (text.isNotEmpty()) send.putExtra(Intent.EXTRA_TEXT, text)
    args.title?.let { send.putExtra(Intent.EXTRA_SUBJECT, it) }
    val path = args.path
    if (path != null) {
      val uri: Uri = FileProvider.getUriForFile(activity, "${activity.packageName}.dwshare", File(path))
      send.putExtra(Intent.EXTRA_STREAM, uri)
      send.type = args.mimeType ?: "application/octet-stream"
      send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    } else {
      send.type = "text/plain"
    }
    // The chooser tells which target was picked through this broadcast; its own result does not.
    val action = "${activity.packageName}.DW_SHARE_CHOSEN"
    shareChosen = false
    val receiver = object : BroadcastReceiver() {
      override fun onReceive(context: Context, intent: Intent) {
        shareChosen = true
      }
    }
    ContextCompat.registerReceiver(activity, receiver, IntentFilter(action), ContextCompat.RECEIVER_NOT_EXPORTED)
    chosenReceiver?.let { runCatching { activity.unregisterReceiver(it) } }
    chosenReceiver = receiver
    val flags = PendingIntent.FLAG_UPDATE_CURRENT or
      (if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0)
    val callback = PendingIntent.getBroadcast(
      activity, 0, Intent(action).setPackage(activity.packageName), flags,
    )
    val chooser = Intent.createChooser(send, args.title, callback.intentSender)
    startActivityForResult(invoke, chooser, "shareClosed")
  }

  private var chosenReceiver: BroadcastReceiver? = null

  @ActivityCallback
  fun shareClosed(invoke: Invoke, result: ActivityResult) {
    chosenReceiver?.let { runCatching { activity.unregisterReceiver(it) } }
    chosenReceiver = null
    invoke.resolve(JSObject().put("outcome", if (shareChosen) "shared" else "cancelled"))
  }
}

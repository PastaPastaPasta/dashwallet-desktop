package org.dash.wallet.device

import android.app.Activity
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.app.UiModeManager
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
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
class ThemeArgs {
  /** "light", "dark" or "system". */
  var theme: String = "system"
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
      "s.setProperty('--native-safe-${names[it]}','${insets[it]}px');"
    }
    webView?.post {
      // Run at a page's start the root element may not exist yet: set them again once it does.
      webView?.evaluateJavascript(
        "(function(){var a=function(){var s=document.documentElement&&document.documentElement.style;if(s){$js}};" +
          "a();if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',a,{once:true});})()",
        null,
      )
    }
  }

  @Command
  fun ping(invoke: Invoke) {
    val args = invoke.parseArgs(PingArgs::class.java)
    invoke.resolve(JSObject().put("value", args.value ?: ""))
  }

  /** Whether the activity is resumed (shell::mobile's Auto-Lock in the background). */
  @Command
  fun foreground(invoke: Invoke) {
    activity.runOnUiThread {
      val resumed = (activity as? androidx.lifecycle.LifecycleOwner)?.lifecycle?.currentState
        ?.isAtLeast(androidx.lifecycle.Lifecycle.State.RESUMED) == true
      invoke.resolve(JSObject().put("active", resumed))
    }
  }

  /** What this device has. */
  @Command
  fun info(invoke: Invoke) {
    val vibrator = ContextCompat.getSystemService(activity, Vibrator::class.java)
    val ret = JSObject()
    ret.put("haptics", vibrator?.hasVibrator() == true)
    ret.put("camera", activity.packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY))
    // The web view does not follow the system font size by itself: the renderer scales its type.
    ret.put("textScale", activity.resources.configuration.fontScale.toDouble())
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

  /** The app's night mode: the window background now and, from Android 12, the launch screen of
   * the next start (the system keeps the application night mode). */
  @Command
  fun setTheme(invoke: Invoke) {
    val args = invoke.parseArgs(ThemeArgs::class.java)
    activity.runOnUiThread {
      val night = when (args.theme) {
        "dark" -> true
        "light" -> false
        // The system's own setting, not this app's configuration (which a forced mode overrides).
        else -> (android.content.res.Resources.getSystem().configuration.uiMode and
          Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES
      }
      if (Build.VERSION.SDK_INT >= 31) {
        val mode = when (args.theme) {
          "dark" -> UiModeManager.MODE_NIGHT_YES
          "light" -> UiModeManager.MODE_NIGHT_NO
          else -> UiModeManager.MODE_NIGHT_AUTO
        }
        activity.getSystemService(UiModeManager::class.java)?.setApplicationNightMode(mode)
      }
      // The renderer's canvas colours, as in the app's res/values*/colors.xml (dw_canvas).
      activity.window.setBackgroundDrawable(ColorDrawable(if (night) 0xFF0D0D0F.toInt() else 0xFFF7F7F7.toInt()))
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
    pendingShare = invoke
    val flags = PendingIntent.FLAG_UPDATE_CURRENT or
      (if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0)
    val callback = PendingIntent.getBroadcast(
      activity, 0, Intent(action).setPackage(activity.packageName), flags,
    )
    val chooser = Intent.createChooser(send, args.title, callback.intentSender)
    startActivityForResult(invoke, chooser, "shareClosed")
  }

  private var chosenReceiver: BroadcastReceiver? = null

  private var pendingShare: Invoke? = null

  @ActivityCallback
  fun shareClosed(invoke: Invoke, result: ActivityResult) {
    // The chosen-target broadcast can land just after the chooser closes: give it a moment.
    Handler(Looper.getMainLooper()).postDelayed({ finishShare() }, 300)
  }

  private fun finishShare() {
    chosenReceiver?.let { runCatching { activity.unregisterReceiver(it) } }
    chosenReceiver = null
    pendingShare?.resolve(JSObject().put("outcome", if (shareChosen) "shared" else "cancelled"))
    pendingShare = null
  }

  /** The activity goes with the chooser still open: the call answers "cancelled" rather than never. */
  override fun onDestroy() {
    shareChosen = false
    finishShare()
  }
}

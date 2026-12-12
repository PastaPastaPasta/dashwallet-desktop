package org.dash.wallet.mobile

import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.res.Configuration
import android.os.Bundle
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge

class MainActivity : TauriActivity() {
  private var webView: WebView? = null
  private var fontScale = 0f

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    // A phone stays in portrait (the compact layout is built for it); a tablet turns freely.
    if (resources.configuration.smallestScreenWidthDp < 600) {
      requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
    }
    fontScale = resources.configuration.fontScale
    // Back goes back in the renderer's history while it has any; with nothing left, it sends the
    // app to the background, as Android 12+ does for a launcher's root activity, instead of
    // finishing it (which ends the process): the wallet keeps syncing and the next open is warm.
    // Tauri's AppPlugin does the first half too, but only for the activity it was created with.
    onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        val view = webView
        if (view != null && view.canGoBack()) view.goBack() else moveTaskToBack(true)
      }
    })
    super.onCreate(savedInstanceState)
  }

  override fun onWebViewCreate(webView: WebView) {
    this.webView = webView
    super.onWebViewCreate(webView)
  }

  // The activity keeps running through text and display size changes (AndroidManifest's
  // configChanges): a new activity would get a second web view, and the plugins would stay with
  // the first. The renderer reads the OS text size at start, so a change is handed to it.
  override fun onConfigurationChanged(newConfig: Configuration) {
    super.onConfigurationChanged(newConfig)
    if (newConfig.fontScale != fontScale) {
      fontScale = newConfig.fontScale
      webView?.evaluateJavascript("dispatchEvent(new CustomEvent('dw-text-scale', { detail: $fontScale }))", null)
    }
  }

  // The latest intent is the activity's: a notification tapped after the process died restores the
  // task's activity with its old intent and hands the tap over here, before the plugins load
  // (DevicePlugin reads it in load).
  override fun onNewIntent(intent: Intent) {
    setIntent(intent)
    super.onNewIntent(intent)
  }
}

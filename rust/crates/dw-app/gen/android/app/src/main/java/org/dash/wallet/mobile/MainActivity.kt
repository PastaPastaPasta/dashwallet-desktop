package org.dash.wallet.mobile

import android.content.Intent
import android.content.pm.ActivityInfo
import android.os.Bundle
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    // A phone stays in portrait (the compact layout is built for it); a tablet turns freely.
    if (resources.configuration.smallestScreenWidthDp < 600) {
      requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
    }
    // Back with nothing left to go back to sends the app to the background, as Android 12+ does
    // for a launcher's root activity, instead of finishing it (which ends the process): the
    // wallet keeps syncing and the next open is warm. Added before super.onCreate, where Tauri's
    // AppPlugin adds its own: the last one added runs first, so the renderer's history (AppPlugin,
    // enabled while the web view can go back) is asked before this one.
    onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        moveTaskToBack(true)
      }
    })
    super.onCreate(savedInstanceState)
  }

  // The latest intent is the activity's: a notification tapped after the process died restores the
  // task's activity with its old intent and hands the tap over here, before the plugins load
  // (DevicePlugin reads it in load).
  override fun onNewIntent(intent: Intent) {
    setIntent(intent)
    super.onNewIntent(intent)
  }
}

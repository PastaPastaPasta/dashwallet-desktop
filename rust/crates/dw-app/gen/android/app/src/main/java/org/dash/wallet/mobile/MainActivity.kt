package org.dash.wallet.mobile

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
    super.onCreate(savedInstanceState)
    // Back with nothing left to go back to (Tauri's AppPlugin handles the renderer's history first:
    // its callback is added later, so it runs first while enabled) sends the app to the background,
    // as Android 12+ does for a launcher's root activity, instead of finishing it: the wallet keeps
    // syncing and the next open is warm. The lock rules still apply (shell::mobile).
    onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        moveTaskToBack(true)
      }
    })
  }
}

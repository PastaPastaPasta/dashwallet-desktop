package org.dash.wallet.device

import android.app.Activity
import android.os.Handler
import android.os.Looper
import android.view.ViewTreeObserver
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner

/**
 * Whether the user is in the app, for shell::mobile's Auto-Lock (the `presence` event, as on iOS).
 * - `front`: in the app. This includes the in-app browser while it shows, as SFSafariViewController
 *   keeps an iOS app active.
 * - `covered`: a surface of the app's own is over it. That is a system one while the window lacks
 *   focus (the fingerprint prompt, a permission dialog, the notification shade), or a screen the
 *   app opened for a result (the share chooser, the photo picker, the camera). Auto-Lock bounds it.
 * - `away`: the user left (home, another app, the lock screen, or the in-app browser hidden).
 */
class Presence(private val activity: Activity, private val send: (String) -> Unit) {
  private var state = FRONT

  fun start() {
    val owner = activity as? LifecycleOwner ?: return
    live = this
    owner.lifecycle.addObserver(object : DefaultLifecycleObserver {
      override fun onStart(owner: LifecycleOwner) {
        ownScreen = false
        browser = false
        change(FRONT)
      }

      override fun onStop(owner: LifecycleOwner) {
        if (activity.isChangingConfigurations) return
        when {
          // The browser's own shown and hidden events tell where the user is.
          browser -> Unit
          ownScreen -> change(COVERED)
          else -> change(AWAY)
        }
      }
    })
    activity.window.decorView.viewTreeObserver.addOnWindowFocusChangeListener(
      ViewTreeObserver.OnWindowFocusChangeListener { focused ->
        // The in-app browser takes the focus as it opens: its own events tell where the user is.
        if (owner.lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED) && state != AWAY && !browser) {
          change(if (focused) FRONT else COVERED)
        }
      },
    )
  }

  private fun change(next: String) {
    activity.runOnUiThread {
      if (next != state) {
        state = next
        send(next)
      }
    }
  }

  companion object {
    private const val FRONT = "front"
    private const val COVERED = "covered"
    private const val AWAY = "away"

    @Volatile
    private var live: Presence? = null

    /** The app is about to open a screen of its own for a result: the stop that follows is not leaving. */
    @Volatile
    private var ownScreen = false

    /** The in-app browser is up: its shown and hidden events stand for the app's own. */
    @Volatile
    private var browser = false

    @JvmStatic
    fun openingOwnScreen() {
      ownScreen = true
    }

    fun openingBrowser() {
      browser = true
    }

    /** The in-app browser shows again (Custom Tabs `TAB_SHOWN`). */
    fun browserShown() {
      if (browser) live?.change(FRONT)
    }

    /**
     * The in-app browser no longer shows (Custom Tabs `TAB_HIDDEN`): the user left for home or
     * another app, unless the app itself starts again just after (the tab closed).
     */
    fun browserHidden() {
      Handler(Looper.getMainLooper()).postDelayed({ if (browser) live?.change(AWAY) }, CLOSE_GRACE_MS)
    }

    private const val CLOSE_GRACE_MS = 700L
  }
}

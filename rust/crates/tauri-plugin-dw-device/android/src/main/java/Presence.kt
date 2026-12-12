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
 * - `front`: in the app. This includes the in-app browser while its Custom Tab says it shows, as
 *   SFSafariViewController keeps an iOS app active.
 * - `covered`: a surface of the app's own is over it. That is a system one while the window lacks
 *   focus (the fingerprint prompt, a permission dialog, the notification shade), a screen the app
 *   opened for a result (the share chooser, the photo picker), or an in-app browser that has not
 *   said it shows. Auto-Lock bounds it.
 * - `away`: the user left (home, another app, the lock screen, or the in-app browser hidden).
 */
class Presence(private val activity: Activity, private val send: (String) -> Unit) {
  private var state: String? = null

  fun start() {
    val owner = activity as? LifecycleOwner ?: return
    live = this
    owner.lifecycle.addObserver(object : DefaultLifecycleObserver {
      override fun onStart(owner: LifecycleOwner) = back()

      // A tab or chooser closed before the app stopped: the app only resumes.
      override fun onResume(owner: LifecycleOwner) = back()

      override fun onStop(owner: LifecycleOwner) {
        if (activity.isChangingConfigurations) return
        when {
          // A tab that said it shows reports leaving itself (TAB_HIDDEN); one that has not is a cover.
          browser && browserShows -> Unit
          browser || ownScreen -> change(COVERED)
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

  private fun back() {
    main.removeCallbacks(leftBrowser)
    ownScreen = false
    browser = false
    browserShows = false
    change(FRONT)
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

    /** The tab's hidden event also comes as the tab closes, just before the app starts again. */
    private const val CLOSE_GRACE_MS = 700L

    private val main = Handler(Looper.getMainLooper())

    @Volatile
    private var live: Presence? = null

    /** A screen the app opened for a result is up: the stop that follows is not leaving. */
    @Volatile
    private var ownScreen = false

    /** The in-app browser is up; [browserShows] once its tab said it shows. */
    @Volatile
    private var browser = false

    @Volatile
    private var browserShows = false

    private val leftBrowser = Runnable { if (browser) live?.change(AWAY) }

    /** The app opened a screen of its own for a result (call once the launch went through). */
    @JvmStatic
    fun openedOwnScreen() {
      ownScreen = true
    }

    /** The app opened its in-app browser with a session (call once the launch went through). */
    fun openedBrowser() {
      browser = true
      browserShows = false
    }

    /** The in-app browser shows (Custom Tabs `TAB_SHOWN`). */
    fun browserShown() {
      main.post {
        main.removeCallbacks(leftBrowser)
        if (browser) {
          browserShows = true
          live?.change(FRONT)
        }
      }
    }

    /** The in-app browser no longer shows (Custom Tabs `TAB_HIDDEN`): left for home or another app, unless the app starts again just after (the tab closed). */
    fun browserHidden() {
      main.post {
        main.removeCallbacks(leftBrowser)
        main.postDelayed(leftBrowser, CLOSE_GRACE_MS)
      }
    }
  }
}

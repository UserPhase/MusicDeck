package app.musicdeck.android

import android.content.Intent
import android.graphics.Bitmap
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.ViewGroup
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.enableEdgeToEdge
import androidx.annotation.RequiresApi

class MainActivity : TauriActivity() {
  companion object {
    const val SHOW_SERVER_SETUP = "app.musicdeck.android.SHOW_SERVER_SETUP"
    private const val LAUNCHER_URL = "https://tauri.localhost/"
  }

  private var launcher: WebView? = null
  private var launcherRendererGone = false
  internal var cancelGatewayCheck: (() -> Unit)? = null
  private val ui = Handler(Looper.getMainLooper())
  override val handleBackNavigation = true
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    if (intent.getBooleanExtra(SHOW_SERVER_SETUP, false)) {
      launcher?.let { showServerSetup(it, intent) }
      return
    }
    if (intent.action == Intent.ACTION_MAIN && intent.hasCategory(Intent.CATEGORY_LAUNCHER)) {
      if (!ServerActivity.openActiveGateway(this)) {
        launcher?.evaluateJavascript("window.dispatchEvent(new Event('musicdeck:android-launcher-resume'))", null)
      }
      (application as MusicDeckApplication).checkForUpdates()
    }
  }

  override fun onWebViewCreate(webView: WebView) {
    launcher = webView
    webView.settings.userAgentString += " MusicDeckAndroid"
    ui.post {
      if (isDestroyed || isFinishing || launcher !== webView) return@post
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) isolateLauncherRenderer(webView)
      showServerSetup(webView, intent)
    }
  }

  @RequiresApi(Build.VERSION_CODES.O)
  private fun isolateLauncherRenderer(webView: WebView) {
    // Wry installs its client after onWebViewCreate. Keep its asset, navigation and IPC routing.
    // Chromium can share this renderer with the gateway even while the launcher is hidden.
    val wry = webView.webViewClient
    webView.webViewClient = object : WebViewClient() {
      override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest) = wry.shouldInterceptRequest(view, request)
      override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = wry.shouldOverrideUrlLoading(view, request)
      override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
        cancelGatewayCheck?.invoke()
        wry.onPageStarted(view, url, favicon)
      }
      override fun onPageFinished(view: WebView, url: String) = wry.onPageFinished(view, url)
      override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) = wry.onReceivedError(view, request, error)

      override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
        if (launcher === view) {
          launcher = null
          launcherRendererGone = true
          cancelGatewayCheck?.invoke()
          (view.parent as? ViewGroup)?.removeView(view)
          view.destroy()
          if (hasWindowFocus()) ui.post { restoreLauncherIfNeeded() }
        }
        return true
      }
    }
  }

  override fun onResume() {
    super.onResume()
    restoreLauncherIfNeeded()
  }

  override fun onWindowFocusChanged(hasFocus: Boolean) {
    super.onWindowFocusChanged(hasFocus)
    if (hasFocus) restoreLauncherIfNeeded()
  }

  private fun restoreLauncherIfNeeded() {
    if (!launcherRendererGone || isFinishing || isDestroyed) return
    launcherRendererGone = false
    recreate()
  }

  override fun onDestroy() {
    ui.removeCallbacksAndMessages(null)
    cancelGatewayCheck?.invoke()
    cancelGatewayCheck = null
    launcher = null
    super.onDestroy()
  }

  private fun showServerSetup(webView: WebView, intent: Intent) {
    if (!intent.getBooleanExtra(SHOW_SERVER_SETUP, false)) return
    intent.removeExtra(SHOW_SERVER_SETUP)
    webView.loadUrl("${LAUNCHER_URL}?setup=1")
  }
}

package app.musicdeck.android

import android.annotation.SuppressLint
import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Bitmap
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.RenderProcessGoneDetail
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.media3.common.util.UnstableApi
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import java.lang.ref.WeakReference

// The gateway keeps its own cookies. Only the origin-scoped audio bridge is exposed.
class ServerActivity : AppCompatActivity() {
    companion object {
        private const val RESUME_SAVED = "app.musicdeck.android.RESUME_SAVED"
        private const val SAVED_ROUTE = "app.musicdeck.android.SAVED_ROUTE"
        private var current: WeakReference<ServerActivity>? = null
        private var launching: Uri? = null
        private var launchDeadline = 0L

        private fun running() = current?.get()?.takeUnless { it.isFinishing || it.isDestroyed || it.openingSetup }

        private fun bringToFront(host: Activity, server: Uri) {
            host.startActivity(Intent(host, ServerActivity::class.java)
                .setData(server).putExtra(RESUME_SAVED, true)
                .addFlags(Intent.FLAG_ACTIVITY_REORDER_TO_FRONT or Intent.FLAG_ACTIVITY_SINGLE_TOP))
        }

        @androidx.annotation.OptIn(UnstableApi::class)
        internal fun openActiveGateway(host: Activity): Boolean {
            running()?.let {
                bringToFront(host, it.gateway)
                return true
            }
            if (launching != null && SystemClock.elapsedRealtime() < launchDeadline) return true
            val server = MusicDeckPlaybackService.active?.activeGateway() ?: return false
            openGateway(host, server, resumeSaved = true)
            return true
        }

        // All callers are on the main thread. The reservation spans startActivity and onCreate.
        internal fun openGateway(host: Activity, server: Uri, resumeSaved: Boolean) {
            running()?.let {
                check(it.gateway == server) { "Use Change server before opening a different gateway." }
                bringToFront(host, server)
                return
            }
            if (launching != null && SystemClock.elapsedRealtime() < launchDeadline) {
                check(launching == server) { "Another gateway is opening. Try again in a moment." }
                return
            }
            launching = server
            launchDeadline = SystemClock.elapsedRealtime() + 10_000
            try {
                host.startActivity(Intent(host, ServerActivity::class.java).setData(server)
                    .putExtra(RESUME_SAVED, resumeSaved))
            } catch (failure: RuntimeException) {
                launching = null
                throw failure
            }
        }
    }

    private var webView: WebView? = null
    private lateinit var content: FrameLayout
    private lateinit var gateway: Uri
    private lateinit var startupUrl: String
    private lateinit var startupPanel: LinearLayout
    private lateinit var startupStatus: TextView
    private var playbackBridge: AndroidPlaybackBridge? = null
    private var waitingForShell = true
    private var loadFailed = false
    private var foreground = false
    private var openingSetup = false
    private var retryDelay = 3000L
    private var triedCachedShell = false
    private var retryCachedShell = false
    private var navigation = 0
    private var booted = false
    private val ui = Handler(Looper.getMainLooper())
    private val retry = Runnable { if (foreground && waitingForShell && loadFailed) loadGateway(retryCachedShell) }
    private val readinessCheck = Runnable { checkShellReady() }
    private val loadTimeout = Runnable {
        if (waitingForShell && !loadFailed) {
            webView?.stopLoading()
            showReconnect()
        }
    }
    private var connectivityManager: ConnectivityManager? = null
    private var fileCallback: ValueCallback<Array<Uri>>? = null
    private val fileChooser = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val callback = fileCallback
        fileCallback = null
        callback?.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(result.resultCode, result.data))
    }
    private val networkCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            runOnUiThread {
                if (!isDestroyed && !isFinishing && !openingSetup) {
                    notifyPlaybackNetworkAvailable()
                    if (waitingForShell) {
                        if (foreground && loadFailed) loadGateway(retryCachedShell)
                    } else {
                        webView?.evaluateJavascript("window.dispatchEvent(new Event('musicdeck:android-network-available'))", null)
                    }
                }
            }
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        val server = intent.data
        if (server == null) {
            finish()
            return
        }
        if (launching == server) launching = null
        if (running() != null) {
            finish()
            return
        }
        gateway = server
        current = WeakReference(this)
        val restoredRoute = savedInstanceState?.getString(SAVED_ROUTE)?.let(Uri::parse)
            ?.takeIf { isGatewayOrigin(it) && it.path?.startsWith("/api/") != true }
        startupUrl = if (restoredRoute != null || savedInstanceState != null || intent.getBooleanExtra(RESUME_SAVED, false)) {
            resumeUrl(restoredRoute ?: gateway)
        } else gateway.toString()
        startupStatus = TextView(this).apply {
            text = "Connecting to MusicDeck…"
            gravity = Gravity.CENTER
            accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
        }
        startupPanel = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            val nightMode = resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK
            setBackgroundColor(if (nightMode == Configuration.UI_MODE_NIGHT_YES) 0xff121212.toInt() else 0xfffafafa.toInt())
            addView(startupStatus)
            addView(Button(context).apply {
                text = "Retry connection"
                setOnClickListener {
                    triedCachedShell = false
                    retryDelay = 3000L
                    loadGateway()
                }
            })
            addView(Button(context).apply {
                text = "Change server"
                setOnClickListener { openServerSetup(fromDevice = true) }
            })
        }
        content = FrameLayout(this).apply { addView(startupPanel, FrameLayout.LayoutParams(-1, -1)) }
        setContentView(content)
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                val view = webView
                if (!waitingForShell && view?.canGoBack() == true) view.goBack() else moveTaskToBack(true)
            }
        })
        // A restored WebView history entry does not restore its display. Navigate
        // immediately to the saved same-origin route to run the app again.
        loadGateway()
        connectivityManager = getSystemService(ConnectivityManager::class.java)?.also {
            val request = NetworkRequest.Builder().addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                .removeCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN).build()
            it.registerNetworkCallback(request, networkCallback)
        }
    }

    @androidx.annotation.OptIn(UnstableApi::class)
    private fun notifyPlaybackNetworkAvailable() {
        MusicDeckPlaybackService.active?.onNetworkAvailable()
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun installWebView(): WebView {
        val view = WebView(this).apply {
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.mediaPlaybackRequiresUserGesture = false
            settings.userAgentString += " MusicDeckAndroid"
            webViewClient = object : WebViewClient() {
                override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
                    if (view === webView) playbackBridge?.resetDocument()
                }

                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                    if (view !== webView) return true
                    val url = request.url
                    if (request.isForMainFrame && url.scheme == "https" && url.host == "tauri.localhost" &&
                        url.port == -1 && url.path == "/" && url.userInfo == null) {
                        openServerSetup(logout = url.getQueryParameter("setup") == "logout")
                        return true
                    }
                    return request.isForMainFrame && !isGatewayOrigin(url)
                }

                override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                    if (view !== webView || !waitingForShell) return
                    if (request.isForMainFrame) showReconnect()
                    else if (isShellAsset(request.url)) showReconnect("MusicDeck could not load an app file. Retrying.")
                }

                override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, response: WebResourceResponse) {
                    if (view !== webView || !waitingForShell) return
                    if (request.isForMainFrame) {
                        if (response.statusCode == 401 || response.statusCode == 403) {
                            showReconnect("The gateway denied access (HTTP ${response.statusCode}). Retrying MusicDeck.")
                        } else showReconnect()
                    } else if (isShellAsset(request.url)) {
                        showReconnect("An app file could not be loaded (HTTP ${response.statusCode}). Retrying.")
                    }
                }

                override fun onPageFinished(view: WebView, url: String) {
                    if (view !== webView || !waitingForShell || loadFailed || !isGatewayOrigin(Uri.parse(url))) return
                    ui.removeCallbacks(readinessCheck)
                    ui.post(readinessCheck)
                }

                override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                    if (view === webView) {
                        // Keep the native session running while its UI reconnects.
                        disposeWebView(rendererGone = true)
                        startupUrl = resumeUrl()
                        triedCachedShell = false
                        waitingForShell = true
                        loadFailed = false
                        startupPanel.visibility = View.VISIBLE
                        showReconnect("Restoring MusicDeck…")
                    }
                    return true
                }
            }
            webChromeClient = object : WebChromeClient() {
                override fun onShowFileChooser(
                    view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams,
                ): Boolean {
                    if (view !== webView) return false
                    fileCallback?.onReceiveValue(null)
                    fileCallback = callback
                    try {
                        fileChooser.launch(params.createIntent())
                    } catch (_: ActivityNotFoundException) {
                        fileCallback = null
                        callback.onReceiveValue(null)
                    }
                    return true
                }
            }
        }
        webView = view
        if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            WebViewCompat.addDocumentStartJavaScript(view, """
                if (window === window.top) {
                    window.addEventListener('error', (event) => {
                        const element = event.target;
                        const source = event.filename || (element?.tagName === 'SCRIPT' ? element.src :
                          element?.rel === 'stylesheet' ? element.href : '');
                        if (!source) return;
                        const url = new URL(source, location.href);
                        if (url.origin === location.origin && url.pathname.includes('/static/') && /\.(?:m?js|css)$/.test(url.pathname)) {
                            window.musicdeckStartupAssetFailed = true;
                        }
                    }, true);
                }
            """.trimIndent(), setOf("${gateway.scheme}://${gateway.encodedAuthority}"))
        }
        playbackBridge = AndroidPlaybackBridge(this, gateway).also { it.install(view); it.setVisible(foreground) }
        content.addView(view, 0, FrameLayout.LayoutParams(-1, -1))
        return view
    }

    private fun loadGateway(cached: Boolean = false) {
        if (isFinishing || isDestroyed || openingSetup) return
        ++navigation
        booted = false
        retryCachedShell = false
        loadFailed = false
        ui.removeCallbacks(retry)
        ui.removeCallbacks(loadTimeout)
        ui.removeCallbacks(readinessCheck)
        // Downloads is part of the installed entry bundle, even if a saved
        // route had a lazy chunk the worker has never seen.
        val url = if (cached) resumeUrl(gateway.buildUpon().path("/downloads").build(), cached = true) else startupUrl
        (webView ?: installWebView()).loadUrl(url)
        if (foreground) ui.postDelayed(loadTimeout, 15000)
    }

    private fun resumeUrl(route: Uri = gateway, cached: Boolean = false): String {
        val url = route.buildUpon().clearQuery()
        for (name in route.queryParameterNames) {
            if (name == "android-resume" || name == "android-shell") continue
            for (value in route.getQueryParameters(name)) url.appendQueryParameter(name, value)
        }
        url.appendQueryParameter("android-resume", "1")
        if (cached) url.appendQueryParameter("android-shell", "cache")
        return url.build().toString()
    }

    private fun isShellAsset(url: Uri): Boolean = isGatewayOrigin(url) && url.path?.let {
        it.contains("/static/") && (it.endsWith(".js") || it.endsWith(".mjs") || it.endsWith(".css"))
    } == true

    private fun checkShellReady() {
        val view = webView ?: return
        if (!foreground || !waitingForShell || loadFailed || openingSetup) return
        val attempt = navigation
        // Older hosted builds can still open once a MusicDeck bundle has
        // populated the root. Current builds wait for the real app view.
        view.evaluateJavascript("""
            (() => {
              if (window.musicdeckStartupAssetFailed || document.querySelector('[data-musicdeck-route-failed]')) return 'failed';
              const rendered = document.documentElement.dataset.musicdeckReady === 'true'
                || (!document.querySelector('meta[name=musicdeck-shell]')
                && document.querySelector('script[src*="/static/js/main."]')
                && document.getElementById('root')?.firstElementChild);
              if (rendered && !document.querySelector('[data-musicdeck-route-loading]')) return 'ready';
              return document.documentElement.dataset.musicdeckBooted === 'true' ? 'booting' : 'waiting';
            })()
        """.trimIndent()) { ready ->
            if (view !== webView || navigation != attempt || !foreground || !waitingForShell || loadFailed || openingSetup) return@evaluateJavascript
            if (ready == "\"failed\"") {
                showReconnect("MusicDeck could not load an app file. Retrying.")
                return@evaluateJavascript
            }
            if (ready == "\"booting\"" && !booted) {
                booted = true
                ui.removeCallbacks(loadTimeout)
                ui.postDelayed(loadTimeout, 10000)
            }
            if (ready != "\"ready\"") {
                ui.postDelayed(readinessCheck, 200)
                return@evaluateJavascript
            }
            waitingForShell = false
            retryDelay = 3000L
            ui.removeCallbacks(loadTimeout)
            startupPanel.visibility = View.GONE
        }
    }

    private fun showReconnect(message: String = "Offline · Reconnecting to MusicDeck…") {
        if (loadFailed || isFinishing || isDestroyed || openingSetup) return
        loadFailed = true
        ui.removeCallbacks(loadTimeout)
        ui.removeCallbacks(readinessCheck)
        startupStatus.text = message
        retryCachedShell = !triedCachedShell
        triedCachedShell = true
        if (foreground) ui.postDelayed(retry, if (retryCachedShell) 150 else retryDelay)
        retryDelay = (retryDelay * 2).coerceAtMost(20000L)
    }

    @androidx.annotation.OptIn(UnstableApi::class)
    private fun openServerSetup(logout: Boolean = false, fromDevice: Boolean = false) {
        if (isFinishing || openingSetup) return
        openingSetup = true
        ui.removeCallbacks(retry)
        ui.removeCallbacks(loadTimeout)
        ui.removeCallbacks(readinessCheck)
        playbackBridge?.stopPlayback()
        if (fromDevice) MusicDeckPlaybackService.stopForDeviceServerSwitch(gateway)
        fun open() {
            if (isFinishing || isDestroyed) return
            startActivity(Intent(this, MainActivity::class.java).putExtra(MainActivity.SHOW_SERVER_SETUP, true))
            finish()
        }
        if (logout) {
            val cookies = CookieManager.getInstance()
            val secure = if (gateway.scheme == "https") "; Secure" else ""
            cookies.setCookie(gateway.toString(), "musicdeck_session=; Path=/; HttpOnly; Max-Age=0$secure") {
                cookies.flush()
                open()
            }
        } else open()
    }

    private fun isGatewayOrigin(url: Uri): Boolean =
        url.scheme == gateway.scheme && url.host.equals(gateway.host, ignoreCase = true) &&
            effectivePort(url) == effectivePort(gateway) && url.userInfo == null

    private fun effectivePort(url: Uri): Int =
        if (url.port != -1) url.port else if (url.scheme == "https") 443 else 80

    override fun onResume() {
        super.onResume()
        foreground = true
        playbackBridge?.setVisible(true)
        webView?.onResume()
        if (waitingForShell) {
            if (loadFailed) loadGateway(retryCachedShell)
            else if (webView != null) {
                ui.removeCallbacks(loadTimeout)
                ui.postDelayed(loadTimeout, 15000)
                ui.removeCallbacks(readinessCheck)
                ui.post(readinessCheck)
            }
        }
    }

    override fun onPause() {
        foreground = false
        ui.removeCallbacks(retry)
        ui.removeCallbacks(loadTimeout)
        ui.removeCallbacks(readinessCheck)
        playbackBridge?.setVisible(false)
        webView?.onPause()
        if (::gateway.isInitialized) CookieManager.getInstance().flush()
        super.onPause()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        if (!waitingForShell) webView?.url?.let { outState.putString(SAVED_ROUTE, it) }
    }

    private fun disposeWebView(rendererGone: Boolean = false) {
        val view = webView ?: return
        webView = null
        playbackBridge?.close(rendererGone)
        playbackBridge = null
        val picker = fileCallback
        fileCallback = null
        if (!rendererGone) picker?.onReceiveValue(null)
        (view.parent as? ViewGroup)?.removeView(view)
        view.destroy()
    }

    override fun onDestroy() {
        if (current?.get() === this) current = null
        ui.removeCallbacksAndMessages(null)
        connectivityManager?.unregisterNetworkCallback(networkCallback)
        connectivityManager = null
        disposeWebView()
        super.onDestroy()
    }
}

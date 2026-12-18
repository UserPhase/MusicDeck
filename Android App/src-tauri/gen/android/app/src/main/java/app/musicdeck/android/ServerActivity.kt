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
import android.view.KeyEvent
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
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.media3.common.util.UnstableApi
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import java.lang.ref.WeakReference
import kotlin.math.roundToInt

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
            val server = MusicDeckPlaybackService.active?.activeGateway()
                ?: MusicDeckDownloadService.activeGateway()
                ?: return false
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
    private lateinit var startupErrorGroup: LinearLayout
    private lateinit var startupStatus: TextView
    private var playbackBridge: AndroidPlaybackBridge? = null
    private val splashState = AndroidStartupSplashState()
    private val waitingForShell: Boolean get() = splashState.waitingForShell
    private var loadFailed = false
    private val lifecycleState = AndroidWebViewLifecycleState()
    private val foreground: Boolean get() = lifecycleState.foreground
    private var systemInsets = AndroidSystemInsets()
    private var openingSetup = false
    private var navigation = 0
    private var booted = false
    private val ui = Handler(Looper.getMainLooper())
    private val retry = Runnable { if (foreground && waitingForShell && loadFailed) loadGateway(splashState.retryCachedShell) }
    private val readinessCheck = Runnable { checkShellReady() }
    private val loadTimeout = Runnable {
        if (waitingForShell && !loadFailed) {
            webView?.stopLoading()
            showReconnect()
        }
    }
    private val splashSafetyTimeout = Runnable {
        if (waitingForShell && splashState.mode == AndroidStartupSplashMode.SPLASH && !isFinishing && !isDestroyed && !openingSetup) {
            webView?.stopLoading()
            loadFailed = true
            ui.removeCallbacks(loadTimeout)
            ui.removeCallbacks(readinessCheck)
            val decision = splashState.onSafetyTimeout()
            renderStartupPanel()
            if (foreground) ui.postDelayed(retry, decision.retryDelayMs)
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
                    pushNetworkState()
                    if (waitingForShell) {
                        if (foreground && loadFailed) loadGateway(splashState.retryCachedShell)
                    } else {
                        webView?.evaluateJavascript("window.dispatchEvent(new Event('musicdeck:android-network-available'))", null)
                    }
                }
            }
        }

        override fun onCapabilitiesChanged(network: Network, networkCapabilities: NetworkCapabilities) {
            runOnUiThread {
                if (!isDestroyed && !isFinishing && !openingSetup) {
                    pushNetworkState()
                }
            }
        }

        override fun onLost(network: Network) {
            runOnUiThread {
                if (!isDestroyed && !isFinishing && !openingSetup) {
                    pushNetworkState()
                }
            }
        }
    }

    private fun pushNetworkState(view: WebView? = webView) {
        val target = view ?: return
        val cm = connectivityManager ?: getSystemService(ConnectivityManager::class.java) ?: return
        val active = cm.activeNetwork
        val caps = active?.let { cm.getNetworkCapabilities(it) }
        val metered = cm.isActiveNetworkMetered
        val transport = when {
            caps == null -> "none"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "ethernet"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "cellular"
            else -> "other"
        }
        target.evaluateJavascript(
            "(function(){ var s = { metered: $metered, type: '$transport' }; window.__musicdeckAndroidNetwork = s; window.dispatchEvent(new CustomEvent('musicdeck:android-network-changed', { detail: s })); })()",
            null,
        )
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
        val density = resources.displayMetrics.density
        val logoSizePx = (84f * density).roundToInt()
        val gapPx = (16f * density).roundToInt()
        val sidePadPx = (24f * density).roundToInt()
        val nightMode = resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK
        val isDark = nightMode == Configuration.UI_MODE_NIGHT_YES
        startupStatus = TextView(this).apply {
            text = ""
            gravity = Gravity.CENTER
            setTextColor(if (isDark) 0xffe4e4e7.toInt() else 0xff111827.toInt())
            accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
        }
        startupErrorGroup = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            visibility = View.GONE
            setPadding(sidePadPx, gapPx, sidePadPx, 0)
            addView(startupStatus, LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
            ).apply { bottomMargin = gapPx })
            addView(Button(context).apply {
                text = "Retry connection"
                setOnClickListener {
                    splashState.onManualRetry()
                    renderStartupPanel()
                    loadGateway()
                }
            })
            addView(Button(context).apply {
                text = "Change server"
                setOnClickListener { openServerSetup(fromDevice = true) }
            })
        }
        val startupLogo = ImageView(this).apply {
            setImageResource(R.mipmap.ic_launcher_foreground)
            contentDescription = getString(R.string.app_name)
            scaleType = ImageView.ScaleType.FIT_CENTER
        }
        startupPanel = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setBackgroundColor(if (isDark) 0xff07080a.toInt() else 0xffffffff.toInt())
            addView(startupLogo, LinearLayout.LayoutParams(logoSizePx, logoSizePx))
            addView(startupErrorGroup, LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
            ))
        }
        renderStartupPanel()
        content = FrameLayout(this).apply { addView(startupPanel, FrameLayout.LayoutParams(-1, -1)) }
        setContentView(content)
        ViewCompat.setOnApplyWindowInsetsListener(content) { view, windowInsets ->
            val bars = windowInsets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
            )
            val ime = windowInsets.getInsets(WindowInsetsCompat.Type.ime())
            val imeBottomPx = if (windowInsets.isVisible(WindowInsetsCompat.Type.ime())) ime.bottom else 0
            startupPanel.setPadding(bars.left, bars.top, bars.right, maxOf(bars.bottom, imeBottomPx))
            view.setPadding(0, 0, 0, imeBottomPx)
            val next = AndroidSystemInsets.fromPixels(
                topPx = bars.top,
                rightPx = bars.right,
                bottomPx = if (imeBottomPx > 0) 0 else bars.bottom,
                leftPx = bars.left,
                density = resources.displayMetrics.density,
                imeBottomPx = imeBottomPx,
            )
            if (next != systemInsets) {
                systemInsets = next
                pushSystemInsets()
            }
            windowInsets
        }
        ViewCompat.requestApplyInsets(content)
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                val view = webView
                if (waitingForShell || view == null) {
                    moveTaskToBack(true)
                    return
                }
                view.evaluateJavascript(
                    "(function(){ return typeof window.__musicdeckDismissOverlay === 'function' && window.__musicdeckDismissOverlay() === true; })()",
                ) { result ->
                    if (result == "true") return@evaluateJavascript
                    if (view === webView && view.canGoBack()) view.goBack() else moveTaskToBack(true)
                }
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
            settings.allowFileAccess = false
            settings.allowContentAccess = false
            settings.mediaPlaybackRequiresUserGesture = false
            settings.userAgentString += " MusicDeckAndroid"
            webViewClient = object : WebViewClient() {
                override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
                    if (view === webView) {
                        playbackBridge?.resetDocument()
                        pushSystemInsets(view)
                        pushNetworkState(view)
                    }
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
                    if (view === webView) pushSystemInsets(view)
                    if (view !== webView || !waitingForShell || loadFailed || !isGatewayOrigin(Uri.parse(url))) return
                    ui.removeCallbacks(readinessCheck)
                    ui.post(readinessCheck)
                }

                override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                    if (view === webView) {
                        // Keep the native session running while its UI reconnects.
                        disposeWebView(rendererGone = true)
                        startupUrl = resumeUrl()
                        loadFailed = true
                        ui.removeCallbacks(loadTimeout)
                        ui.removeCallbacks(splashSafetyTimeout)
                        ui.removeCallbacks(readinessCheck)
                        val decision = splashState.onRenderProcessGone("Restoring MusicDeck…")
                        renderStartupPanel()
                        if (this@ServerActivity.foreground) ui.postDelayed(retry, decision.retryDelayMs)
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
        playbackBridge = AndroidPlaybackBridge(this, gateway) { active ->
            runOnUiThread {
                if (!isDestroyed && !isFinishing) onDownloadsActiveChanged(active)
            }
        }.also { it.install(view); it.setVisible(foreground) }
        content.addView(view, 0, FrameLayout.LayoutParams(-1, -1))
        ViewCompat.requestApplyInsets(content)
        return view
    }

    private fun pushSystemInsets(target: WebView? = webView) {
        target?.evaluateJavascript(systemInsets.cssUpdateScript(), null)
    }

    private fun renderStartupPanel() {
        when (splashState.mode) {
            AndroidStartupSplashMode.SPLASH -> {
                startupPanel.visibility = View.VISIBLE
                startupErrorGroup.visibility = View.GONE
            }
            AndroidStartupSplashMode.ERROR -> {
                startupStatus.text = splashState.statusMessage
                startupErrorGroup.visibility = View.VISIBLE
                startupPanel.visibility = View.VISIBLE
            }
            AndroidStartupSplashMode.DISMISSED -> {
                startupPanel.visibility = View.GONE
            }
        }
    }

    private fun armSplashSafetyTimeout() {
        ui.removeCallbacks(splashSafetyTimeout)
        if (foreground && waitingForShell && splashState.mode == AndroidStartupSplashMode.SPLASH) {
            ui.postDelayed(splashSafetyTimeout, AndroidStartupSplashState.HARD_SAFETY_TIMEOUT_MS)
        }
    }

    private fun loadGateway(cached: Boolean = false) {
        if (isFinishing || isDestroyed || openingSetup) return
        ++navigation
        booted = false
        loadFailed = false
        splashState.onStartLoad()
        renderStartupPanel()
        ui.removeCallbacks(retry)
        ui.removeCallbacks(loadTimeout)
        ui.removeCallbacks(readinessCheck)
        // Home, Library, Playlists, Playlist, Liked, Album, and Downloads are all in
        // the precached entry bundle so offline cold starts enter the full app shell.
        val url = if (cached) resumeUrl(gateway.buildUpon().path("/").build(), cached = true) else startupUrl
        (webView ?: installWebView()).loadUrl(url)
        if (foreground) {
            ui.postDelayed(loadTimeout, AndroidStartupSplashState.INITIAL_LOAD_TIMEOUT_MS)
            armSplashSafetyTimeout()
        }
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
                ui.postDelayed(loadTimeout, AndroidStartupSplashState.BOOTED_READY_TIMEOUT_MS)
            }
            if (ready != "\"ready\"") {
                ui.postDelayed(readinessCheck, 200)
                return@evaluateJavascript
            }
            splashState.onShellReady()
            ui.removeCallbacks(loadTimeout)
            ui.removeCallbacks(splashSafetyTimeout)
            renderStartupPanel()
        }
    }

    private fun showReconnect(message: String = "Offline · Reconnecting to MusicDeck…", revealErrorImmediately: Boolean = false) {
        if (loadFailed || isFinishing || isDestroyed || openingSetup) return
        loadFailed = true
        ui.removeCallbacks(loadTimeout)
        ui.removeCallbacks(readinessCheck)
        val decision = splashState.onLoadFailure(message, revealErrorImmediately)
        if (decision.mode == AndroidStartupSplashMode.ERROR) {
            ui.removeCallbacks(splashSafetyTimeout)
        }
        renderStartupPanel()
        if (foreground) ui.postDelayed(retry, decision.retryDelayMs)
    }

    @androidx.annotation.OptIn(UnstableApi::class)
    private fun openServerSetup(logout: Boolean = false, fromDevice: Boolean = false) {
        if (isFinishing || openingSetup) return
        openingSetup = true
        ui.removeCallbacks(retry)
        ui.removeCallbacks(loadTimeout)
        ui.removeCallbacks(splashSafetyTimeout)
        ui.removeCallbacks(readinessCheck)
        playbackBridge?.stopPlayback()
        MusicDeckDownloadService.stop(this)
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

    private fun onDownloadsActiveChanged(active: Boolean) {
        when (lifecycleState.onDownloadsActiveChanged(active)) {
            WebViewPauseAction.PAUSE -> webView?.onPause()
            WebViewPauseAction.RESUME -> webView?.onResume()
            WebViewPauseAction.NONE -> Unit
        }
    }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        if (foreground && !waitingForShell &&
            (event.keyCode == KeyEvent.KEYCODE_VOLUME_UP || event.keyCode == KeyEvent.KEYCODE_VOLUME_DOWN) &&
            playbackBridge?.handleHardwareVolumeKey(event.keyCode, event.action) == true
        ) {
            return true
        }
        return super.dispatchKeyEvent(event)
    }

    override fun onResume() {
        super.onResume()
        val effect = lifecycleState.onResume()
        playbackBridge?.setVisible(true)
        if (effect.shouldResumeWebView) {
            webView?.onResume()
        }
        pushSystemInsets()
        if (waitingForShell) {
            if (loadFailed) loadGateway(splashState.retryCachedShell)
            else if (webView != null) {
                ui.removeCallbacks(loadTimeout)
                ui.postDelayed(loadTimeout, AndroidStartupSplashState.INITIAL_LOAD_TIMEOUT_MS)
                armSplashSafetyTimeout()
                ui.removeCallbacks(readinessCheck)
                ui.post(readinessCheck)
            }
        } else if (effect.returningFromBackground) {
            notifyPlaybackNetworkAvailable()
            webView?.evaluateJavascript(
                "window.dispatchEvent(new Event('musicdeck:android-app-resumed'))",
                null,
            )
        }
    }

    override fun onPause() {
        val shouldPauseWebView = lifecycleState.onPause()
        ui.removeCallbacks(retry)
        ui.removeCallbacks(loadTimeout)
        ui.removeCallbacks(splashSafetyTimeout)
        ui.removeCallbacks(readinessCheck)
        playbackBridge?.setVisible(false)
        if (shouldPauseWebView) {
            webView?.onPause()
        }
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
        lifecycleState.onWebViewDisposed()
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

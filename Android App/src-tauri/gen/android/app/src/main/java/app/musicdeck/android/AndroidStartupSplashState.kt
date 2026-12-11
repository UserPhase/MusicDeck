package app.musicdeck.android

internal enum class AndroidStartupSplashMode {
    /** Branded logo-only splash while initial boot/session bootstrap is running. */
    SPLASH,
    /** Actionable error state with status text and Retry / Change server controls. */
    ERROR,
    /** Boot finished; splash overlay is dismissed and WebView is shown. */
    DISMISSED,
}

internal data class StartupSplashFailureDecision(
    val mode: AndroidStartupSplashMode,
    val retryWithCachedShell: Boolean,
    val retryDelayMs: Long,
    val statusMessage: String,
)

/**
 * Explicit startup splash state machine for ServerActivity so the launch logo
 * always exits cleanly into the live app or an actionable recovery screen.
 */
internal class AndroidStartupSplashState {
    companion object {
        const val INITIAL_LOAD_TIMEOUT_MS = 10_000L
        const val BOOTED_READY_TIMEOUT_MS = 10_000L
        const val HARD_SAFETY_TIMEOUT_MS = 12_000L
        const val CACHED_SHELL_RETRY_DELAY_MS = 150L
        const val INITIAL_RETRY_DELAY_MS = 3_000L
        const val MAX_RETRY_DELAY_MS = 20_000L
    }

    var mode: AndroidStartupSplashMode = AndroidStartupSplashMode.SPLASH
        private set
    var triedCachedShell: Boolean = false
        private set
    var retryCachedShell: Boolean = false
        private set
    var retryDelayMs: Long = INITIAL_RETRY_DELAY_MS
        private set
    var statusMessage: String = ""
        private set

    val waitingForShell: Boolean
        get() = mode != AndroidStartupSplashMode.DISMISSED

    fun onStartLoad() {
        retryCachedShell = false
        if (mode == AndroidStartupSplashMode.DISMISSED) {
            mode = AndroidStartupSplashMode.SPLASH
        }
    }

    fun onManualRetry() {
        triedCachedShell = false
        retryCachedShell = false
        retryDelayMs = INITIAL_RETRY_DELAY_MS
        statusMessage = ""
        mode = AndroidStartupSplashMode.SPLASH
    }

    fun onShellReady() {
        mode = AndroidStartupSplashMode.DISMISSED
        retryDelayMs = INITIAL_RETRY_DELAY_MS
        retryCachedShell = false
        statusMessage = ""
    }

    fun onRenderProcessGone(message: String = "Restoring MusicDeck…"): StartupSplashFailureDecision {
        triedCachedShell = false
        mode = AndroidStartupSplashMode.SPLASH
        return onLoadFailure(message, revealErrorImmediately = true)
    }

    fun onLoadFailure(
        message: String = "Offline · Reconnecting to MusicDeck…",
        revealErrorImmediately: Boolean = false,
    ): StartupSplashFailureDecision {
        val tryCache = !triedCachedShell && !revealErrorImmediately
        triedCachedShell = true
        retryCachedShell = tryCache
        statusMessage = message
        val delay = if (tryCache) CACHED_SHELL_RETRY_DELAY_MS else retryDelayMs
        retryDelayMs = (retryDelayMs * 2).coerceAtMost(MAX_RETRY_DELAY_MS)
        mode = if (tryCache) AndroidStartupSplashMode.SPLASH else AndroidStartupSplashMode.ERROR
        return StartupSplashFailureDecision(
            mode = mode,
            retryWithCachedShell = tryCache,
            retryDelayMs = delay,
            statusMessage = message,
        )
    }

    fun onSafetyTimeout(): StartupSplashFailureDecision =
        onLoadFailure(
            message = "MusicDeck took too long to load. Retry or change your server.",
            revealErrorImmediately = true,
        )
}

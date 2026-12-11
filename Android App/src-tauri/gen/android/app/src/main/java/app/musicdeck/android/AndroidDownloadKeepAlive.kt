package app.musicdeck.android

internal data class AndroidDownloadProgress(
    val active: Boolean,
    val remainingCount: Int = 0,
    val downloadingCount: Int = 0,
    val currentTitle: String? = null,
    val receivedBytes: Long = 0L,
    val totalBytes: Long? = null,
) {
    val percent: Int?
        get() {
            val total = totalBytes ?: return null
            if (total <= 0L) return null
            val clamped = receivedBytes.coerceIn(0L, total)
            return ((clamped * 100L) / total).toInt().coerceIn(0, 100)
        }
}

internal data class AndroidDownloadNotificationContent(
    val title: String,
    val text: String,
    val progressPercent: Int?,
    val indeterminate: Boolean,
)

internal object AndroidDownloadNotificationFormatter {
    fun format(progress: AndroidDownloadProgress): AndroidDownloadNotificationContent {
        val remaining = progress.remainingCount.coerceAtLeast(0)
        val pct = progress.percent
        val cleanTitle = progress.currentTitle?.trim()?.takeIf { it.isNotEmpty() }?.take(120)
        val title = when {
            remaining == 1 && cleanTitle != null -> "Downloading $cleanTitle"
            remaining > 1 -> "Downloading $remaining tracks"
            cleanTitle != null -> "Downloading $cleanTitle"
            else -> "Downloading offline music"
        }
        val text = when {
            remaining > 1 && cleanTitle != null && pct != null -> "$cleanTitle · $pct%"
            remaining > 1 && cleanTitle != null -> cleanTitle
            pct != null -> "$pct% downloaded"
            remaining > 0 -> "Saving music for offline listening"
            else -> "Finishing offline downloads…"
        }
        return AndroidDownloadNotificationContent(
            title = title,
            text = text,
            progressPercent = pct,
            indeterminate = pct == null,
        )
    }
}

internal enum class WebViewPauseAction {
    NONE,
    PAUSE,
    RESUME,
}

internal data class ActivityResumeEffect(
    val shouldResumeWebView: Boolean,
    val returningFromBackground: Boolean,
)

/**
 * Coordinates Activity foreground state with active offline downloads so WebView
 * transfers keep running in the background and pause promptly once finished.
 */
internal class AndroidWebViewLifecycleState {
    var foreground: Boolean = false
        private set
    var downloadsActive: Boolean = false
        private set
    var webViewPaused: Boolean = false
        private set
    private var wasBackgrounded: Boolean = false

    fun onResume(): ActivityResumeEffect {
        val returning = wasBackgrounded
        wasBackgrounded = false
        foreground = true
        val resumeView = webViewPaused
        webViewPaused = false
        return ActivityResumeEffect(
            shouldResumeWebView = resumeView,
            returningFromBackground = returning,
        )
    }

    /** Returns true when WebView.onPause() should be invoked immediately. */
    fun onPause(): Boolean {
        foreground = false
        wasBackgrounded = true
        if (downloadsActive || webViewPaused) return false
        webViewPaused = true
        return true
    }

    fun onDownloadsActiveChanged(active: Boolean): WebViewPauseAction {
        downloadsActive = active
        if (!foreground && !active && !webViewPaused) {
            webViewPaused = true
            return WebViewPauseAction.PAUSE
        }
        if (active && webViewPaused) {
            webViewPaused = false
            return WebViewPauseAction.RESUME
        }
        return WebViewPauseAction.NONE
    }

    fun onWebViewDisposed() {
        downloadsActive = false
        webViewPaused = false
    }
}

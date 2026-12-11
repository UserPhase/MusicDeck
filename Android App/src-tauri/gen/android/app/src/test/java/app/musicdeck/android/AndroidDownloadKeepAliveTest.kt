package app.musicdeck.android

import org.junit.Assert.*
import org.junit.Test

class AndroidDownloadKeepAliveTest {
    @Test
    fun keepsWebViewRunningInBackgroundWhileDownloadsAreActiveThenPausesWhenDone() {
        val state = AndroidWebViewLifecycleState()
        val initial = state.onResume()
        assertFalse(initial.shouldResumeWebView)
        assertFalse(initial.returningFromBackground)

        assertEquals(WebViewPauseAction.NONE, state.onDownloadsActiveChanged(true))
        assertFalse(state.onPause())
        assertFalse(state.webViewPaused)
        assertFalse(state.foreground)

        // Finishing downloads while still backgrounded pauses the WebView to save battery.
        assertEquals(WebViewPauseAction.PAUSE, state.onDownloadsActiveChanged(false))
        assertTrue(state.webViewPaused)

        val resumed = state.onResume()
        assertTrue(resumed.shouldResumeWebView)
        assertTrue(resumed.returningFromBackground)
        assertFalse(state.webViewPaused)
    }

    @Test
    fun pausesNormallyWhenIdleAndSignalsReturnFromBackgroundOnResume() {
        val state = AndroidWebViewLifecycleState()
        state.onResume()
        assertTrue(state.onPause())
        assertTrue(state.webViewPaused)

        // Returning to foreground resumes the WebView and notifies the app.
        val resumed = state.onResume()
        assertTrue(resumed.shouldResumeWebView)
        assertTrue(resumed.returningFromBackground)
        assertFalse(state.webViewPaused)
    }

    @Test
    fun timeoutOrDisposalResetsActiveDownloadKeepAlive() {
        val state = AndroidWebViewLifecycleState()
        state.onResume()
        state.onDownloadsActiveChanged(true)
        assertFalse(state.onPause())

        // Service timeout while backgrounded pauses WebView cleanly.
        assertEquals(WebViewPauseAction.PAUSE, state.onDownloadsActiveChanged(false))
        assertTrue(state.webViewPaused)

        state.onWebViewDisposed()
        assertFalse(state.downloadsActive)
        assertFalse(state.webViewPaused)
    }

    @Test
    fun formatsDownloadNotificationForSingleMultiAndIndeterminateTransfers() {
        val single = AndroidDownloadNotificationFormatter.format(
            AndroidDownloadProgress(
                active = true,
                remainingCount = 1,
                downloadingCount = 1,
                currentTitle = "Midnight City",
                receivedBytes = 2_500_000L,
                totalBytes = 5_000_000L,
            )
        )
        assertEquals("Downloading Midnight City", single.title)
        assertEquals("50% downloaded", single.text)
        assertEquals(50, single.progressPercent)
        assertFalse(single.indeterminate)

        val multi = AndroidDownloadNotificationFormatter.format(
            AndroidDownloadProgress(
                active = true,
                remainingCount = 4,
                downloadingCount = 1,
                currentTitle = "Intro",
                receivedBytes = 3_000_000L,
                totalBytes = 4_000_000L,
            )
        )
        assertEquals("Downloading 4 tracks", multi.title)
        assertEquals("Intro · 75%", multi.text)
        assertEquals(75, multi.progressPercent)
        assertFalse(multi.indeterminate)

        val indeterminate = AndroidDownloadNotificationFormatter.format(
            AndroidDownloadProgress(
                active = true,
                remainingCount = 2,
                downloadingCount = 1,
                currentTitle = null,
                receivedBytes = 1024L,
                totalBytes = null,
            )
        )
        assertEquals("Downloading 2 tracks", indeterminate.title)
        assertNull(indeterminate.progressPercent)
        assertTrue(indeterminate.indeterminate)
    }
}

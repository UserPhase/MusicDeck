package app.musicdeck.android

import org.junit.Assert.*
import org.junit.Test

class AndroidStartupSplashStateTest {
    @Test
    fun startsInLogoSplashAndDismissesCleanlyWhenShellIsReady() {
        val state = AndroidStartupSplashState()
        assertEquals(AndroidStartupSplashMode.SPLASH, state.mode)
        assertTrue(state.waitingForShell)

        state.onShellReady()
        assertEquals(AndroidStartupSplashMode.DISMISSED, state.mode)
        assertFalse(state.waitingForShell)
    }

    @Test
    fun triesCachedShellSilentlyFirstThenRevealsErrorControlsWhenUnavailable() {
        val state = AndroidStartupSplashState()

        val first = state.onLoadFailure("Offline · Reconnecting to MusicDeck…")
        assertEquals(AndroidStartupSplashMode.SPLASH, first.mode)
        assertTrue(first.retryWithCachedShell)
        assertEquals(AndroidStartupSplashState.CACHED_SHELL_RETRY_DELAY_MS, first.retryDelayMs)

        // Cached shell also failed -> exit splash into actionable ERROR state.
        val second = state.onLoadFailure("Offline · Reconnecting to MusicDeck…")
        assertEquals(AndroidStartupSplashMode.ERROR, second.mode)
        assertFalse(second.retryWithCachedShell)
        assertEquals("Offline · Reconnecting to MusicDeck…", state.statusMessage)
        assertTrue(second.retryDelayMs >= AndroidStartupSplashState.INITIAL_RETRY_DELAY_MS)
    }

    @Test
    fun hardSafetyTimeoutImmediatelyExitsLogoSplashIntoErrorState() {
        val state = AndroidStartupSplashState()
        assertEquals(AndroidStartupSplashMode.SPLASH, state.mode)

        val decision = state.onSafetyTimeout()
        assertEquals(AndroidStartupSplashMode.ERROR, decision.mode)
        assertFalse(decision.retryWithCachedShell)
        assertTrue(state.statusMessage.contains("took too long", ignoreCase = true))

        // Manual retry cleanly resets back to splash state.
        state.onManualRetry()
        assertEquals(AndroidStartupSplashMode.SPLASH, state.mode)
        assertFalse(state.triedCachedShell)
        assertEquals(AndroidStartupSplashState.INITIAL_RETRY_DELAY_MS, state.retryDelayMs)
    }

    @Test
    fun renderProcessGoneRevealsRecoveryUiWithoutLeavingBlankScreen() {
        val state = AndroidStartupSplashState()
        state.onShellReady()
        assertFalse(state.waitingForShell)

        val decision = state.onRenderProcessGone("Restoring MusicDeck…")
        assertEquals(AndroidStartupSplashMode.ERROR, decision.mode)
        assertTrue(state.waitingForShell)
        assertEquals("Restoring MusicDeck…", state.statusMessage)
    }
}

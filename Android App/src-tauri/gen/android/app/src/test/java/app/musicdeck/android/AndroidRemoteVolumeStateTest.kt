package app.musicdeck.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AndroidRemoteVolumeStateTest {
    @Test
    fun ignoresHardwareButtonsWhenPlayingLocally() {
        val state = AndroidRemoteVolumeState()
        assertFalse(state.remoteActive)
        assertNull(state.step(+1, 1_000L))
        assertNull(state.step(-1, 1_050L))
    }

    @Test
    fun stepsRemoteVolumeSmoothlyAndHoldsOptimisticValueDuringRapidPresses() {
        val state = AndroidRemoteVolumeState()
        state.syncFromWeb(active = true, reportedVolume = 0.50, reportedDeviceName = "Gaming PC", nowMs = 1_000L)
        assertTrue(state.remoteActive)
        assertEquals("Gaming PC", state.deviceName)

        assertEquals(0.55, state.step(+1, 1_100L)!!, 0.0001)
        assertEquals(0.60, state.step(+1, 1_200L)!!, 0.0001)

        // A stale server echo arriving within the hold window must not snap volume backward.
        state.syncFromWeb(active = true, reportedVolume = 0.50, reportedDeviceName = "Gaming PC", nowMs = 1_400L)
        assertEquals(0.65, state.step(+1, 1_450L)!!, 0.0001)

        // Once the hold window expires, server volume updates sync normally.
        state.syncFromWeb(active = true, reportedVolume = 0.30, reportedDeviceName = "Gaming PC", nowMs = 2_500L)
        assertEquals(0.25, state.step(-1, 2_600L)!!, 0.0001)
    }

    @Test
    fun clampsAtBoundsAndReleasesWhenSwitchingBackToLocalPlayback() {
        val state = AndroidRemoteVolumeState()
        state.syncFromWeb(active = true, reportedVolume = 0.02, reportedDeviceName = "Desktop", nowMs = 1_000L)
        assertEquals(0.0, state.step(-1, 1_100L)!!, 0.0001)
        assertEquals(0.0, state.step(-1, 1_200L)!!, 0.0001)

        state.syncFromWeb(active = true, reportedVolume = 0.98, reportedDeviceName = "Desktop", nowMs = 3_000L)
        assertEquals(1.0, state.step(+1, 3_100L)!!, 0.0001)

        state.syncFromWeb(active = false, reportedVolume = 0.5, reportedDeviceName = null, nowMs = 3_200L)
        assertFalse(state.remoteActive)
        assertNull(state.step(+1, 3_300L))
    }
}

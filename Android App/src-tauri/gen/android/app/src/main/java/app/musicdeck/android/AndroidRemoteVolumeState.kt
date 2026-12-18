package app.musicdeck.android

import kotlin.math.roundToInt

/**
 * Tracks whether the WebView is currently controlling a remote playback device
 * (such as a PC via MusicDeck Connect or Cast) so Android hardware volume buttons
 * can step the remote volume slider instead of changing phone system volume.
 */
internal class AndroidRemoteVolumeState {
    companion object {
        const val VOLUME_STEP = 0.05
        const val OPTIMISTIC_HOLD_MS = 650L
    }

    var remoteActive: Boolean = false
        private set
    var volume: Double = 1.0
        private set
    var deviceName: String? = null
        private set

    private var lastHardwareStepAtMs: Long = Long.MIN_VALUE

    fun syncFromWeb(
        active: Boolean,
        reportedVolume: Double?,
        reportedDeviceName: String?,
        nowMs: Long,
    ) {
        remoteActive = active
        deviceName = reportedDeviceName?.trim()?.takeIf { it.isNotEmpty() }
        if (!active) {
            lastHardwareStepAtMs = Long.MIN_VALUE
            return
        }
        if (reportedVolume != null && reportedVolume.isFinite()) {
            val holdExpired =
                lastHardwareStepAtMs == Long.MIN_VALUE || (nowMs - lastHardwareStepAtMs) >= OPTIMISTIC_HOLD_MS
            if (holdExpired) {
                volume = reportedVolume.coerceIn(0.0, 1.0)
            }
        }
    }

    fun step(direction: Int, nowMs: Long): Double? {
        if (!remoteActive || direction == 0) return null
        val sign = if (direction > 0) 1 else -1
        val next = ((volume + sign * VOLUME_STEP) * 100.0).roundToInt().coerceIn(0, 100) / 100.0
        volume = next
        lastHardwareStepAtMs = nowMs
        return next
    }

    fun reset() {
        remoteActive = false
        volume = 1.0
        deviceName = null
        lastHardwareStepAtMs = Long.MIN_VALUE
    }
}

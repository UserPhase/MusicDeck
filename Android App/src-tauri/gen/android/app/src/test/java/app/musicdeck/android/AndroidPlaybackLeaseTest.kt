package app.musicdeck.android

import org.junit.Assert.*
import org.junit.Test

class AndroidPlaybackLeaseTest {
    @Test
    fun nativeFramesRemainOwnedByThePlayerAcrossBackgroundAndViewDestruction() {
        assertEquals(AndroidRemoteMode.VIEW, AndroidRemoteMode.resolve(true, true))
        assertEquals(AndroidRemoteMode.PLAYER, AndroidRemoteMode.resolve(false, true))
        assertEquals(AndroidRemoteMode.PLAYER, AndroidRemoteMode.resolve(null, true))
        assertEquals(AndroidRemoteMode.INACTIVE, AndroidRemoteMode.resolve(null, false))
        assertEquals(AndroidRemoteMode.VIEW, AndroidRemoteMode.resolve(false, false))
    }

    @Test
    fun lateRepliesCannotExtendAPlaybackLease() {
        var clock = 100L
        val lease = AndroidPlaybackLease { clock }
        assertTrue(lease.arm(clock))
        val late = lease.renew()
        clock = 5_001L
        assertFalse(lease.acknowledge(late))
        assertEquals(5_000L, lease.deadline)
    }

    @Test
    fun aFreshRenewalReplyAfterTheExistingDeadlineCannotReopenTheOutput() {
        var clock = 100L
        val lease = AndroidPlaybackLease { clock }
        assertTrue(lease.arm(clock))
        clock = 4_800L
        val renewal = lease.renew()
        clock = 5_000L
        assertTrue(lease.expired())
        assertFalse(lease.acknowledge(renewal))
        assertEquals(5_000L, lease.deadline)
    }

    @Test
    fun disconnectKeepsExistingFenceAndReclaimUsesOnlyTheNewSocketReply() {
        var clock = 100L
        val lease = AndroidPlaybackLease { clock }
        assertTrue(lease.arm(clock))
        val stale = lease.renew()
        clock = 2_000L
        lease.disconnect()
        assertEquals(5_000L, lease.deadline)
        assertFalse(lease.acknowledge(stale))
        val reclaimed = lease.renew()
        clock = 2_700L
        assertTrue(lease.acknowledge(reclaimed))
        assertEquals(6_900L, lease.deadline)
        assertFalse(lease.acknowledge(reclaimed))
    }
}

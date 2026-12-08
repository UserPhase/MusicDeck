package app.musicdeck.android

/** Deadlines are measured from when a request left this device, never when its reply arrived. */
internal class AndroidPlaybackLease(private val now: () -> Long) {
    companion object {
        const val DURATION_MS = 5_000L
        private const val MARGIN_MS = 100L
    }

    private val pending = linkedMapOf<Long, Long>()
    private var sequence = 0L
    var deadline: Long? = null
        private set

    fun expired(): Boolean = deadline?.let { it <= now() } == true

    fun renew(): Long = (++sequence).also { pending[it] = now() }

    fun acknowledge(sequence: Long): Boolean {
        val sent = pending[sequence] ?: return false
        pending.keys.removeAll { it <= sequence }
        if (expired()) return false
        return arm(sent)
    }

    fun arm(sent: Long): Boolean {
        val expires = sent + DURATION_MS - MARGIN_MS
        if (expires <= now() || expires <= (deadline ?: Long.MIN_VALUE)) return false
        deadline = expires
        return true
    }

    fun disconnect() { pending.clear() }

    fun clear() {
        disconnect()
        deadline = null
    }
}

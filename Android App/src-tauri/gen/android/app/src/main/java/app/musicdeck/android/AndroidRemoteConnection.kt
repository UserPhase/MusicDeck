package app.musicdeck.android

import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.webkit.CookieManager
import androidx.media3.common.util.UnstableApi
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.util.concurrent.TimeUnit

internal enum class AndroidRemoteMode {
    VIEW, PLAYER, INACTIVE;

    companion object {
        fun resolve(viewVisible: Boolean?, ownedPlayback: Boolean): AndroidRemoteMode = when {
            ownedPlayback && viewVisible != true -> PLAYER
            viewVisible != null -> VIEW
            else -> INACTIVE
        }
    }
}

/** The socket follows the native player across activities. A WebView is only an optional controller. */
@UnstableApi
internal class AndroidRemoteConnection private constructor(
    private val origin: String,
    private val account: String,
    private val deviceId: String,
) {
    companion object {
        private const val MAX_FRAME = 1024 * 1024
        private val client = OkHttpClient.Builder().followRedirects(false).followSslRedirects(false)
            .pingInterval(15, TimeUnit.SECONDS).build()
        private var current: AndroidRemoteConnection? = null

        fun attach(origin: String, account: String, device: String, view: View): AndroidRemoteConnection {
            require(account.length in 1..512 && device.length in 1..160)
            val existing = current
            val connection = if (existing != null && existing.origin == origin && existing.account == account && existing.deviceId == device) {
                existing
            } else {
                existing?.close(pause = true)
                AndroidRemoteConnection(origin, account, device).also { current = it }
            }
            connection.view = view
            if (connection.open) connection.emit("open") else connection.connect()
            connection.publishLease()
            return connection
        }

        fun playerChanged(service: MusicDeckPlaybackService) {
            if (MusicDeckPlaybackService.active === service) current?.playerChanged()
        }

        fun playerDestroyed() { current?.playerChanged() }

        fun allowsPlayback(origin: String, account: String): Boolean {
            val connection = current?.takeIf { it.origin == origin && it.account == account } ?: return true
            if (connection.sessionRevoked) return false
            connection.checkExpiry()
            return connection.provisionalActive() || (connection.activeDevice == null || connection.activeDevice == connection.deviceId) &&
                (!connection.fenced || connection.open)
        }

        fun outputFenced(origin: String?, account: String?) =
            current?.takeIf { it.origin == origin && it.account == account }
                ?.let { (it.fenced || it.lease.expired()) &&
                    !it.provisionalActive() } == true
    }

    class View(val deliver: (String, JSONObject) -> Unit, var visible: Boolean) {
        var initialized = false
    }

    private val main = Handler(Looper.getMainLooper())
    private val lease = AndroidPlaybackLease(SystemClock::elapsedRealtime)
    private var view: View? = null
    private var socket: WebSocket? = null
    private var open = false
    private var ended = false
    private var sessionRevoked = false
    private var attempting = 0
    private var registered: JSONObject? = null
    private var generation: String? = null
    private var activeDevice: String? = null
    private var canLease: Boolean? = null
    private var fenced = false
    private var registrationAt: Long? = null
    private var reportedPlaying = false
    private var lastState: String? = null
    private var lastQueue: JSONObject? = null
    private val clockOffsets = ArrayDeque<Long>()
    private var preparedSource: String? = null
    private var sourceResume: Pair<String, Long>? = null
    private var readyTarget: Pair<String, Long>? = null
    private var provisionalDeadline: Long? = null
    private val provisionalExpiry = Runnable { clearProvisional(); fence() }
    private var renewalScheduled = false
    private val renew = Runnable { renewalScheduled = false; sendRenewal() }
    private val expiry = Runnable { checkExpiry() }
    private val reconnect = Runnable { connect() }
    private val sample = Runnable { publishNative() }

    private fun service() = MusicDeckPlaybackService.active?.takeIf { it.hasPlayback(origin, account) }

    private fun viewVisible() = view?.let { it.visible && it.initialized } == true

    private fun emit(event: String, fields: JSONObject = JSONObject()) { view?.deliver?.invoke(event, fields) }

    fun sendFrom(view: View, frame: String) {
        if (this.view !== view || frame.toByteArray().size > MAX_FRAME) return
        val message = JSONObject(frame)
        if (sessionRevoked && message.optString("type") != "PLAYBACK_STOPPED") return
        when (message.optString("type")) {
            "REGISTER" -> {
                registered = message.put("device_id", deviceId).put("expectedAccount", account)
                val initialize = !view.initialized
                view.initialized = true
                if (!register(initialize)) view.initialized = false
            }
            // Only the socket owner renews the output lease.
            "RENEW_PLAYBACK_LEASE", "RELEASE_PLAYBACK_LEASE" -> Unit
            "STATE" -> {
                val player = service()
                if (view.visible || player == null) {
                    val native = player?.remoteState()
                    if (native != null) {
                        val old = message.optJSONObject("state")?.optJSONObject("current_track")?.optString("id")
                        if (old != native.optJSONObject("current_track")?.optString("id")) {
                            message.remove("queue")
                            message.remove("clear_queue")
                        }
                        message.put("state", native)
                    }
                    if (message.optJSONObject("state")?.optBoolean("playing") == true) beginPlaying()
                    else reportedPlaying = false
                    send(message)
                }
            }
            "READY" -> {
                if (send(message)) readyTarget = message.getString("transferId") to SystemClock.elapsedRealtime()
            }
            else -> send(message)
        }
    }

    fun visibility(view: View, visible: Boolean) {
        if (this.view !== view) return
        view.visible = visible
        checkExpiry()
        register(initialize = false)
        publishNative()
    }

    fun detach(view: View) {
        if (this.view !== view) return
        this.view = null
        if (AndroidRemoteMode.resolve(null, service() != null) == AndroidRemoteMode.INACTIVE) close() else {
            register(initialize = false)
            publishNative()
        }
    }

    private fun connect() {
        main.removeCallbacks(reconnect)
        if (ended || socket != null) return
        val url = origin.toHttpUrlOrNull()?.newBuilder()?.encodedPath("/api/v1/remote")?.build() ?: return
        val cookies = CookieManager.getInstance().getCookie(url.toString()).orEmpty()
        if (cookies.isBlank()) { close(pause = generation != null, code = 4001); return }
        val request = Request.Builder().url(url).header("Cookie", cookies).header("Origin", origin).build()
        socket = client.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) = enqueue(webSocket) {
                open = true
                view?.initialized = false
                lastState = null
                lastQueue = null
                register(initialize = true)
                emit("open")
                publishNative()
            }
            override fun onMessage(webSocket: WebSocket, text: String) = enqueue(webSocket) {
                if (text.toByteArray().size <= MAX_FRAME) runCatching { receive(JSONObject(text), text) }
            }
            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) = enqueue(webSocket) {
                webSocket.close(1000, null)
                disconnected(code, reason)
            }
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) = enqueue(webSocket) {
                if (response?.code == 401) disconnected(4001, "Session expired")
                else disconnected(1006, "Android device control disconnected")
            }
        })
    }

    private fun enqueue(from: WebSocket, work: () -> Unit) {
        main.post { if (socket === from && !ended) work() }
    }

    private fun disconnected(code: Int, reason: String) {
        open = false
        socket = null
        view?.initialized = false
        lease.disconnect()
        clockOffsets.clear()
        main.removeCallbacks(renew)
        renewalScheduled = false
        if (code in setOf(4001, 4002, 4009)) {
            close(pause = true, code = code)
            return
        }
        emit("close", JSONObject().put("code", code).put("reason", reason))
        if (service() != null || view != null) {
            main.postDelayed(reconnect, (500L shl attempting.coerceAtMost(6)).coerceAtMost(30_000L))
            attempting++
        } else close()
    }

    private fun close(pause: Boolean = false, code: Int = 1000) {
        ended = true
        main.removeCallbacksAndMessages(null)
        if (pause) fence()
        socket?.close(1000, null)
        socket = null
        emit("close", JSONObject().put("code", code).put("reason", "Android device control ended"))
        view = null
        if (current === this) current = null
    }

    private fun send(message: JSONObject): Boolean {
        if (!open) return false
        val text = message.toString()
        val connection = socket ?: return false
        return text.toByteArray().size <= MAX_FRAME && connection.queueSize() < MAX_FRAME && connection.send(text)
    }

    private fun register(initialize: Boolean): Boolean {
        val template = registered ?: return false
        val message = JSONObject(template.toString()).put("requestInitialState", initialize)
        if (!viewVisible()) message.put("can_receive", false)
        service()?.remoteState()?.let { message.put("state", it) }
        if (generation != null) message.put("leaseGeneration", generation) else message.remove("leaseGeneration")
        val playing = message.optJSONObject("state")?.optBoolean("playing") == true
        if (playing && registrationAt == null) registrationAt = SystemClock.elapsedRealtime()
        if (!send(message)) return false
        if (playing) beginPlaying() else reportedPlaying = false
        return true
    }

    private fun receive(message: JSONObject, text: String) {
        if (sessionRevoked) return
        checkExpiry()
        if (message.has("server_time")) {
            clockOffsets.addLast(message.getLong("server_time") - SystemClock.elapsedRealtime())
            if (clockOffsets.size > 7) clockOffsets.removeFirst()
        }
        val type = message.optString("type")
        when (type) {
            "SESSION_REVOKED" -> {
                sessionRevoked = true
                val player = service()
                fence(notifyView = false)
                if (player != null && !player.remoteState().optBoolean("playing")) {
                    send(JSONObject().put("type", "PLAYBACK_STOPPED"))
                }
                if (view?.initialized == true) emit("message", JSONObject().put("data", text))
                return
            }
            "INITIAL_STATE", "STATE_SYNC" -> {
                if (type == "INITIAL_STATE") {
                    attempting = 0
                    canLease = message.optLong("playbackLeaseMs") == AndroidPlaybackLease.DURATION_MS
                    if (canLease == false && !fenced) {
                        lease.clear()
                        main.removeCallbacks(expiry)
                        publishLease()
                    }
                }
                activeDevice = message.optJSONObject("state")?.optString("device_id")?.takeUnless { it == "null" || it.isEmpty() }
                val next = message.optString("leaseGeneration").ifEmpty { null }
                if (canLease == true && activeDevice == deviceId && next != null) {
                    if (generation != next) {
                        generation = next
                        lease.disconnect()
                        registrationAt?.let { if (lease.arm(it)) scheduleFence() }
                    }
                    renewLease()
                } else if (activeDevice != null && activeDevice != deviceId &&
                    (generation != null || service()?.remoteState()?.optBoolean("playing") == true)) fence()
            }
            "PLAYBACK_LEASE" -> {
                if (message.optString("device_id") == deviceId && message.optString("leaseGeneration") == generation &&
                    message.optLong("leaseMs") == AndroidPlaybackLease.DURATION_MS &&
                    lease.acknowledge(message.optLong("sequence", -1))) {
                    if (fenced) {
                        fenced = false
                        service()?.applyRemoteFence()
                    }
                    clearProvisional()
                    scheduleFence()
                }
                return
            }
            "PLAYBACK_LEASE_EXPIRED" -> {
                if (message.optString("leaseGeneration") == generation) fence()
                return
            }
            "DEACTIVATE" -> fence(notifyView = false)
            "START_TRANSFER" -> {
                val ready = readyTarget
                if (ready != null && ready.first == message.optString("transferId")) {
                    val remaining = message.optLong("timeoutMs", AndroidPlaybackLease.DURATION_MS)
                    val until = minOf(ready.second + AndroidPlaybackLease.DURATION_MS,
                        SystemClock.elapsedRealtime() + remaining) - 100
                    if (until <= SystemClock.elapsedRealtime()) {
                        transferFailed(ready.first, "Android's playback handoff permission expired.")
                        return
                    }
                    provisionalDeadline = until
                    main.postDelayed(provisionalExpiry, until - SystemClock.elapsedRealtime())
                }
            }
            "ABORT_TRANSFER" -> if (message.optString("transferId") == readyTarget?.first) {
                val started = provisionalDeadline != null
                clearProvisional()
                if (started) fence()
            }
        }
        val ownedPlayback = service() != null
        if (ownedPlayback && (!viewVisible() || preparedSource != null &&
                message.optString("transferId") == preparedSource) && nativeMessage(type, message)) return
        if (view?.initialized == true) emit("message", JSONObject().put("data", text))
    }

    private fun beginPlaying() {
        if (!reportedPlaying) registrationAt = SystemClock.elapsedRealtime()
        if (open && canLease != false && lease.deadline == null && !fenced && (activeDevice == null || activeDevice == deviceId)) {
            registrationAt?.let { if (lease.arm(it)) scheduleFence() }
        }
        reportedPlaying = true
    }

    private fun renewLease() {
        if (!open) return
        if (renewalScheduled) return
        sendRenewal()
    }

    private fun sendRenewal() {
        val id = generation ?: return
        if (!open) return
        send(JSONObject().put("type", "RENEW_PLAYBACK_LEASE").put("sequence", lease.renew())
            .put("device_id", deviceId).put("leaseGeneration", id))
        renewalScheduled = true
        main.postDelayed(renew, 2_000)
    }

    private fun scheduleFence() {
        main.removeCallbacks(expiry)
        lease.deadline?.let { main.postDelayed(expiry, (it - SystemClock.elapsedRealtime()).coerceAtLeast(0)) }
        publishLease()
    }

    private fun publishLease() {
        val deadline = lease.deadline
        val remaining = if (fenced) 0 else deadline?.let { (it - SystemClock.elapsedRealtime()).coerceAtLeast(0) }
        val state = JSONObject().put("type", "ANDROID_OUTPUT_LEASE").put("remainingMs", remaining ?: JSONObject.NULL)
        if (remaining != null) state.put("expiresAt", System.currentTimeMillis() + remaining)
        emit("message", JSONObject().put("data", state.toString()))
    }

    private fun checkExpiry() {
        val now = SystemClock.elapsedRealtime()
        if (lease.expired() || provisionalDeadline?.let { it <= now } == true) fence()
    }

    private fun provisionalActive() = provisionalDeadline?.let { it > SystemClock.elapsedRealtime() } == true

    private fun clearProvisional() {
        readyTarget = null
        provisionalDeadline = null
        main.removeCallbacks(provisionalExpiry)
    }

    private fun fence(notifyView: Boolean = true) {
        fenced = true
        clearProvisional()
        generation = null
        registrationAt = null
        lease.clear()
        main.removeCallbacks(expiry)
        main.removeCallbacks(renew)
        renewalScheduled = false
        val player = service()
        if (player != null) player.pauseRemoteOutput()
        else if (notifyView) emit("message", JSONObject().put("data", JSONObject().put("type", "DEACTIVATE").toString()))
        publishLease()
    }

    private fun playerChanged() {
        val player = service()
        if (player?.remoteState()?.optBoolean("playing") == true) beginPlaying()
        if (AndroidRemoteMode.resolve(view?.visible, player != null) == AndroidRemoteMode.INACTIVE) close()
        else if (player != null || !viewVisible()) {
            main.removeCallbacks(sample)
            main.post(sample)
        }
    }

    private fun publishNative() {
        main.removeCallbacks(sample)
        if (!open || sessionRevoked || registered == null) return
        val player = service()
        val background = !viewVisible()
        if (player == null && (!background || lastState == null)) return
        val state = player?.remoteState() ?: JSONObject().put("current_track", JSONObject.NULL)
            .put("position_ms", 0).put("duration_ms", 0).put("playing", false).put("volume", 1)
        val playing = state.optBoolean("playing")
        val claim = playing && !reportedPlaying
        if (playing) beginPlaying() else reportedPlaying = false
        val message = JSONObject().put("type", "STATE").put("state", state).put("claim", claim)
        val queue = if (background) player?.remoteQueue() else null
        val queueChanged = background && queue !== lastQueue
        if (queueChanged) {
            if (queue != null) message.put("queue", queue) else message.put("clear_queue", true)
        }
        if ((state.toString() != lastState || queueChanged) &&
            (send(message) || message.has("queue") && send(message.apply {
                remove("queue")
                put("clear_queue", true)
            }))) {
            lastState = state.toString()
            if (background) lastQueue = queue
        }
        if (playing) main.postDelayed(sample, 5_000)
    }

    private fun nativeMessage(type: String, frame: JSONObject): Boolean {
        val player = service() ?: return false
        val id = frame.optString("transferId")
        when (type) {
            "EXECUTE" -> {
                executeNative(player, frame)
            }
            "REQUEST_SNAPSHOT", "PAUSE_FOR_TRANSFER" -> {
                runCatching {
                    val snapshot = player.remoteCapture()
                    if (type == "REQUEST_SNAPSHOT") preparedSource = id
                    else {
                        check(preparedSource == id) { "Android did not prepare the source." }
                        player.pauseRemoteOutput()
                        val position = player.remoteState().getLong("position_ms")
                        if (snapshot.getBoolean("playing")) sourceResume = snapshot.getString("trackId") to position
                        snapshot.put("exactPositionMs", position)
                    }
                    check(send(JSONObject().put("type", if (type == "REQUEST_SNAPSHOT") "SNAPSHOT" else "SOURCE_PAUSED")
                        .put("transferId", id).put("snapshot", snapshot))) { "The Android playback queue is too large to transfer." }
                }.onFailure { transferFailed(id, it.message ?: "Android could not transfer this queue.") }
            }
            "ABORT_TRANSFER", "TRANSFER_COMPLETE" -> {
                if (preparedSource != id) return false
                preparedSource = null
                val stopped = player.remoteState()
                val resume = sourceResume
                if (type == "ABORT_TRANSFER" && frame.optBoolean("resume") && resume != null &&
                    resumedTrackMatches(stopped, resume)) {
                    runCatching { player.remoteCommand(JSONObject().put("type", "PLAY")) }
                }
                sourceResume = null
            }
            "INITIALIZE_PLAYER" -> transferFailed(id, "Open MusicDeck on Android to receive a playback transfer.")
            else -> return false
        }
        return true
    }

    private fun executeNative(player: MusicDeckPlaybackService, frame: JSONObject) {
        val source = socket
        val result = JSONObject().put("type", "COMMAND_RESULT").put("requestId", frame.getString("requestId"))
            .put("expiresAt", frame.opt("expiresAt"))
        val command = frame.getJSONObject("command")
        val now = SystemClock.elapsedRealtime()
        val timeout = frame.optLong("timeoutMs", 8_000).coerceIn(0, 20_000)
        val serverLimit = if (frame.has("deadlineAt")) clockOffsets.maxOrNull()?.let { frame.getLong("deadlineAt") - it } else null
        val until = minOf(now + timeout, serverLimit ?: Long.MAX_VALUE)
        fun reply(error: String? = null) {
            if (source !== socket || !open || ended) return
            result.put("ok", error == null)
            if (error == null) result.put("state", player.remoteState()) else result.put("message", error)
            send(result)
            publishNative()
        }
        runCatching {
            check(SystemClock.elapsedRealtime() < until) { "Android playback command expired." }
            player.remoteCommand(command)
        }.onFailure { reply(it.message ?: "Android could not execute the command."); return }
        val check = object : Runnable {
            override fun run() {
                if (source !== socket || ended || service() !== player) return
                if (SystemClock.elapsedRealtime() >= until) reply("Android playback did not confirm the command before its deadline.")
                else if (player.remoteCommandSettled(command)) reply()
                else main.postDelayed(this, 100)
            }
        }
        check.run()
    }

    private fun transferFailed(id: String, message: String) {
        send(JSONObject().put("type", "TRANSFER_FAILED").put("transferId", id).put("message", message))
    }

    private fun resumedTrackMatches(state: JSONObject, resume: Pair<String, Long>): Boolean =
        !state.optBoolean("playing") && state.optJSONObject("current_track")?.optString("id") == resume.first &&
            kotlin.math.abs(state.optLong("position_ms") - resume.second) < 750
}

package app.musicdeck.android

import android.Manifest
import android.content.ComponentName
import android.content.Context
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.KeyEvent
import android.webkit.WebView
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.media3.common.util.UnstableApi
import androidx.media3.session.MediaController
import androidx.media3.session.SessionToken
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import androidx.webkit.WebMessageCompat
import com.google.common.util.concurrent.ListenableFuture
import org.json.JSONObject
import java.lang.ref.WeakReference
import java.util.concurrent.Executors

@androidx.annotation.OptIn(UnstableApi::class)
internal class AndroidPlaybackBridge(
    private val host: AppCompatActivity,
    private val gateway: Uri,
    private val onDownloadsActiveChanged: (Boolean) -> Unit = {},
) {
    companion object {
        private const val MAX_PLAYBACK_MESSAGE = 16_000_000
        private const val MAX_FILE_MESSAGE = 1_401_000
        private const val MAX_DOWNLOAD_STATUS_MESSAGE = 4096
        private val messageId = Regex("""^\s*\{\s*"id"\s*:\s*(\d+)""")
    }

    private val origin = "${gateway.scheme}://${gateway.encodedAuthority}"
    private val main = Handler(Looper.getMainLooper())
    private var connection: ListenableFuture<MediaController>? = null
    private data class Pending(
        val id: Int, val deadline: Long, val request: JSONObject, val reply: JavaScriptReplyProxy,
        val queue: PlaybackQueue,
    )
    private var pending: Pending? = null
    private data class PendingStart(val handoff: MusicDeckPlaybackService.StartHandoff, val reply: JavaScriptReplyProxy)
    private var pendingStart: PendingStart? = null
    private data class Start(val id: Int, val owner: String, val key: String, val visit: Long)
    private var acceptedStart: Start? = null
    private val expire = Runnable { cancelPending(notify = true) }
    private var target: JavaScriptReplyProxy? = null
    private var targetOwner: String? = null
    private var observedService: MusicDeckPlaybackService? = null
    private var unobserve: (() -> Unit)? = null
    private val cancelledCommands = linkedSetOf<Int>()
    private var view: WebView? = null
    private var visible = false
    private var closed = false
    private var remoteView: AndroidRemoteConnection.View? = null
    private var remoteConnection: AndroidRemoteConnection? = null
    private var remoteId: Int? = null
    private var documentGeneration = 0L
    private val offlineFiles = OfflinePlaybackFiles(host, origin)
    private val offlineWorker = Executors.newSingleThreadExecutor()
    private val queueWorker = Executors.newSingleThreadExecutor()
    private val appContext = host.applicationContext
    private val remoteVolume = AndroidRemoteVolumeState()
    private val tick = Runnable { pushSnapshot() }

    fun install(view: WebView) {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return
        this.view = view
        WebViewCompat.addWebMessageListener(view, "musicdeckAndroidRemote", setOf(origin)) { _, message, _, mainFrame, reply ->
            if (!mainFrame || closed || message.type != WebMessageCompat.TYPE_STRING) return@addWebMessageListener
            val data = message.data ?: return@addWebMessageListener
            if (data.length > 2_100_000) return@addWebMessageListener
            val request = runCatching { JSONObject(data) }.getOrNull() ?: return@addWebMessageListener
            val id = request.optInt("id")
            runCatching {
                when (request.optString("action")) {
                    "attach" -> {
                        detachRemote()
                        val attachment = AndroidRemoteConnection.View({ event, fields ->
                            post(reply, fields.put("id", id).put("event", event))
                        }, visible)
                        remoteId = id
                        remoteView = attachment
                        remoteConnection = AndroidRemoteConnection.attach(origin, request.getString("account"),
                            request.getString("deviceId"), attachment)
                    }
                    "send" -> if (id == remoteId) remoteView?.let {
                        remoteConnection?.sendFrom(it, request.getString("data"))
                    }
                    "detach" -> if (id == remoteId) detachRemote()
                }
            }.onFailure {
                detachRemote()
                post(reply, JSONObject().put("id", id).put("event", "close").put("code", 1006)
                    .put("reason", "Android device control could not open the bridge."))
            }
        }
        WebViewCompat.addWebMessageListener(view, "musicdeckAndroidOffline", setOf(origin)) { _, message, _, mainFrame, reply ->
            if (!mainFrame || closed || message.type != WebMessageCompat.TYPE_STRING) return@addWebMessageListener
            val text = message.data ?: return@addWebMessageListener
            if (text.length > MAX_FILE_MESSAGE) {
                oversized(text, reply, "The offline audio chunk was too large.")
                return@addWebMessageListener
            }
            offlineWorker.execute {
                val request = runCatching { JSONObject(text) }.getOrNull() ?: return@execute
                val response = JSONObject().put("id", request.optInt("id"))
                try {
                    response.put("ready", offlineFiles.execute(request))
                } catch (_: Exception) {
                    if (request.optString("action") in setOf("begin", "write", "commit", "abort")) offlineFiles.abort()
                    response.put("error", "Could not prepare the downloaded audio for Android.")
                }
                main.post { if (!closed) post(reply, response) }
            }
        }
        WebViewCompat.addWebMessageListener(view, "musicdeckAndroidSession", setOf(origin)) { _, message, _, mainFrame, reply ->
            if (!mainFrame || closed || message.type != WebMessageCompat.TYPE_STRING) return@addWebMessageListener
            val data = message.data ?: return@addWebMessageListener
            if (data.length > MAX_PLAYBACK_MESSAGE) {
                oversized(data, reply, "The Android playback queue is too large to send. Try a smaller queue.")
                return@addWebMessageListener
            }
            val small = if (data.length <= 2048) runCatching { JSONObject(data) }.getOrNull() else null
            if (small != null && small.optString("action") !in setOf("load", "queue")) {
                receive(small, reply, null)
                return@addWebMessageListener
            }
            prepare(data, small, reply)
        }
        WebViewCompat.addWebMessageListener(view, "musicdeckAndroidDownloads", setOf(origin)) { _, message, _, mainFrame, _ ->
            if (!mainFrame || closed || message.type != WebMessageCompat.TYPE_STRING) return@addWebMessageListener
            val data = message.data ?: return@addWebMessageListener
            if (data.length > MAX_DOWNLOAD_STATUS_MESSAGE) return@addWebMessageListener
            val payload = runCatching { JSONObject(data) }.getOrNull() ?: return@addWebMessageListener
            handleDownloadStatus(payload)
        }
        WebViewCompat.addWebMessageListener(view, "musicdeckAndroidRemoteVolume", setOf(origin)) { _, message, _, mainFrame, _ ->
            if (!mainFrame || closed || message.type != WebMessageCompat.TYPE_STRING) return@addWebMessageListener
            val data = message.data ?: return@addWebMessageListener
            if (data.length > MAX_DOWNLOAD_STATUS_MESSAGE) return@addWebMessageListener
            val payload = runCatching { JSONObject(data) }.getOrNull() ?: return@addWebMessageListener
            val active = payload.optBoolean("active", false)
            val reportedVolume = if (payload.has("volume") && !payload.isNull("volume")) {
                payload.optDouble("volume", Double.NaN).takeIf { it.isFinite() }
            } else {
                null
            }
            val deviceName = if (payload.isNull("deviceName")) null else payload.optString("deviceName")
            remoteVolume.syncFromWeb(active, reportedVolume, deviceName, SystemClock.elapsedRealtime())
        }
    }

    fun handleHardwareVolumeKey(keyCode: Int, action: Int): Boolean {
        val direction = when (keyCode) {
            KeyEvent.KEYCODE_VOLUME_UP -> 1
            KeyEvent.KEYCODE_VOLUME_DOWN -> -1
            else -> return false
        }
        if (closed || !remoteVolume.remoteActive) return false
        if (action == KeyEvent.ACTION_UP) return true
        if (action != KeyEvent.ACTION_DOWN) return false
        val nextVolume = remoteVolume.step(direction, SystemClock.elapsedRealtime()) ?: return false
        val targetView = view ?: return false
        val detail = JSONObject()
            .put("volume", nextVolume)
            .put("direction", direction)
        targetView.evaluateJavascript(
            "window.dispatchEvent(new CustomEvent('musicdeck:android-remote-volume', { detail: $detail }))",
            null,
        )
        return true
    }

    private fun handleDownloadStatus(payload: JSONObject) {
        val active = payload.optBoolean("active", false)
        if (!active) {
            stopBackgroundDownloads()
            return
        }
        val remaining = payload.optInt("remainingCount", 0).coerceAtLeast(0)
        val downloading = payload.optInt("downloadingCount", 0).coerceAtLeast(0)
        val title = payload.optString("currentTitle").takeIf { it.isNotBlank() }
        val received = payload.optLong("receivedBytes", 0L).coerceAtLeast(0L)
        val total = if (payload.isNull("totalBytes")) null else payload.optLong("totalBytes", -1L).takeIf { it > 0L }
        val progress = AndroidDownloadProgress(
            active = true,
            remainingCount = remaining,
            downloadingCount = downloading,
            currentTitle = title,
            receivedBytes = received,
            totalBytes = total,
        )
        requestMediaNotifications()
        val started = MusicDeckDownloadService.update(appContext, gateway, progress) {
            main.post {
                if (!closed) onDownloadsActiveChanged(false)
            }
        }
        onDownloadsActiveChanged(started)
    }

    private fun stopBackgroundDownloads() {
        MusicDeckDownloadService.stop(appContext)
        onDownloadsActiveChanged(false)
    }

    private fun oversized(data: String, reply: JavaScriptReplyProxy, message: String) {
        val id = messageId.find(data.take(128))?.groupValues?.get(1)?.toIntOrNull()
        if (id != null) failure(id, reply, message)
        else post(reply, JSONObject().put("error", message))
    }

    private fun prepare(data: String, small: JSONObject?, reply: JavaScriptReplyProxy) {
        val generation = documentGeneration
        queueWorker.execute {
            val request = small ?: runCatching { JSONObject(data) }.getOrNull()
            val result = runCatching {
                requireNotNull(request)
                val action = request.optString("action")
                if (action == "load" || action == "queue") {
                    check(request.optLong("deadline") > System.currentTimeMillis()) { "Android playback request expired." }
                    PlaybackQueue(appContext, request, origin, request.getString("owner"))
                } else null
            }
            main.post {
                if (closed || generation != documentGeneration) return@post
                if (result.isSuccess && request != null) receive(request, reply, result.getOrNull())
                else {
                    val message = result.exceptionOrNull()?.message ?: "Android could not prepare the playback queue."
                    if (request != null) failure(request.optInt("id"), reply, message)
                    else oversized(data, reply, message)
                }
            }
        }
    }

    private fun receive(request: JSONObject, reply: JavaScriptReplyProxy, queue: PlaybackQueue?) {
        val action = request.optString("action")
        if (action == "unsubscribe") {
            if (request.optString("owner") == targetOwner) resetDocument()
            return
        }
        if (action == "cancel") {
            val id = request.optInt("command")
            when {
                pendingStart?.handoff?.id == id -> cancelPendingStart(notify = true)
                pending?.id == id -> cancelPending(notify = true)
                acceptedStart?.id == id -> acceptedStart?.let {
                    acceptedStart = null
                    MusicDeckPlaybackService.active?.cancelStart(origin, it.owner, it.key, it.visit)
                }
                else -> {
                    cancelledCommands.add(id)
                    if (cancelledCommands.size > 64) cancelledCommands.remove(cancelledCommands.first())
                }
            }
            return
        }
        val id = request.optInt("id")
        val owner = request.optString("owner")
        val deadline = request.optLong("deadline")
        if (cancelledCommands.remove(id) || owner.isBlank() || deadline <= System.currentTimeMillis()) {
            failure(id, reply, "Android playback request expired or was cancelled.")
            return
        }
        target = reply
        targetOwner = owner
        val service = MusicDeckPlaybackService.active
        when {
            action == "load" && queue != null && request.optBoolean("autoplay", true) &&
                service?.isPlaybackOngoing() != true -> handOffStart(request, queue, reply)
            action == "load" && queue != null && service == null -> connect(Pending(id, deadline, request, reply, queue))
            else -> {
                if (action == "pause" || action == "stop") {
                    MusicDeckPlaybackService.cancelQueuedStart(origin, owner)
                    cancelPendingStart(notify = true)
                }
                execute(request, reply, queue)
            }
        }
    }

    private fun observePlayback() {
        val owner = targetOwner
        val service = MusicDeckPlaybackService.active?.takeIf {
            !closed && target != null && owner != null && it.hasPlayback(origin, owner)
        }
        if (service === observedService) return
        unobserve?.invoke()
        observedService = service
        unobserve = service?.watchSnapshots {
            main.removeCallbacks(tick)
            if (!closed) main.post(tick)
        }
    }

    private fun pushSnapshot() {
        if (closed) return
        val reply = target ?: return
        val owner = targetOwner ?: return
        observePlayback()
        val service = observedService
        post(reply, JSONObject().put("snapshot", service?.snapshot(origin, owner) ?: idle(owner)))
        if (visible && target != null && service?.hasAdvancingPosition(origin, owner) == true) main.postDelayed(tick, 750)
    }

    private fun handOffStart(request: JSONObject, queue: PlaybackQueue, reply: JavaScriptReplyProxy) {
        cancelPending(notify = true)
        cancelPendingStart(notify = true)
        val bridge = WeakReference(this)
        val handoff = MusicDeckPlaybackService.StartHandoff(origin, request, queue) { command, result ->
            bridge.get()?.completeStart(command, result)
        }
        pendingStart = PendingStart(handoff, reply)
        runCatching { MusicDeckPlaybackService.enqueueStart(appContext, handoff) }
            .onFailure { completeStart(handoff, Result.failure(it)) }
    }

    private fun completeStart(handoff: MusicDeckPlaybackService.StartHandoff, result: Result<JSONObject>) {
        val command = pendingStart?.takeIf { it.handoff === handoff } ?: return
        pendingStart = null
        respond(handoff.request, command.reply, result)
    }

    private fun cancelPendingStart(notify: Boolean) {
        val command = pendingStart ?: return
        pendingStart = null
        command.handoff.cancelled = true
        if (notify) failure(command.handoff.id, command.reply, "Android playback request expired or was cancelled.")
    }

    private fun connect(command: Pending) {
        cancelPending(notify = true)
        connection?.let { MediaController.releaseFuture(it) }
        connection = null
        pending = command
        main.postDelayed(expire, (command.deadline - System.currentTimeMillis()).coerceAtLeast(0))
        val controller = runCatching {
            MediaController.Builder(host, SessionToken(host,
                ComponentName(host, MusicDeckPlaybackService::class.java))).buildAsync()
        }.getOrElse { cancelPending(notify = true); return }
        connection = controller
        controller.addListener({
            if (closed || pending !== command || connection !== controller) return@addListener
            if (System.currentTimeMillis() >= command.deadline || runCatching { controller.get() }.isFailure ||
                MusicDeckPlaybackService.active == null) {
                cancelPending(notify = true)
                return@addListener
            }
            pending = null
            main.removeCallbacks(expire)
            execute(command.request, command.reply, command.queue)
        }, ContextCompat.getMainExecutor(host))
    }

    private fun cancelPending(notify: Boolean) {
        val command = pending ?: return
        pending = null
        main.removeCallbacks(expire)
        connection?.let { MediaController.releaseFuture(it) }
        connection = null
        if (notify) failure(command.id, command.reply, "Android playback request expired or was cancelled.")
    }

    private fun failure(id: Int, reply: JavaScriptReplyProxy, message: String) {
        post(reply, JSONObject().put("id", id).put("error", message))
    }

    private fun execute(request: JSONObject, reply: JavaScriptReplyProxy, queue: PlaybackQueue?) {
        val outcome = runCatching {
            val service = MusicDeckPlaybackService.active
            val action = request.optString("action")
            check(request.optLong("deadline") > System.currentTimeMillis()) { "Android playback request expired." }
            service?.execute(origin, request, queue) ?: when (action) {
                "snapshot", "state", "stop" -> idle(request.getString("owner"))
                else -> error("Android media service is unavailable.")
            }
        }
        respond(request, reply, outcome)
    }

    private fun respond(request: JSONObject, reply: JavaScriptReplyProxy, outcome: Result<JSONObject>) {
        val result = JSONObject().put("id", request.optInt("id"))
        val action = request.optString("action")
        outcome.onSuccess { snapshot ->
            result.put("snapshot", snapshot)
            if (action in setOf("load", "play", "pause", "stop")) acceptedStart = null
            if (!snapshot.isNull("key") && (action == "play" ||
                (action == "load" && request.optBoolean("autoplay", true)))) {
                acceptedStart = Start(request.optInt("id"), request.getString("owner"), snapshot.getString("key"), snapshot.getLong("visit"))
                requestMediaNotifications()
            }
        }.onFailure { error ->
            val message = if (error is IllegalStateException) error.message ?: "Android playback command failed."
                else "Android could not apply the MusicDeck playback command."
            result.put("error", message)
        }
        if (action == "snapshot") {
            val generation = documentGeneration
            queueWorker.execute {
                val serialized = result.toString()
                main.post {
                    if (closed || generation != documentGeneration) return@post
                    if (serialized.length > MAX_PLAYBACK_MESSAGE) {
                        failure(request.optInt("id"), reply, "The Android playback queue is too large to restore in the app.")
                    } else postText(reply, serialized)
                }
            }
        } else post(reply, result)
        main.removeCallbacks(tick)
        observePlayback()
        val owner = targetOwner
        if (visible && owner != null && observedService?.hasAdvancingPosition(origin, owner) == true) main.postDelayed(tick, 750)
    }

    private fun idle(owner: String) = JSONObject().put("owner", owner).put("key", JSONObject.NULL)
        .put("state", "idle").put("position", 0).put("duration", 0).put("seekable", false)

    private fun post(reply: JavaScriptReplyProxy, message: JSONObject) {
        postText(reply, message.toString())
    }

    private fun postText(reply: JavaScriptReplyProxy, message: String) {
        try { reply.postMessage(message) }
        catch (_: IllegalStateException) {
            if (target === reply) {
                target = null
                targetOwner = null
                observePlayback()
            }
        }
    }

    private fun requestMediaNotifications() {
        if (Build.VERSION.SDK_INT < 33 || !host.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) return
        if (ContextCompat.checkSelfPermission(host, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) return
        val prefs = host.getSharedPreferences("musicdeck-media", Context.MODE_PRIVATE)
        if (prefs.getBoolean("notification-requested", false)) return
        prefs.edit().putBoolean("notification-requested", true).apply()
        host.requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 760)
    }

    fun stopPlayback() {
        cancelPending(notify = true)
        cancelPendingStart(notify = true)
        targetOwner?.let {
            MusicDeckPlaybackService.cancelQueuedStart(origin, it)
            MusicDeckPlaybackService.active?.stopAtGateway(origin, it)
        }
    }

    fun setVisible(visible: Boolean) {
        this.visible = visible
        remoteView?.let { remoteConnection?.visibility(it, visible) }
        main.removeCallbacks(tick)
        observePlayback()
        if (visible && !closed && target != null) main.post(tick)
    }

    fun resetDocument() {
        cancelPendingStart(notify = false)
        detachDocument()
    }

    private fun detachDocument() {
        ++documentGeneration
        detachRemote()
        remoteVolume.reset()
        stopBackgroundDownloads()
        main.removeCallbacks(tick)
        target = null
        targetOwner = null
        acceptedStart = null
        cancelledCommands.clear()
        cancelPending(notify = false)
        observePlayback()
    }

    private fun detachRemote() {
        remoteView?.let { remoteConnection?.detach(it) }
        remoteView = null
        remoteConnection = null
        remoteId = null
    }

    fun close(rendererGone: Boolean = false) {
        if (closed) return
        closed = true
        // The service owns an accepted autoplay request. Only its WebView reply is going away.
        pendingStart = null
        detachDocument()
        queueWorker.shutdownNow()
        connection?.let { MediaController.releaseFuture(it) }
        connection = null
        offlineWorker.execute { offlineFiles.abort() }
        offlineWorker.shutdown()
        if (!rendererGone) view?.let {
            WebViewCompat.removeWebMessageListener(it, "musicdeckAndroidSession")
            WebViewCompat.removeWebMessageListener(it, "musicdeckAndroidOffline")
            WebViewCompat.removeWebMessageListener(it, "musicdeckAndroidRemote")
            WebViewCompat.removeWebMessageListener(it, "musicdeckAndroidDownloads")
            WebViewCompat.removeWebMessageListener(it, "musicdeckAndroidRemoteVolume")
        }
        view = null
    }
}

package app.musicdeck.android

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.Uri
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.media.audiofx.LoudnessEnhancer
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.webkit.CookieManager
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.ForwardingPlayer
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DataSourceBitmapLoader
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.HttpDataSource
import androidx.media3.datasource.okhttp.OkHttpDataSource
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.session.CacheBitmapLoader
import androidx.media3.session.DefaultMediaNotificationProvider
import androidx.media3.session.MediaSession
import androidx.media3.session.MediaSessionService
import androidx.media3.session.MediaStyleNotificationHelper
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.util.UUID
import kotlin.math.roundToLong
import kotlin.math.log10
import kotlin.math.roundToInt
import kotlin.math.sin
import kotlin.math.cos
import kotlin.math.pow

@UnstableApi
class MusicDeckPlaybackService : MediaSessionService() {
    internal class StartHandoff(
        val origin: String,
        val request: JSONObject,
        val queue: PlaybackQueue,
        val complete: (StartHandoff, Result<JSONObject>) -> Unit,
    ) {
        val id = request.getInt("id")
        val owner = request.getString("owner")
        val deadline = request.getLong("deadline")
        var cancelled = false
    }

    companion object {
        private const val ACTION_START_PLAYBACK = "app.musicdeck.android.START_PLAYBACK"
        private const val EXTRA_START_TOKEN = "startToken"
        private const val MAX_CONSECUTIVE_AUTH_RETRIES = 3
        private val startToken = UUID.randomUUID().toString()
        // All access is on the main thread. The intent carries no queue or WebView state.
        private var queuedStart: StartHandoff? = null

        internal var active: MusicDeckPlaybackService? = null
            private set

        internal fun enqueueStart(context: Context, handoff: StartHandoff) {
            check(handoff.deadline > System.currentTimeMillis()) { "Android playback request expired." }
            val previous = queuedStart
            queuedStart = handoff
            if (previous == null) {
                try {
                    val intent = Intent(context, MusicDeckPlaybackService::class.java)
                        .setAction(ACTION_START_PLAYBACK).putExtra(EXTRA_START_TOKEN, startToken)
                    ContextCompat.startForegroundService(context, intent)
                } catch (error: Exception) {
                    queuedStart = null
                    throw error
                }
            } else {
                previous.complete(previous, Result.failure(IllegalStateException("Android playback request was replaced.")))
            }
        }

        internal fun cancelQueuedStart(origin: String, account: String? = null) {
            queuedStart?.takeIf { it.origin == origin && (account == null || it.owner == account) }?.cancelled = true
        }

        internal fun stopForDeviceServerSwitch(server: Uri) {
            val origin = "${server.scheme}://${server.encodedAuthority}"
            cancelQueuedStart(origin)
            active?.takeIf { it.gateway == origin }?.stopPlayback()
        }
    }

    private lateinit var player: ExoPlayer
    private lateinit var session: MediaSession
    private var startingPlayback = false
    @Volatile private var gateway: String? = null
    @Volatile private var owner: String? = null
    private var queue: PlaybackQueue? = null
    private val items get() = queue?.items.orEmpty()
    private val snapshotObservers = mutableSetOf<() -> Unit>()
    private var volume = 1f
    private var queueContext: JSONObject? = null
    private var requestedRepeat = "off"
    private var visit = 0L
    private val sessionId = UUID.randomUUID().toString()
    private var revision = 0L
    private lateinit var playbackData: DataSource.Factory
    private val attributes = AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_MUSIC).build()
    private var transitionMode = "off"
    private var crossfadeMs = 0L
    private var equalPower = false
    private var albumAware = false
    private data class Fade(val next: ExoPlayer, val key: String, val index: Int, var duration: Long = 0, var start: Long = 0)
    private var fade: Fade? = null
    private var sleepPlan: JSONObject? = null
    private var sleepEnded = false
    private var sleepLevel = 1.0
    private var sleepBoundaryKey: String? = null
    private var leadingPending = true
    private var trimmedEndKey: String? = null
    private data class Boost(val audioSession: Int, val effect: LoudnessEnhancer?)
    private val boosters = mutableMapOf<ExoPlayer, Boost>()
    private val effectTick = Runnable { updateEffects() }
    private data class Retry(
        val key: String,
        var attempts: Int = 0,
        var authFailures: Int = 0,
        var replacement: MediaItem? = null,
    )
    private var recovery: Retry? = null
    private var authExpiredError: String? = null
    private val main = Handler(Looper.getMainLooper())
    private val retry = Runnable { retryStream() }
    private var connectivity: ConnectivityManager? = null
    private val networkCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            main.post { if (active === this@MusicDeckPlaybackService) onNetworkAvailable() }
        }
    }

    override fun onCreate() {
        super.onCreate()
        setMediaNotificationProvider(object : DefaultMediaNotificationProvider(this) {
            override fun getNotificationContentText(metadata: MediaMetadata): CharSequence? =
                metadata.subtitle ?: metadata.artist
        })
        val cookies = CookieManager.getInstance()
        val client = OkHttpClient.Builder()
            .followRedirects(false)
            .followSslRedirects(false)
            .addInterceptor { chain ->
                val request = chain.request()
                val url = checkedPlaybackUrl(request.url.toString(), gateway, allowArtwork = true)
                    ?: throw IOException("Media URL is outside the configured MusicDeck gateway.")
                val authenticated = request.newBuilder()
                cookies.getCookie(url)?.let { authenticated.header("Cookie", it) }
                chain.proceed(authenticated.build())
            }
            .build()
        val data = OkHttpDataSource.Factory(client).setUserAgent("MusicDeckAndroid Media3")
        playbackData = DefaultDataSource.Factory(this, data)
        player = createPlayer(focus = true)
        watchPlayer(player)
        val launch = Intent(this, LaunchActivity::class.java).setAction(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
        val activity = PendingIntent.getActivity(this, 0, launch, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        session = MediaSession.Builder(this, transport(player))
            .setSessionActivity(activity)
            .setBitmapLoader(CacheBitmapLoader(PlaybackArtworkLoader(this,
                DataSourceBitmapLoader(DataSourceBitmapLoader.DEFAULT_EXECUTOR_SERVICE.get(), playbackData, null, 768),
                { gateway }, { owner })))
            .setCallback(object : MediaSession.Callback {
                override fun onConnect(session: MediaSession, controller: MediaSession.ControllerInfo): MediaSession.ConnectionResult {
                    if (!controller.isTrusted && controller.packageName != packageName) return MediaSession.ConnectionResult.reject()
                    val playerCommands = MediaSession.ConnectionResult.DEFAULT_PLAYER_COMMANDS.buildUpon()
                        .remove(Player.COMMAND_CHANGE_MEDIA_ITEMS)
                        .remove(Player.COMMAND_SET_MEDIA_ITEM)
                        .remove(Player.COMMAND_SET_REPEAT_MODE)
                        .remove(Player.COMMAND_SET_SHUFFLE_MODE)
                        .build()
                    return MediaSession.ConnectionResult.AcceptedResultBuilder(session)
                        .setAvailablePlayerCommands(playerCommands)
                        .build()
                }
            })
            .build()
        active = this
        connectivity = getSystemService(ConnectivityManager::class.java)?.also {
            // Tailscale can reconnect while Wi-Fi remains Android's default network.
            val request = NetworkRequest.Builder().addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                .removeCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN).build()
            it.registerNetworkCallback(request, networkCallback)
        }
    }

    private fun createPlayer(focus: Boolean) = ExoPlayer.Builder(this)
        .setMediaSourceFactory(DefaultMediaSourceFactory(playbackData))
        .setAudioAttributes(attributes, focus)
        .setHandleAudioBecomingNoisy(focus)
        .setWakeMode(C.WAKE_MODE_LOCAL)
        .build()

    private fun transport(output: ExoPlayer) = object : ForwardingPlayer(output) {
        override fun play() = playSession()
        override fun setPlayWhenReady(playWhenReady: Boolean) {
            if (playWhenReady) playSession() else output.pause()
        }
        override fun stop() = stopPlayback()
    }

    private fun watchPlayer(output: ExoPlayer) {
        output.addListener(object : Player.Listener {
            override fun onMediaItemTransition(mediaItem: MediaItem?, reason: Int) {
                if (output !== player) return
                if (fade?.duration?.let { it > 0 } == true && mediaItem?.mediaId == fade?.key) {
                    main.post { if (output === player) completeFade() }
                    return
                }
                if (mediaItem != null) ++visit
                cancelFade()
                followRecoverySelection(mediaItem?.mediaId, reason)
                trimmedEndKey = null
                leadingPending = true
                applyVolume()
                scheduleEffects()
            }

            override fun onPlayerError(error: PlaybackException) {
                if (output !== player) return
                cancelFade()
                scheduleRecovery(error)
                // A terminal error can arrive before Media3 replaces the startup card.
                if (recovery == null && authExpiredError == null && !isPlaybackOngoing()) stopForeground(STOP_FOREGROUND_REMOVE)
            }

            override fun onPlaybackSuppressionReasonChanged(playbackSuppressionReason: Int) {
                if (output !== player) return
                if (playbackSuppressionReason != Player.PLAYBACK_SUPPRESSION_REASON_NONE) {
                    cancelFade()
                }
                scheduleEffects()
                notifySnapshotChanged()
            }

            override fun onPlaybackStateChanged(playbackState: Int) {
                if (output !== player) return
                if (playbackState == Player.STATE_READY || playbackState == Player.STATE_ENDED) clearRetry()
                if (playbackState == Player.STATE_ENDED && sleepBoundaryKey != null) finishSleep()
                scheduleEffects()
            }

            override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
                if (output !== player) return
                if (!playWhenReady) {
                    main.removeCallbacks(retry)
                    if (reason == Player.PLAY_WHEN_READY_CHANGE_REASON_END_OF_MEDIA_ITEM && sleepBoundaryKey != null) finishSleep()
                    else if (reason == Player.PLAY_WHEN_READY_CHANGE_REASON_END_OF_MEDIA_ITEM && fade?.duration?.let { it > 0 } == true) {
                        main.post { if (output === player) completeFade() }
                    } else cancelFade()
                }
                scheduleEffects()
            }

            override fun onPositionDiscontinuity(oldPosition: Player.PositionInfo, newPosition: Player.PositionInfo, reason: Int) {
                if (output === player && reason == Player.DISCONTINUITY_REASON_SEEK) cancelFade()
            }

            override fun onEvents(player: Player, events: Player.Events) {
                if (output === this@MusicDeckPlaybackService.player) notifySnapshotChanged()
            }
        })
    }

    override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaSession? =
        session.takeIf { controllerInfo.isTrusted || controllerInfo.packageName == packageName }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val result = super.onStartCommand(intent, flags, startId)
        if (intent == null || intent.action != ACTION_START_PLAYBACK ||
            intent.getStringExtra(EXTRA_START_TOKEN) != startToken) return result
        val handoff = queuedStart
        queuedStart = null
        val needsForeground = !isPlaybackOngoing()
        startingPlayback = true
        val playback = try {
            runCatching {
                // A foreground start must be acknowledged even if the request was cancelled
                // while Android was creating the service.
                if (needsForeground) showStartingNotification()
                check(handoff != null && !handoff.cancelled && handoff.deadline > System.currentTimeMillis()) {
                    "Android playback request expired or was cancelled."
                }
                execute(handoff.origin, handoff.request, handoff.queue)
            }
        } finally {
            startingPlayback = false
        }
        if (playback.isFailure && needsForeground && !expectsPlayback()) {
            stopForeground(STOP_FOREGROUND_REMOVE)
            stopSelfResult(startId)
        } else if (session in sessions) {
            triggerNotificationUpdate()
        } else if (playback.isSuccess) {
            // Media3's notification controller connects asynchronously. Give it a populated
            // timeline and let its first update replace the startup notification.
            addSession(session)
        }
        handoff?.let { it.complete(it, playback) }
        return START_NOT_STICKY
    }

    private fun showStartingNotification() {
        val channel = DefaultMediaNotificationProvider.DEFAULT_CHANNEL_ID
        val name = getString(DefaultMediaNotificationProvider.DEFAULT_CHANNEL_NAME_RESOURCE_ID)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            getSystemService(NotificationManager::class.java)?.createNotificationChannel(
                NotificationChannel(channel, name, NotificationManager.IMPORTANCE_LOW),
            )
        }
        val notification = NotificationCompat.Builder(this, channel)
            .setSmallIcon(android.R.drawable.ic_media_play)
            .setContentTitle(getString(R.string.app_name))
            .setStyle(MediaStyleNotificationHelper.MediaStyle(session))
            .setOnlyAlertOnce(true)
            .setOngoing(true)
            .build()
        ServiceCompat.startForeground(this, DefaultMediaNotificationProvider.DEFAULT_NOTIFICATION_ID,
            notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK)
    }

    private fun expectsPlayback() = player.playWhenReady && player.currentMediaItem != null &&
        (player.playbackState == Player.STATE_BUFFERING || player.playbackState == Player.STATE_READY || recovery != null)

    override fun onUpdateNotification(session: MediaSession, startInForegroundRequired: Boolean) {
        if (!startingPlayback) {
            super.onUpdateNotification(session, startInForegroundRequired || expectsPlayback())
        }
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        if (queuedStart == null && !startingPlayback && !expectsPlayback()) super.onTaskRemoved(rootIntent)
    }

    private fun requestForegroundPlayback() {
        if (startingPlayback || !expectsPlayback()) return
        // Keep the service started while Media3 posts its foreground
        // notification, even if the WebView releases its controller.
        if (!isPlaybackOngoing()) runCatching { startService(Intent(this, MusicDeckPlaybackService::class.java)) }
        triggerNotificationUpdate()
    }

    private fun baseGain(output: ExoPlayer): Double {
        val item = items.getOrNull(output.currentMediaItemIndex)
        val source = output.currentMediaItem?.localConfiguration?.uri
        val fallback = item?.optJSONObject("fallback")
        return if (fallback != null && (source?.scheme == "file" || source?.encodedPath == Uri.parse(fallback.optString("src")).encodedPath)) {
            fallback.optDouble("gain", 1.0)
        } else item?.optDouble("gain", 1.0) ?: 1.0
    }

    private fun applyLevel(output: ExoPlayer, envelope: Double) {
        val gain = baseGain(output).coerceIn(0.0, 4.0)
        output.volume = if (AndroidRemoteConnection.outputFenced(gateway, owner)) 0f
            else (volume * gain.coerceAtMost(1.0) * sleepLevel * envelope).coerceIn(0.0, 1.0).toFloat()
        val id = output.audioSessionId
        val existing = boosters[output]
        if (existing?.audioSession != id) {
            existing?.effect?.release()
            boosters.remove(output)
        }
        if (gain <= 1.0) { runCatching { boosters[output]?.effect?.setEnabled(false) }; return }
        if (id == C.AUDIO_SESSION_ID_UNSET) return
        val boost = boosters.getOrPut(output) { Boost(id, runCatching { LoudnessEnhancer(id) }.getOrNull()) }
        runCatching {
            boost.effect?.setTargetGain((2_000 * log10(gain)).roundToInt())
            boost.effect?.setEnabled(true)
        }
    }

    private fun applyVolume() {
        val activeFade = fade
        val duration = activeFade?.duration ?: 0
        if (activeFade == null || duration <= 0) { applyLevel(player, 1.0); return }
        val progress = (activeFade.next.currentPosition - activeFade.start) / duration.toDouble()
        val mix = progress.coerceIn(0.0, 1.0)
        applyLevel(player, if (equalPower) cos(mix * Math.PI / 2) else 1 - mix)
        applyLevel(activeFade.next, if (equalPower) sin(mix * Math.PI / 2) else mix)
    }

    private fun setRepeat(value: String, requested: String) {
        requestedRepeat = requested.takeIf { it in setOf("one", "all", "off") } ?: "off"
        val mode = when (value) {
            "one" -> Player.REPEAT_MODE_ONE
            "all" -> Player.REPEAT_MODE_ALL
            else -> Player.REPEAT_MODE_OFF
        }
        if (mode != player.repeatMode) { cancelFade(); player.repeatMode = mode }
    }

    private fun applySettings(settings: JSONObject?) {
        if (settings == null) return
        val mode = settings.optString("mode").takeIf { it in setOf("off", "gapless", "crossfade") } ?: "off"
        val seconds = settings.optDouble("seconds", 0.0).coerceIn(0.0, 12.0)
        val power = settings.optString("curve") == "equal-power"
        val preserveAlbum = settings.optBoolean("albumAware")
        if (mode != transitionMode || (seconds * 1000).roundToLong() != crossfadeMs || power != equalPower || albumAware != preserveAlbum) {
            cancelFade()
        }
        transitionMode = mode
        crossfadeMs = (seconds * 1000).roundToLong()
        equalPower = power
        albumAware = preserveAlbum
        scheduleEffects()
    }

    private fun trimBounds(output: ExoPlayer): Pair<Long, Long?> {
        val item = items.getOrNull(output.currentMediaItemIndex) ?: return 0L to null
        val duration = output.duration.takeIf { it > 0 } ?: millis(item.optDouble("duration")).takeIf { it > 0 }
        val end = listOfNotNull(duration, millis(item.optDouble("end")).takeIf { it > 0 }).minOrNull()
        if (albumAware && item.optString("albumPlaybackId").isNotEmpty()) return 0L to end
        val silence = item.optJSONObject("silence")
        val analyzed = millis(silence?.optDouble("analyzedDuration") ?: 0.0)
        val measured = duration != null && silence != null &&
            (analyzed == 0L || kotlin.math.abs(duration - analyzed) <= maxOf(2_000L, duration / 20))
        val leading = maxOf(millis(item.optDouble("start")), if (measured) millis(silence!!.optDouble("leading")) else 0)
        val trailing = if (measured) millis(silence!!.optDouble("trailing")) else 0
        val audibleEnd = end?.let { minOf(it, (duration ?: it) - trailing).coerceAtLeast(0) }
        return if (audibleEnd != null && audibleEnd <= leading) 0L to end else leading to audibleEnd
    }

    private fun millis(seconds: Double) = if (seconds.isFinite() && seconds > 0) (seconds * 1000).roundToLong() else 0L

    private fun setSleep(plan: JSONObject?, queue: List<JSONObject>, index: Int) {
        validateSleepPlan(plan, queue, index)
        sleepPlan = plan
        sleepEnded = false
        sleepLevel = 1.0
        if (plan != null && plan.optString("mode") != "duration") cancelFade()
        refreshPauseBoundary()
        applyVolume()
        scheduleEffects()
    }

    private fun sleepKeys(plan: JSONObject?): List<String> = plan?.optJSONArray("keys")?.let { keys ->
        List(keys.length()) { keys.getString(it) }
    } ?: emptyList()

    private fun sleepMatches(plan: JSONObject, queue: List<JSONObject>, index: Int): Boolean {
        if (plan.optString("mode") == "duration") return plan.optLong("deadline") in 1..(System.currentTimeMillis() + 60 * 60_000L + 10_000)
        val keys = sleepKeys(plan)
        if (keys.isEmpty() || keys.distinct().size != keys.size || index !in queue.indices) return false
        val start = keys.indexOf(queue[index].optString("key"))
        if (start < 0) return false
        val count = minOf(keys.size - start, queue.size - index)
        return (0 until count).all { queue[index + it].optString("key") == keys[start + it] }
    }

    private fun validateSleepPlan(plan: JSONObject?, queue: List<JSONObject>, index: Int) {
        if (plan == null) return
        require(plan.optString("mode") in setOf("duration", "track", "album") && sleepMatches(plan, queue, index))
    }

    private fun validateSleep(queue: List<JSONObject>, index: Int) {
        if (sleepPlan?.let { !sleepMatches(it, queue, index) } == true) clearSleep()
    }

    private fun clearSleep() {
        sleepPlan = null
        sleepBoundaryKey = null
        sleepLevel = 1.0
        sleepEnded = false
        refreshPauseBoundary()
    }

    private fun finishSleep() {
        clearSleep()
        sleepEnded = true
        player.pause()
        cancelFade()
        applyVolume()
        notifySnapshotChanged()
    }

    private fun refreshPauseBoundary() {
        val key = player.currentMediaItem?.mediaId
        sleepBoundaryKey = key?.takeIf { it == sleepKeys(sleepPlan).lastOrNull() }
        player.pauseAtEndOfMediaItems = sleepBoundaryKey != null || fade?.duration?.let { it > 0 } == true
    }

    private fun scheduleEffects() {
        main.removeCallbacks(effectTick)
        if (owner != null && (player.playWhenReady || sleepPlan?.optString("mode") == "duration")) {
            main.postDelayed(effectTick, if (fade != null || sleepLevel < 1) 50 else 180)
        }
    }

    private fun updateEffects() {
        val key = player.currentMediaItem?.mediaId ?: return
        validateSleep(items, player.currentMediaItemIndex)
        refreshPauseBoundary()
        val (leading, end) = trimBounds(player)
        if (leadingPending && player.playbackState == Player.STATE_READY) {
            leadingPending = false
            if (player.isCurrentMediaItemSeekable && player.currentPosition < leading) player.seekTo(leading)
        }
        val remaining = end?.minus(player.currentPosition)
        val sleepRemaining = when {
            sleepPlan?.optString("mode") == "duration" -> sleepPlan!!.optLong("deadline") - System.currentTimeMillis()
            sleepBoundaryKey != null && player.isPlaying -> remaining
            else -> null
        }
        sleepLevel = sleepRemaining?.let { (it / 5_000.0).coerceIn(0.0, 1.0) } ?: 1.0
        if (sleepRemaining != null && sleepRemaining <= 0) { finishSleep(); return }
        if (player.isPlaying && remaining != null && remaining <= 0) {
            if (fade?.duration?.let { it > 0 } == true) completeFade()
            else if (player.repeatMode == Player.REPEAT_MODE_ONE) {
                ++visit
                leadingPending = true
                player.seekToDefaultPosition()
            }
            else if (player.hasNextMediaItem()) player.seekToNextMediaItem()
            else {
                trimmedEndKey = key
                player.pause()
            }
        } else if (player.isPlaying && remaining != null) {
            planFade(remaining)
        }
        applyVolume()
        scheduleEffects()
    }

    private fun planFade(remaining: Long) {
        if (transitionMode != "crossfade" || crossfadeMs <= 0 || sleepBoundaryKey != null ||
            player.repeatMode == Player.REPEAT_MODE_ONE || remaining > crossfadeMs + 2500 ||
            player.playbackSuppressionReason != Player.PLAYBACK_SUPPRESSION_REASON_NONE) return
        val nextIndex = player.nextMediaItemIndex
        val incoming = items.getOrNull(nextIndex) ?: return
        val current = items.getOrNull(player.currentMediaItemIndex) ?: return
        if (albumAware && current.optString("albumPlaybackId").isNotEmpty() &&
            current.optString("albumPlaybackId") == incoming.optString("albumPlaybackId") &&
            current.optInt("albumTrackIndex", -2) + 1 == incoming.optInt("albumTrackIndex", -1)) return
        val started = fade ?: prepareFade(incoming, nextIndex) ?: return
        if (started.next.playerError != null) { cancelFade(); return }
        if (started.duration == 0L && started.next.playbackState == Player.STATE_READY && remaining in 200..crossfadeMs) {
            val (leading, end) = trimBounds(started.next)
            if (started.next.isCurrentMediaItemSeekable && leading > 0) started.next.seekTo(leading)
            started.start = started.next.currentPosition
            started.duration = minOf(remaining, end?.minus(started.start)?.coerceAtLeast(200) ?: remaining)
            applyLevel(started.next, 0.0)
            started.next.play()
            refreshPauseBoundary()
        } else if (started.duration > 0 && started.next.currentPosition - started.start >= started.duration) {
            completeFade()
        }
    }

    private fun prepareFade(item: JSONObject, index: Int): Fade? {
        val media = queue?.media ?: return null
        val target = media.getOrNull(index) ?: return null
        val next = createPlayer(focus = false)
        next.volume = 0f
        next.repeatMode = player.repeatMode
        // Preload only the single crossfade target instead of duplicating the entire queue timeline.
        next.setMediaItem(target)
        next.prepare()
        return Fade(next, item.getString("key"), index).also { fade = it }
    }

    private fun completeFade() {
        val transition = fade ?: return
        fade = null
        val previous = player
        previous.pause()
        player = transition.next
        val media = queue?.media
        if (media != null && transition.index in media.indices && player.mediaItemCount == 1) {
            if (transition.index > 0) {
                player.addMediaItems(0, media.subList(0, transition.index))
            }
            if (transition.index + 1 < media.size) {
                player.addMediaItems(media.subList(transition.index + 1, media.size))
            }
        }
        ++visit
        watchPlayer(player)
        previous.setAudioAttributes(attributes, false)
        player.setAudioAttributes(attributes, true)
        player.setHandleAudioBecomingNoisy(true)
        session.setPlayer(transport(player))
        releasePlayer(previous)
        leadingPending = false
        trimmedEndKey = null
        refreshPauseBoundary()
        applyVolume()
        scheduleEffects()
        notifySnapshotChanged()
    }

    private fun cancelFade() {
        val transition = fade ?: return
        fade = null
        releasePlayer(transition.next)
        refreshPauseBoundary()
        applyVolume()
    }

    private fun releasePlayer(output: ExoPlayer) {
        boosters.remove(output)?.effect?.release()
        output.release()
    }

    internal fun execute(origin: String, request: JSONObject, prepared: PlaybackQueue?): JSONObject {
        val action = request.getString("action")
        val account = request.getString("owner")
        require(account.isNotBlank() && account.length <= 512)
        if (action == "snapshot" || action == "state") return snapshot(origin, account, includeQueue = action == "snapshot")
        check(owner == null || (gateway == origin && owner == account)) { "Android playback belongs to another account." }
        if (action == "load") {
            val next = requireNotNull(prepared)
            val index = next.indexOf(request.getString("key"))
            require(index >= 0) { "The selected track is missing from the playback queue." }
            if (request.has("sleep")) validateSleepPlan(request.optJSONObject("sleep"), next.items, index)
            clearRetry()
            cancelFade()
            gateway = origin
            owner = account
            queue = next
            queueContext = request.optJSONObject("context")
            applySettings(request.optJSONObject("settings"))
            if (request.has("sleep")) setSleep(request.optJSONObject("sleep"), next.items, index)
            else validateSleep(next.items, index)
            volume = request.optDouble("volume", 1.0).coerceIn(0.0, 1.0).toFloat()
            setRepeat(request.optString("repeat"), request.optString("requestedRepeat"))
            val autoplay = request.optBoolean("autoplay", true)
            player.playWhenReady = autoplay && AndroidRemoteConnection.allowsPlayback(origin, account)
            player.setMediaItems(next.media, index, secondsToMs(request))
            applyVolume()
            player.prepare()
            requestForegroundPlayback()
            scheduleEffects()
        } else if (gateway == origin) {
            when (action) {
                "queue" -> {
                    val applied = updateQueue(requireNotNull(prepared), request)
                    return snapshot(origin, account).put("queueApplied", applied)
                }
                "play" -> playSession()
                "pause" -> { player.pause(); cancelFade() }
                "seek" -> {
                    if (request.optBoolean("requireSeekable")) {
                        check(player.isCurrentMediaItemSeekable) { "The active stream is not seekable." }
                    }
                    if (player.isCurrentMediaItemSeekable) player.seekTo(secondsToMs(request))
                }
                "volume" -> { volume = request.getDouble("volume").coerceIn(0.0, 1.0).toFloat(); applyVolume() }
                "stop" -> stopPlayback()
                "settings" -> applySettings(request.getJSONObject("settings"))
                "sleep" -> setSleep(request.optJSONObject("plan"), items, player.currentMediaItemIndex)
            }
        }
        return snapshot(origin, account)
    }

    private fun secondsToMs(request: JSONObject) = (request.optDouble("position", 0.0).coerceAtLeast(0.0) * 1000).roundToLong()

    private fun playSession() {
        if (!AndroidRemoteConnection.allowsPlayback(gateway ?: return, owner ?: return)) return
        authExpiredError = null
        sleepEnded = false
        if (trimmedEndKey != null) { leadingPending = true; player.seekToDefaultPosition() }
        trimmedEndKey = null
        if (player.playbackState == Player.STATE_ENDED) player.seekToDefaultPosition()
        player.play()
        if (player.playbackState == Player.STATE_IDLE && player.mediaItemCount > 0) {
            if (recovery != null) retryStream() else player.prepare()
        }
        requestForegroundPlayback()
    }

    private fun clearRetry() {
        main.removeCallbacks(retry)
        recovery = null
        authExpiredError = null
    }

    private fun followRecoverySelection(key: String?, reason: Int) {
        val previous = recovery ?: return
        if (previous.key == key) return
        clearRetry()
        if (key == null || reason != Player.MEDIA_ITEM_TRANSITION_REASON_SEEK ||
            player.playbackState != Player.STATE_IDLE) return

        // A seek can select a new item while ExoPlayer is idle without preparing it.
        // Retry the new source with its own attempt count and keep it eligible for reconnect.
        recovery = Retry(key)
        if (player.playWhenReady) scheduleRetry(0)
    }

    private fun scheduleRecovery(error: PlaybackException) {
        val current = player.currentMediaItem ?: return
        val source = current.localConfiguration?.uri ?: return
        val origin = gateway ?: return
        val account = owner ?: return
        val item = items.getOrNull(player.currentMediaItemIndex) ?: return
        val response = generateSequence<Throwable>(error) { it.cause }
            .filterIsInstance<HttpDataSource.InvalidResponseCodeException>().firstOrNull()
        val authStatus = response?.responseCode?.takeIf { it == 401 || it == 403 }
        val transient = if (response != null) response.responseCode in setOf(408, 425, 429) ||
            response.responseCode in 500..599 else error.errorCode in setOf(
            PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED,
            PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT,
            PlaybackException.ERROR_CODE_IO_UNSPECIFIED,
        )
        val state = recovery?.takeIf { it.key == current.mediaId } ?: Retry(current.mediaId)
        if (authStatus != null) {
            state.authFailures += 1
            if (state.authFailures > MAX_CONSECUTIVE_AUTH_RETRIES) {
                clearRetry()
                authExpiredError = "Your session expired (HTTP $authStatus). Sign in again to continue playback."
                player.pause()
                stopForeground(STOP_FOREGROUND_DETACH)
                notifySnapshotChanged()
                return
            }
            // A proxy can recover without a network change. Retry the same protected
            // source up to the bounded auth cap, also waking on connectivity.
            state.replacement = null
            recovery = state
            if (player.playWhenReady) scheduleRetry(2_000L shl state.attempts.coerceAtMost(4))
            return
        }
        state.authFailures = 0
        // A missing file or prepared stream can fall back to its validated original.
        val remote = checkedPlaybackUrl(item.optString("src"), origin, false)
        val fallback = item.optJSONObject("fallback")?.optString("src")?.let { checkedPlaybackUrl(it, origin, false) }
        val replacement = when {
            source.scheme == "file" -> fallback ?: remote
            (!transient || state.attempts >= 1) && fallback != null && Uri.parse(fallback).encodedPath != source.encodedPath -> fallback
            transient && state.attempts == 1 -> freshStreamUrl(source)
            else -> null
        }
        if (replacement == null && (source.scheme == "file" || !transient)) {
            clearRetry()
            return
        }
        state.replacement = replacement?.let { playbackMediaItem(this, item, origin, account, Uri.parse(it)) }
        recovery = state
        if (player.playWhenReady) scheduleRetry(if (replacement != null && !transient) 0 else (1_000L shl state.attempts.coerceAtMost(5)))
    }

    private fun freshStreamUrl(source: Uri): String? {
        val url = source.toString().toHttpUrlOrNull() ?: return null
        if (!url.encodedPath.startsWith("/api/tracks/")) return null
        val previous = url.queryParameter("inspectionId") ?: return null
        return url.newBuilder().setQueryParameter("inspectionId", UUID.randomUUID().toString())
            .setQueryParameter("retryFrom", previous).build().toString()
    }

    private fun scheduleRetry(delay: Long) {
        main.removeCallbacks(retry)
        main.postDelayed(retry, delay)
    }

    private fun retryForCurrentItem(): Retry? = recovery?.takeIf {
        player.playWhenReady && player.playbackState == Player.STATE_IDLE && player.currentMediaItem?.mediaId == it.key
    }

    internal fun onNetworkAvailable() {
        if (retryForCurrentItem() != null) scheduleRetry(250)
    }

    private fun retryStream() {
        val state = retryForCurrentItem() ?: return
        main.removeCallbacks(retry)
        state.attempts = (state.attempts + 1).coerceAtMost(5)
        state.replacement?.let {
            val index = player.currentMediaItemIndex
            val position = player.currentPosition
            state.replacement = null
            player.replaceMediaItem(index, it)
            player.seekTo(index, position)
            applyVolume()
        }
        player.prepare()
    }

    private fun updateQueue(next: PlaybackQueue, request: JSONObject): Boolean {
        val key = player.currentMediaItem?.mediaId ?: return false
        val previous = queue ?: return false
        val index = next.indexOf(key)
        if (index < 0) return false
        setRepeat(request.optString("repeat"), request.optString("requestedRepeat"))
        queueContext = request.optJSONObject("context")
        if (next.signatures == previous.signatures) {
            queue = next
            return true
        }
        // Keep the active MediaItem in the timeline so queue edits do not reload audio.
        val previousIndex = player.currentMediaItemIndex
        cancelFade()
        replaceQueueSegment(previous, next, previousIndex + 1, previous.items.size, index + 1, next.items.size)
        replaceQueueSegment(previous, next, 0, previousIndex, 0, index)
        queue = next
        validateSleep(next.items, index)
        applyVolume()
        scheduleEffects()
        return true
    }

    private fun replaceQueueSegment(
        previous: PlaybackQueue, next: PlaybackQueue, from: Int, to: Int, nextFrom: Int, nextTo: Int,
    ) {
        var start = from
        var nextStart = nextFrom
        var end = to
        var nextEnd = nextTo
        while (start < end && nextStart < nextEnd && previous.signatures[start] == next.signatures[nextStart]) {
            start++
            nextStart++
        }
        while (start < end && nextStart < nextEnd && previous.signatures[end - 1] == next.signatures[nextEnd - 1]) {
            end--
            nextEnd--
        }
        if (start != end || nextStart != nextEnd) player.replaceMediaItems(start, end, next.media.subList(nextStart, nextEnd))
    }

    internal fun watchSnapshots(listener: () -> Unit): () -> Unit {
        snapshotObservers.add(listener)
        return { snapshotObservers.remove(listener) }
    }

    internal fun hasPlayback(origin: String, account: String): Boolean =
        gateway == origin && owner == account && player.currentMediaItem != null

    internal fun hasAdvancingPosition(origin: String, account: String): Boolean =
        hasPlayback(origin, account) && player.isPlaying

    private fun notifySnapshotChanged() {
        snapshotObservers.toList().forEach { it() }
        AndroidRemoteConnection.playerChanged(this)
    }

    internal fun pauseRemoteOutput() {
        player.pause()
        cancelFade()
        applyVolume()
    }

    internal fun applyRemoteFence() { applyVolume() }

    private val remoteVolumeExponent = .5 / log10(2.0)
    private fun remoteVolume() = volume.toDouble().pow(1 / remoteVolumeExponent)

    internal fun remoteState(): JSONObject {
        val item = items.getOrNull(player.currentMediaItemIndex)?.optJSONObject("metadata")
        val track = item?.optJSONObject("track")
        val id = track?.optString("id")?.takeIf { it.isNotBlank() }
        val summary = if (id != null && item != null && track != null) {
            JSONObject().put("id", id).put("title", item.optString("title").take(500))
                .put("artist", item.optString("artist").take(500)).put("album", item.optString("album").take(500))
                .put("cover_art", track.opt("coverArt") as? String)
        } else JSONObject.NULL
        return JSONObject().put("current_track", summary)
            .put("position_ms", player.currentPosition.coerceIn(0, 604_800_000))
            .put("duration_ms", player.duration.coerceIn(0, 604_800_000))
            .put("playing", player.isPlaying || fade?.duration?.let { it > 0 } == true)
            .put("volume", remoteVolume())
    }

    private data class RemoteQueueView(
        val entries: JSONArray, val index: Int, val repeat: String, val context: JSONObject?,
        val albumAware: Boolean, val payload: JSONObject,
    )
    private var remoteQueueView: RemoteQueueView? = null

    internal fun remoteQueue(): JSONObject? {
        val index = player.currentMediaItemIndex
        val entries = queue?.remoteEntries ?: return null
        if (index !in items.indices) return null
        val context = queueContext
        remoteQueueView?.takeIf { it.entries === entries && it.index == index && it.repeat == requestedRepeat &&
            it.context === context && it.albumAware == albumAware }?.let { return it.payload }
        val payload = JSONObject().put("entries", entries).put("index", index)
            .put("repeatOne", requestedRepeat == "one").put("repeatAll", requestedRepeat == "all")
            .put("shuffle", context?.optBoolean("shuffle") == true).put("shuffleMode", context?.optString("shuffleMode", "standard") ?: "standard")
            .put("shuffleSeed", context?.opt("shuffleSeed") ?: JSONObject.NULL)
            .put("loopPlaylistId", context?.opt("loopPlaylistId"))
            .put("albumAware", albumAware).put("context", context?.opt("context") ?: JSONObject.NULL)
        remoteQueueView = RemoteQueueView(entries, index, requestedRepeat, context, albumAware, payload)
        return payload
    }

    internal fun remoteCapture(): JSONObject {
        check(items.isNotEmpty() && items.all { item ->
            val path = item.optString("src").toHttpUrlOrNull()?.encodedPath
            item.optString("offlineTrackId").isNotEmpty() &&
                (path?.startsWith("/api/tracks/") == true || path?.startsWith("/api/playback/normalized/") == true)
        }) { "Device-only audio and previews cannot be transferred." }
        val state = remoteState()
        return JSONObject().put("trackId", state.getJSONObject("current_track").getString("id"))
            .put("exactPositionMs", state.getLong("position_ms")).put("playing", state.getBoolean("playing"))
            .put("volume", state.getDouble("volume")).put("queueState", checkNotNull(remoteQueue()))
    }

    internal fun remoteCommand(command: JSONObject) {
        when (command.getString("type")) {
            "PLAY" -> {
                check(AndroidRemoteConnection.allowsPlayback(checkNotNull(gateway), checkNotNull(owner))) {
                    "Select this Android device before starting playback."
                }
                playSession()
            }
            "PAUSE" -> pauseRemoteOutput()
            "SEEK" -> {
                check(player.isCurrentMediaItemSeekable) { "The active stream is not seekable." }
                player.seekTo(command.getLong("position_ms").coerceIn(0, player.duration.coerceAtLeast(0)))
            }
            "SKIP" -> if (command.getString("direction") == "next") player.seekToNextMediaItem()
                else if (player.currentPosition > 3_000 || !player.hasPreviousMediaItem()) player.seekToDefaultPosition()
                else player.seekToPreviousMediaItem()
            "SET_VOLUME" -> { volume = command.getDouble("volume").coerceIn(0.0, 1.0).pow(remoteVolumeExponent).toFloat(); applyVolume() }
            "PLAY_QUEUE_ENTRY" -> {
                check(AndroidRemoteConnection.allowsPlayback(checkNotNull(gateway), checkNotNull(owner)))
                val index = queue?.indexOf(command.getString("entry_id")) ?: -1
                check(index >= 0) { "That track is no longer in the native queue." }
                player.seekToDefaultPosition(index)
                playSession()
            }
            else -> error("Open MusicDeck on Android to perform this command.")
        }
        notifySnapshotChanged()
    }

    internal fun remoteCommandSettled(command: JSONObject): Boolean = when (command.optString("type")) {
        "PLAY", "PLAY_QUEUE_ENTRY" -> player.isPlaying
        "PAUSE" -> !player.playWhenReady && !player.isPlaying
        "SEEK" -> player.playbackState == Player.STATE_READY || player.playbackState == Player.STATE_ENDED
        else -> true
    }

    internal fun snapshot(origin: String, account: String, includeQueue: Boolean = false): JSONObject {
        val key = player.currentMediaItem?.mediaId
        val result = JSONObject().put("owner", account).put("session", sessionId).put("revision", ++revision)
        if (gateway != origin || owner != account || key == null) {
            return result.put("key", JSONObject.NULL).put("state", "idle")
                .put("position", 0).put("duration", 0).put("seekable", false).put("prepared", false)
        }
        val failure = player.playerError
        val authError = authExpiredError
        val recovering = recovery?.key == key && (failure != null || player.playbackState == Player.STATE_IDLE)
        val ended = !sleepEnded && (player.playbackState == Player.STATE_ENDED || trimmedEndKey == key)
        val state = when {
            recovering -> if (player.playWhenReady) "stalled" else "paused"
            authError != null || failure != null -> "error"
            fade?.duration?.let { it > 0 } == true -> "transitioning"
            player.isPlaying -> "playing"
            player.playWhenReady && !ended && player.playbackSuppressionReason == Player.PLAYBACK_SUPPRESSION_REASON_NONE -> "buffering"
            else -> "paused"
        }
        val hint = items.getOrNull(player.currentMediaItemIndex)?.optDouble("duration", 0.0) ?: 0.0
        return result.put("key", key).put("state", state).put("ended", ended)
            .put("volume", remoteVolume())
            .put("seekable", player.isCurrentMediaItemSeekable)
            .put("prepared", player.playbackState == Player.STATE_READY && !player.currentTimeline.isEmpty() && player.duration > 0)
            .put("visit", visit)
            .put("trimStart", trimBounds(player).first / 1000.0)
            .put("index", player.currentMediaItemIndex)
            .put("current", items.getOrNull(player.currentMediaItemIndex))
            .put("sleep", JSONObject().put("plan", sleepPlan ?: JSONObject.NULL)
                .put("fading", sleepLevel < 1).put("ended", sleepEnded))
            .put("position", player.currentPosition.coerceAtLeast(0) / 1000.0)
            .put("duration", if (player.duration > 0) player.duration / 1000.0 else hint.coerceAtLeast(0.0))
            .apply {
                if (authError != null) {
                    put("error", authError)
                    put("authExpired", true)
                } else if (failure != null && !recovering) {
                    put("error", "Android could not play this audio (${failure.errorCodeName}).")
                }
                if (includeQueue) {
                    put("items", queue?.payload)
                    put("queueOrder", queue?.order)
                    put("offlineKeys", queue?.offlineKeys)
                    put("unpreparedEntries", queue?.unpreparedEntries)
                    put("context", queueContext)
                    put("repeat", requestedRepeat)
                }
            }
    }

    internal fun stopAtGateway(origin: String, account: String) {
        if (origin == gateway && owner == account) stopPlayback()
    }

    internal fun cancelStart(origin: String, account: String, key: String, sequence: Long) {
        if (origin == gateway && owner == account && player.currentMediaItem?.mediaId == key && visit == sequence) {
            player.pause()
        }
    }

    internal fun activeGateway(): Uri? {
        if (!player.playWhenReady || (recovery == null &&
            player.playbackState != Player.STATE_READY && player.playbackState != Player.STATE_BUFFERING)) return null
        return gateway?.let { Uri.parse("$it/") }
    }

    private fun stopPlayback() {
        gateway?.let { cancelQueuedStart(it, owner) }
        clearRetry()
        cancelFade()
        clearSleep()
        main.removeCallbacks(effectTick)
        player.stop()
        player.clearMediaItems()
        queue = null
        queueContext = null
        requestedRepeat = "off"
        owner = null
        gateway = null
        notifySnapshotChanged()
        stopSelf()
    }

    override fun onDestroy() {
        if (active === this) active = null
        AndroidRemoteConnection.playerDestroyed()
        notifySnapshotChanged()
        snapshotObservers.clear()
        clearRetry()
        cancelFade()
        clearSleep()
        main.removeCallbacksAndMessages(null)
        connectivity?.unregisterNetworkCallback(networkCallback)
        connectivity = null
        session.release()
        releasePlayer(player)
        super.onDestroy()
    }
}

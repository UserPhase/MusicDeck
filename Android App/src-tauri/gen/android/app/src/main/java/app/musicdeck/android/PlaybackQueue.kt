package app.musicdeck.android

import android.content.Context
import android.net.Uri
import android.util.Base64
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.util.UnstableApi
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import org.json.JSONArray
import org.json.JSONObject
import java.security.MessageDigest
import kotlin.math.roundToLong

private val streamPath = Regex("/api/(tracks/[^/]+/stream|playback/(normalized/[a-f0-9]{64}|preview))")
private val artworkPath = Regex("/api/(artwork/(external/)?[^/]+|(albums|tracks)/[^/]+/artwork|metadata/album-artwork)")

internal fun checkedPlaybackUrl(value: String, origin: String?, allowArtwork: Boolean): String? {
    val url = gatewayPlaybackUrl(value, origin) ?: return null
    if (!streamPath.matches(url.encodedPath) && !(allowArtwork && artworkPath.matches(url.encodedPath))) return null
    return url.toString()
}

internal fun checkedArtworkUrl(value: String, origin: String?): String? =
    gatewayPlaybackUrl(value.takeIf { it.length <= 2048 }.orEmpty(), origin)
        ?.takeIf { artworkPath.matches(it.encodedPath) }?.toString()

private fun gatewayPlaybackUrl(value: String, origin: String?): HttpUrl? {
    val url = value.toHttpUrlOrNull() ?: return null
    val base = origin?.toHttpUrlOrNull() ?: return null
    if (url.scheme != base.scheme || url.host != base.host || url.port != base.port ||
        url.username.isNotEmpty() || url.password.isNotEmpty() || url.fragment != null) return null
    return url
}

@UnstableApi
internal fun playbackMediaItem(
    context: Context, item: JSONObject, origin: String, owner: String, source: Uri? = null,
): MediaItem {
    val values = item.getJSONObject("metadata")
    val title = values.optString("title").trim().ifEmpty { "Unknown track" }
    val artist = values.optString("artist").trim().takeIf { it.isNotEmpty() }
    val album = values.optString("album").trim().takeIf { it.isNotEmpty() }
    val subtitle = listOfNotNull(artist, album).distinct().joinToString(" · ").takeIf { it.isNotEmpty() }
    val metadata = MediaMetadata.Builder()
        .setTitle(title)
        .setDisplayTitle(title)
        .setArtist(artist)
        .setAlbumTitle(album)
        .setSubtitle(subtitle)
        .setDurationMs(item.optDouble("duration").takeIf { it.isFinite() && it > 0 }?.let { (it * 1000).roundToLong() })
    val reference = item.optJSONObject("local")
    val localFile = reference?.let { OfflinePlaybackFiles.resolve(context, origin, owner, it) }
    playbackArtworkUri(values, reference.takeIf { localFile != null }, item.optString("offlineTrackId"), origin, owner,
        item.optBoolean("artworkReady"))
        ?.let(metadata::setArtworkUri)
    val local = localFile.takeIf { source == null }
    val uri = source ?: local?.let(Uri::fromFile) ?: Uri.parse(
        requireNotNull(checkedPlaybackUrl(item.optString("src"), origin, false)) { "MusicDeck audio is unavailable." },
    )
    val builder = MediaItem.Builder().setMediaId(item.getString("key")).setUri(uri).setMediaMetadata(metadata.build())
    item.optDouble("end").takeIf { it.isFinite() && it > 0 }?.let {
        builder.setClippingConfiguration(MediaItem.ClippingConfiguration.Builder().setEndPositionMs((it * 1000).roundToLong()).build())
    }
    return builder.build()
}

/** Fully parsed and validated off the player thread. The payload is read-only after preparation. */
@UnstableApi
internal class PlaybackQueue(context: Context, request: JSONObject, origin: String, account: String) {
    val payload: JSONArray = request.getJSONArray("items")
    val order: JSONArray? = request.optJSONArray("queueOrder")
    val offlineKeys: JSONArray? = request.optJSONArray("offlineKeys")
    val unpreparedEntries: JSONArray? = request.optJSONArray("unpreparedEntries")
    private val indices = HashMap<String, Int>()
    val items = List(payload.length()) { index ->
        payload.getJSONObject(index).also { item ->
            val key = item.getString("key")
            require(key.isNotBlank() && indices.put(key, index) == null) { "Invalid playback queue entry." }
            item.getJSONObject("metadata").getJSONObject("track")
            item.optJSONObject("fallback")?.let { require(checkedPlaybackUrl(it.getString("src"), origin, false) != null) }
        }
    }
    val media = items.map { playbackMediaItem(context, it, origin, account) }
    val signatures = MessageDigest.getInstance("SHA-256").let { digest ->
        items.map { Base64.encodeToString(digest.digest(it.toString().toByteArray()), Base64.NO_WRAP) }
    }
    val remoteEntries: JSONArray? = createRemoteEntries()

    private fun createRemoteEntries(): JSONArray? {
        if (items.isEmpty() || items.size > 5000) return null
        val entries = JSONArray()
        for (item in items) {
            val metadata = item.getJSONObject("metadata")
            val track = metadata.getJSONObject("track")
            val id = track.optString("id")
            if (id.isBlank()) return null
            val length = item.optDouble("duration", 0.0).takeIf { it.isFinite() } ?: 0.0
            entries.put(JSONObject().put("occurrenceId", item.getString("key"))
                .put("trackId", id).put("title", metadata.optString("title").take(500))
                .put("artist", metadata.optString("artist").take(500)).put("album", metadata.optString("album").take(500))
                .put("duration", length.coerceIn(0.0, 604800.0))
                .put("albumPlaybackId", item.opt("albumPlaybackId")).put("albumTrackIndex", item.opt("albumTrackIndex"))
                .put("unshuffledIndex", item.opt("unshuffledIndex")).put("resume", track.opt("mediaResume")))
        }
        return entries
    }

    fun indexOf(key: String) = indices[key] ?: -1
}

package app.musicdeck.android

import android.content.Context
import android.graphics.Bitmap
import android.net.Uri
import androidx.media3.common.util.BitmapLoader
import androidx.media3.common.util.UnstableApi
import com.google.common.util.concurrent.Futures
import com.google.common.util.concurrent.ListenableFuture
import com.google.common.util.concurrent.MoreExecutors
import org.json.JSONObject
import java.io.IOException

private const val SCHEME = "musicdeck-artwork"
private const val MAX_CANDIDATES = 8

internal fun playbackArtworkUri(
    metadata: JSONObject, local: JSONObject?, trackId: String, origin: String, owner: String, staged: Boolean = false,
): Uri? {
    val candidates = metadata.optJSONArray("artworkCandidates")
    val urls = linkedSetOf<String>()
    checkedArtworkUrl(metadata.optString("artwork"), origin)?.let(urls::add)
    repeat(minOf(candidates?.length() ?: 0, MAX_CANDIDATES)) { index ->
        checkedArtworkUrl(candidates?.optString(index).orEmpty(), origin)?.let(urls::add)
    }
    val localTrack = local?.takeIf { trackId.length in 1..512 }
    if (urls.isEmpty() && localTrack == null) return null
    val uri = Uri.Builder().scheme(SCHEME).authority("cover")
        .appendQueryParameter("scope", OfflinePlaybackFiles.scope(origin, owner))
    if (localTrack != null) {
        uri.appendQueryParameter("checksum", localTrack.getString("checksum"))
            .appendQueryParameter("size", localTrack.getLong("size").toString())
            .appendQueryParameter("track", trackId)
        if (staged) uri.appendQueryParameter("staged", "1")
    }
    urls.take(MAX_CANDIDATES).forEach { uri.appendQueryParameter("url", it) }
    return uri.build()
}

@UnstableApi
internal class PlaybackArtworkLoader(
    private val context: Context,
    private val delegate: BitmapLoader,
    private val gateway: () -> String?,
    private val account: () -> String?,
) : BitmapLoader {
    override fun supportsMimeType(mimeType: String) = delegate.supportsMimeType(mimeType)
    override fun decodeBitmap(data: ByteArray) = delegate.decodeBitmap(data)

    override fun loadBitmap(uri: Uri): ListenableFuture<Bitmap> {
        val origin = gateway()
        val owner = account()
        if (uri.scheme != SCHEME || origin == null || owner == null ||
            uri.getQueryParameter("scope") != OfflinePlaybackFiles.scope(origin, owner)) {
            return Futures.immediateFailedFuture(IOException("Artwork does not belong to this playback session."))
        }
        val local = uri.getQueryParameter("checksum")?.let { checksum ->
            val size = uri.getQueryParameter("size")?.toLongOrNull() ?: return@let null
            val trackId = uri.getQueryParameter("track") ?: return@let null
            val reference = JSONObject().put("checksum", checksum).put("size", size)
            OfflinePlaybackFiles.resolveArtwork(context, origin, owner, reference, trackId)?.let(Uri::fromFile)
        }
        val remote = uri.getQueryParameters("url").mapNotNull { checkedArtworkUrl(it, origin)?.let(Uri::parse) }
        return loadFirst(listOfNotNull(local) + remote, 0) { gateway() == origin && account() == owner }
    }

    private fun loadFirst(candidates: List<Uri>, index: Int, isCurrent: () -> Boolean): ListenableFuture<Bitmap> {
        if (!isCurrent()) return Futures.immediateFailedFuture(IOException("The playback account changed."))
        val uri = candidates.getOrNull(index)
            ?: return Futures.immediateFailedFuture(IOException("No cover artwork could be loaded."))
        val loading = delegate.loadBitmap(uri)
        if (index == candidates.lastIndex) return loading
        return Futures.catchingAsync(loading, Exception::class.java, {
            loadFirst(candidates, index + 1, isCurrent)
        }, MoreExecutors.directExecutor())
    }
}

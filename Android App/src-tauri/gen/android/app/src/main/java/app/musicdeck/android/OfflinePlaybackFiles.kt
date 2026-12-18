package app.musicdeck.android

import android.content.Context
import android.system.Os
import android.system.OsConstants
import android.util.Base64
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.security.DigestInputStream
import java.security.DigestOutputStream
import java.security.MessageDigest

/** Copies verified WebView downloads into seekable, app-private playback files. */
internal class OfflinePlaybackFiles(context: Context, private val origin: String) {
    companion object {
        private val digestPattern = Regex("[a-f0-9]{64}")
        private val maxBytes = 2L * 1024 * 1024 * 1024
        private const val MAX_CACHE_BYTES = 1536L * 1024 * 1024
        private const val MAX_ARTWORK_BYTES = 512 * 1024
        private fun ByteArray.hex() = joinToString("") { "%02x".format(it) }
        private fun directory(context: Context) = File(context.cacheDir, "offline-playback")

        private fun path(context: Context, origin: String, owner: String, reference: JSONObject): File {
            val checksum = reference.getString("checksum")
            val size = reference.getLong("size")
            require(checksum.matches(digestPattern) && size in 1..maxBytes && owner.length in 1..512)
            return File(directory(context), "${scope(origin, owner)}-$checksum-$size.audio")
        }

        fun scope(origin: String, owner: String): String =
            MessageDigest.getInstance("SHA-256").digest("$origin\n$owner".toByteArray()).hex()

        fun resolve(context: Context, origin: String, owner: String, reference: JSONObject): File? =
            path(context, origin, owner, reference).takeIf { it.isFile && it.length() == reference.getLong("size") }

        private fun artworkPath(audio: File, trackId: String): File {
            require(trackId.length in 1..512)
            val key = MessageDigest.getInstance("SHA-256").digest("${audio.name}\n$trackId".toByteArray()).hex()
            return File(audio.parentFile, "$key.artwork")
        }

        fun resolveArtwork(context: Context, origin: String, owner: String, reference: JSONObject, trackId: String): File? =
            resolve(context, origin, owner, reference)?.let { artworkPath(it, trackId) }?.takeIf {
                it.isFile && it.length() in 1L..MAX_ARTWORK_BYTES.toLong()
            }

        // The WebView download remains the durable copy. Remove old working files before a cold session.
        fun sweep(context: Context) {
            val cutoff = System.currentTimeMillis() - 24L * 60 * 60 * 1000
            directory(context).listFiles()?.filter { it.lastModified() < cutoff }?.forEach { it.delete() }
        }
    }

    private val app = context.applicationContext
    private data class FileStamp(val device: Long, val inode: Long, val size: Long,
        val modified: Long, val changed: Long, val modifiedMs: Long)
    private val verified = object : LinkedHashMap<File, FileStamp>(32, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<File, FileStamp>?) = size > 256
    }

    private fun stamp(file: File): FileStamp? = runCatching {
        val stat = Os.lstat(file.path)
        if (!OsConstants.S_ISREG(stat.st_mode)) return null
        FileStamp(stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime, stat.st_ctime, file.lastModified())
    }.getOrNull()

    private fun verifiedCopy(file: File, size: Long, checksum: String): Boolean {
        val before = stamp(file) ?: return false
        if (before.size != size) return false
        if (verified[file] == before) return true
        verified.remove(file)
        if (!verifies(file, checksum) || stamp(file) != before) return false
        file.setLastModified(System.currentTimeMillis())
        stamp(file)?.let { verified[file] = it }
        return true
    }
    private class Upload(
        val destination: File,
        val temporary: File,
        val size: Long,
        val checksum: String,
        val output: DigestOutputStream,
        var written: Long = 0,
    )
    private var upload: Upload? = null

    fun execute(request: JSONObject): Boolean = when (request.getString("action")) {
        "probe" -> {
            val reference = request.getJSONObject("reference")
            val destination = path(app, origin, request.getString("owner"), reference)
            verifiedCopy(destination, reference.getLong("size"), reference.getString("checksum"))
        }
        "begin" -> {
            abort()
            val reference = request.getJSONObject("reference")
            val owner = request.getString("owner")
            val destination = path(app, origin, owner, reference)
            val checksum = reference.getString("checksum")
            if (verifiedCopy(destination, reference.getLong("size"), checksum)) {
                true
            } else {
                val dir = destination.parentFile!!
                dir.mkdirs()
                val temporary = File.createTempFile("upload-", ".part", dir)
                try {
                    upload = Upload(destination, temporary, reference.getLong("size"), checksum,
                        DigestOutputStream(FileOutputStream(temporary), MessageDigest.getInstance("SHA-256")))
                } catch (failure: Exception) {
                    temporary.delete()
                    throw failure
                }
                false
            }
        }
        "write" -> {
            val current = checkNotNull(upload)
            val data = request.getString("data")
            require(data.length <= 1_400_000)
            val bytes = Base64.decode(data, Base64.NO_WRAP)
            require(bytes.isNotEmpty() && current.written + bytes.size <= current.size)
            current.output.write(bytes)
            current.written += bytes.size
            false
        }
        "commit" -> {
            val current = checkNotNull(upload)
            current.output.close()
            require(current.written == current.size && current.output.messageDigest.digest().hex() == current.checksum)
            check(current.temporary.renameTo(current.destination))
            stamp(current.destination)?.let { verified[current.destination] = it }
            upload = null
            evictCacheOverflow(current.destination)
            true
        }
        "artwork" -> {
            val audio = checkNotNull(resolve(app, origin, request.getString("owner"), request.getJSONObject("reference")))
            val bytes = Base64.decode(request.getString("data"), Base64.NO_WRAP)
            require(bytes.size in 1..MAX_ARTWORK_BYTES)
            val cover = artworkPath(audio, request.getString("trackId"))
            val temporary = File.createTempFile("cover-", ".part", audio.parentFile)
            try {
                temporary.writeBytes(bytes)
                check(temporary.renameTo(cover))
            } finally { temporary.delete() }
            true
        }
        "abort" -> { abort(); false }
        else -> error("Unknown offline audio command.")
    }

    private fun verifies(file: File, checksum: String): Boolean = runCatching {
        val digest = MessageDigest.getInstance("SHA-256")
        DigestInputStream(file.inputStream(), digest).use { input ->
            val buffer = ByteArray(64 * 1024)
            while (input.read(buffer) != -1) { /* Read through the digest stream. */ }
        }
        digest.digest().hex() == checksum
    }.getOrDefault(false)

    private fun evictCacheOverflow(keep: File) {
        val dir = directory(app)
        val audioFiles = dir.listFiles()?.filter { it.isFile && it.name.endsWith(".audio") } ?: return
        var total = audioFiles.sumOf { it.length() }
        if (total <= MAX_CACHE_BYTES) return
        val candidates = audioFiles.filter { it != keep }.sortedBy { it.lastModified() }
        for (file in candidates) {
            if (total <= MAX_CACHE_BYTES) break
            val len = file.length()
            if (file.delete()) {
                verified.remove(file)
                total -= len
            }
        }
    }

    fun abort() {
        val current = upload ?: return
        upload = null
        runCatching { current.output.close() }
        current.temporary.delete()
    }
}

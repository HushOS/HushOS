package com.hushos.app.data.transfers

import android.net.Uri
import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.BaseDataSource
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSpec
import com.hushos.app.data.drive.DecryptedCopies
import com.hushos.app.data.drive.KeptFile
import com.hushos.app.data.drive.KeptReadable
import com.hushos.app.data.drive.PhoneFull
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.OpenedVersion
import com.hushos.app.data.vault.Vault
import com.hushos.core.CoreException
import com.hushos.core.ObjectSource
import com.hushos.core.RunControl
import com.hushos.core.VersionReader
import java.io.Closeable
import java.io.File
import java.io.IOException
import java.util.UUID

/* A piece of the video didn't open: other bytes than were sealed. */
class VideoDamaged(cause: Throwable) : IOException(cause)

/* A piece of it couldn't be had, in words for a person. */
class VideoUnread(message: String?) : IOException(message)

/*
 * A video as the player reads it, from any place in it: opened in memory a piece at a time, never written to a file opened. From
 * the store through SealedParts, or from the copy kept on this phone.
 */
class SealedVideo private constructor(
    val size: Long,
    private val read: (Long, Long) -> ByteArray,
    private val parts: SealedParts?,
    private val end: () -> Unit,
) : Closeable {
    /* Whether what isn't here yet is fetched ahead of being asked for. */
    fun ahead(on: Boolean) { parts?.ahead = on }

    /* The session it is fetched under. */
    internal var signedIn: com.hushos.app.data.drive.Shared.Session? = null
    /* The server ended it while a part was fetched. */
    val refused: Boolean get() = refusal
    @Volatile private var refusal = false
    @Volatile private var over = false

    fun readAt(offset: Long, length: Long): ByteArray = try {
        if (over) throw VideoUnread(null)
        read(offset, length)
    } catch (damaged: CoreException.Sealed) {
        throw VideoDamaged(damaged)
    } catch (error: CoreException) {
        throw VideoUnread(error.message)
    } catch (error: IOException) {
        // One kept readable, gone meanwhile.
        throw error as? VideoUnread ?: VideoUnread(ArchiveWords.KEPT_UNREADABLE)
    }

    override fun close() {
        if (over) return
        over = true
        end()
    }

    companion object {
        private val READ = 256L shl 10

        fun of(kept: KeptFile): SealedVideo = when (kept) {
            is KeptFile.Readable -> {
                val open = java.io.RandomAccessFile(kept.file, "r")
                val size = open.length()
                SealedVideo(size, { at, length -> synchronized(open) { ByteArray(length.toInt()).also { open.seek(at); open.readFully(it) } } }, null) { synchronized(open) { open.close() } }
            }
            is KeptFile.Sealed -> {
                val control = RunControl(Long.MAX_VALUE.toULong(), null)
                val reader = kept.reader(control)
                SealedVideo(kept.size, { at, length -> reader.readAt(at.toULong(), length.toULong()) }, null) { control.cancel(); reader.close() }
            }
        }

        /* `room`: what is free on this phone. PhoneFull where the video would leave less than keeping a file leaves. */
        fun of(opened: OpenedVersion, cache: File, room: () -> Long, source: (CallControl) -> ObjectSource): SealedVideo {
            val layout = opened.layout
            if (room() < layout.ciphertextSize.toLong() + KeptReadable.SPARE_ROOM) throw PhoneFull()
            // Never watched for progress: a paused video makes none.
            val control = RunControl(Long.MAX_VALUE.toULong(), null)
            val current = CallControl()
            val store = source(current)
            lateinit var video: SealedVideo
            val parts = SealedParts(File(cache, DecryptedCopies.COPY_PREFIX + UUID.randomUUID()), layout, opened.content.plaintextSize.toLong(), object : ObjectSource by store {
                override fun fetch(range: com.hushos.core.ByteRange, drain: Boolean): ByteArray {
                    current.set(control)
                    try { return store.fetch(range, drain) } finally { if (current.refusedHere()) video.refusal = true; current.set(null) }
                }
            })
            val reader = try { VersionReader.overFile(parts, opened.content, control) } catch (error: Throwable) { parts.close(); throw error }
            video = SealedVideo(opened.content.plaintextSize.toLong(), { at, length -> reader.readAt(at.toULong(), length.toULong()) }, parts) {
                control.cancel()
                parts.close()
                reader.close()
            }
            return video
        }
    }

    /* What ExoPlayer reads it by. */
    @OptIn(UnstableApi::class)
    inner class Source : BaseDataSource(/* isNetwork = */ parts != null) {
        private var at = 0L
        private var left = 0L
        private var piece = ByteArray(0)
        private var pieceAt = 0L
        private var open = false

        override fun open(spec: DataSpec): Long {
            transferInitializing(spec)
            if (spec.position > size) throw androidx.media3.datasource.DataSourceException(androidx.media3.common.PlaybackException.ERROR_CODE_IO_READ_POSITION_OUT_OF_RANGE)
            at = spec.position
            left = if (spec.length == C.LENGTH_UNSET.toLong()) size - at else minOf(spec.length, size - at)
            open = true
            transferStarted(spec)
            return left
        }

        override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
            if (length == 0) return 0
            if (left == 0L) return C.RESULT_END_OF_INPUT
            if (at !in pieceAt until pieceAt + piece.size) {
                piece.fill(0)
                piece = readAt(at, minOf(READ, size - at))
                pieceAt = at
                if (piece.isEmpty()) throw VideoUnread(ArchiveWords.VIDEO_UNREADABLE)
            }
            val from = (at - pieceAt).toInt()
            val some = minOf(length.toLong(), left, (piece.size - from).toLong()).toInt()
            piece.copyInto(buffer, offset, from, from + some)
            at += some
            left -= some
            bytesTransferred(some)
            return some
        }

        override fun getUri(): Uri? = if (open) PLACE else null

        override fun close() {
            piece.fill(0)
            piece = ByteArray(0)
            if (open) { open = false; transferEnded() }
        }
    }

    @OptIn(UnstableApi::class)
    fun sources(): DataSource.Factory = DataSource.Factory { Source() }
}

/* It has no address: the player only wants one. */
val PLACE: Uri = Uri.parse("sealed:video")

/* `item`'s video from the store. PhoneFull without room for it. */
internal fun Vault.streamed(item: Opened): SealedVideo {
    val opened = openVersion(item)
    return SealedVideo.of(opened, context.cacheDir, { context.cacheDir.usableSpace }) { current ->
        archiveSourceOf(
            api, opened.versionId, item.node.workspaceId, current,
            online = { Resumable.online(context) },
            metered = { context.getSystemService(android.net.ConnectivityManager::class.java)?.isActiveNetworkMetered ?: false },
            unreadable = ArchiveWords.VIDEO_UNREADABLE,
        )
    }
}

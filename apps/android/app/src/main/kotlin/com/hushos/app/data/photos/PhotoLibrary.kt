package com.hushos.app.data.photos

import com.hushos.app.data.vault.Plain
import com.hushos.app.data.vault.SourceChanged
import java.io.InputStream

/*
 * The photos of this phone, as backup sees them (docs/photos-design.md 3.4, 3.5): behind an interface, since a phone has
 * them in the system's library or in a folder the person picked, and the two say different things about a change.
 */

/*
 * One file of a photo, by the library's id: `role` tells its files apart where it has several (a RAW beside its JPEG). In every
 * library with one `era` the id stands for the same file, for what the phone knows of a photo is kept by it alone: that one was
 * sent, and at which mark. A library that numbers its files within a folder, or a card, has that in the id.
 */
data class PhotoRef(val id: String, val role: String = "")

interface PhotoLibrary {
    /* Which library this is, and since when its marks count: another value and no mark kept from before means anything. */
    val era: String
    /* Which of the libraries with that `era` it is: the person may have picked several folders. No name of anything. */
    val source: String
    /* The same, for as long as the person hasn't taken it off the list: picked again it is another, and nothing on its way from before becomes a file. */
    val picking: String get() = source
    /* Every change moves the mark. Not in a picked folder, whose size and date an edit can keep. */
    val exact: Boolean

    /* Whether the phone shows photos with their place now: the person can take that back at any time. */
    fun whole(): Boolean

    /* The library's change mark of the photo as it is now; null where it gives none, and another once its id stands for another file. */
    fun mark(photo: PhotoRef): String?
    /* As it was when the library was listed; nothing is asked where the listing says it. */
    fun markOf(listed: PickedPhoto): String? = mark(listed.photo)

    /* Whether it was there as the library was listed last, also one it leaves out for now: a file that is still being written. */
    fun has(photo: PhotoRef): Boolean = false

    /* Those of them that the last listing left out. */
    val unlisted: List<PhotoRef> get() = emptyList()

    /* The photo's bytes, as the phone has them; NoSuchPhoto for one the library doesn't hold any more. */
    fun open(photo: PhotoRef): InputStream
}

/*
 * A photo's bytes from anywhere in it, as the library has them now. The stream is wound forward, which costs nothing for a file on
 * the phone; what lies further back is read from the beginning again, and so is all of it where the library hands over a pipe.
 * `size`: how long it was found to be. One that goes on behind that is another by now (SourceChanged).
 */
internal class LibraryReader(private val library: PhotoLibrary, private val photo: PhotoRef, private val size: Long) : Plain.Reader {
    private var stream: InputStream? = null
    private var at = 0L

    override fun read(offset: Long, into: ByteArray) {
        if (offset < at) close()
        val from = stream ?: library.open(photo).also { stream = it; at = 0 }
        while (at < offset) {
            val some = from.skip(offset - at)
            // Nothing skipped may be the end, or a stream that can't.
            if (some > 0) at += some else if (from.read() >= 0) at++ else break
        }
        var here = 0
        while (here < into.size) {
            val some = from.read(into, here, into.size - here)
            if (some < 0) throw SourceChanged()
            here += some
        }
        at += here
        if (at == size && from.read() >= 0) throw SourceChanged()
    }

    override fun close() {
        stream?.close()
        stream = null
    }
}

/* Gone from the phone, or not the app's to see any more. Never a reason to change anything in HushOS. */
class NoSuchPhoto : java.io.IOException("This photo isn’t on the phone any more.")

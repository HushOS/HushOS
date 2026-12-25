package com.hushos.app.ui.viewers

import com.hushos.app.data.vault.Opened
import com.hushos.app.ui.photos.PhotosNow
import com.hushos.core.Photo

/*
 * What the viewer goes through, by position: the files of a list, or the photos of the timeline, of which only the one on the
 * screen and those beside it are ever opened. Among them, in the same order, the pictures and videos the row of small ones has.
 */
sealed interface ViewerFiles {
    val size: Int
    /* ViewerPages.key of the one there. */
    fun key(at: Int): String
    /* Where `key` is; below 0 when it isn't here. */
    fun find(key: String?): Int
    val pictures: Int
    fun atPicture(picture: Int): Int
    /* Which picture the one at `at` is; below 0 for any other file. */
    fun pictureAt(at: Int): Int
}

class ListedFiles(val rows: List<Opened>) : ViewerFiles {
    private val places = rows.indices.filter { ViewerPages.pictured(rows[it]) }.toIntArray()
    override val size get() = rows.size
    override fun key(at: Int) = ViewerPages.key(rows[at])
    override fun find(key: String?) = rows.indexOfFirst { ViewerPages.key(it) == key }
    override val pictures get() = places.size
    override fun atPicture(picture: Int) = places[picture]
    override fun pictureAt(at: Int) = places.binarySearch(at)
}

/* `gone`: photos the tree doesn't have any more, by id. They leave at once, before the timeline is drawn without them. */
class TimelineFiles(private val now: PhotosNow, workspace: String, gone: Set<String> = emptySet()) : ViewerFiles {
    private val within = workspace.lowercase() + "/"
    private val left = gone.mapNotNull(now::indexOf).sorted().toIntArray()

    fun photo(at: Int): Photo? {
        if (at !in 0 until size) return null
        var place = at
        for (one in left) if (one <= place) place++
        return now.photo(place)
    }

    override val size get() = now.count - left.size
    override fun key(at: Int) = within + (photo(at)?.id?.lowercase() ?: at)
    override fun find(key: String?): Int {
        val place = key?.takeIf { it.startsWith(within) }?.let { now.indexOf(it.removePrefix(within)) } ?: return -1
        return if (place in left) -1 else place - left.count { it < place }
    }
    override val pictures get() = size
    override fun atPicture(picture: Int) = picture
    override fun pictureAt(at: Int) = at
}

/* Where the pager stands among the pictures, `part` of a page on from `at`. Beside another file it stays on its own. */
fun ViewerFiles.stands(at: Int, part: Float): Float {
    val picture = pictureAt(at)
    if (picture < 0) return 0f
    val next = at + if (part < 0) -1 else 1
    return if (part == 0f || next !in 0 until size || pictureAt(next) < 0) picture.toFloat() else picture + part
}

/*
 * What the viewer has now: the timeline, once the photo `on` screen is in it, or was among `now`, and else the files it was
 * opened with. One that has left the timeline since it was tapped is shown alone, never another in its place.
 */
fun filesNow(timeline: TimelineFiles?, opened: ListedFiles, now: ViewerFiles?, on: String?): ViewerFiles =
    if (timeline != null && (now is TimelineFiles || timeline.find(on) >= 0)) timeline else opened

/* Where the file on `page` is in `newest`; once it is gone, what has its place. Below 0 when nothing is left. */
fun ViewerFiles.follow(newest: ViewerFiles, page: Int): Int =
    (if (page in 0 until size) newest.find(key(page)) else -1).takeIf { it >= 0 } ?: page.coerceAtMost(newest.size - 1)

/*
 * Whether the viewer goes on to `newest` now. What a list lost goes at once; photos that come in wait until nothing moves. While
 * the Photos page has none (its drive is read anew), the photo on screen stays instead of the one it was opened on.
 */
fun ViewerFiles.giveWay(newest: ViewerFiles, moving: Boolean): Boolean =
    newest !== this && if (newest is TimelineFiles) !moving else this !is TimelineFiles

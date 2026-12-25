package com.hushos.app.ui.viewers

import com.hushos.app.data.vault.Opened
import com.hushos.app.ui.photos.PhotosNow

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

class TimelineFiles(val now: PhotosNow, val workspace: String) : ViewerFiles {
    private val within = workspace.lowercase() + "/"
    override val size get() = now.count
    override fun key(at: Int) = within + (now.photo(at)?.id?.lowercase() ?: at)
    override fun find(key: String?) = key?.takeIf { it.startsWith(within) }?.let { now.indexOf(it.removePrefix(within)) } ?: -1
    override val pictures get() = now.count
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
 * Whether the viewer goes on to `newest` now. What a list lost goes at once; photos that come in wait until nothing moves. While
 * the Photos page has none (its drive is read anew), the photo on screen stays instead of the one it was opened on.
 */
fun ViewerFiles.giveWay(newest: ViewerFiles, moving: Boolean): Boolean =
    newest !== this && if (newest is TimelineFiles) !moving else this !is TimelineFiles

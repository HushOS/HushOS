package com.hushos.app.data.photos

import java.io.InputStream

/*
 * The photos of this phone, as backup sees them (docs/photos-design.md 3.4, 3.5): behind an interface, since a phone has
 * them in the system's library or in a folder the person picked, and the two say different things about a change.
 */

/* One file of a photo, by the library's id: `role` tells its files apart where it has several (a RAW beside its JPEG). */
data class PhotoRef(val id: String, val role: String = "")

interface PhotoLibrary {
    /* Which library this is, and since when its marks count: another value and no mark kept from before means anything. */
    val era: String
    /* Every change moves the mark. Not in a picked folder, whose size and date an edit can keep. */
    val exact: Boolean

    /* Whether the phone shows photos with their place now: the person can take that back at any time. */
    fun whole(): Boolean

    /* The library's change mark of the photo as it is now; null where it gives none. */
    fun mark(photo: PhotoRef): String?

    /* Whether the library says that nobody changed the photo since it was taken, or that every change was undone; false where it doesn't say. */
    fun untouched(photo: PhotoRef): Boolean

    /* The photo's bytes, as the phone has them; NoSuchPhoto for one the library doesn't hold any more. */
    fun open(photo: PhotoRef): InputStream
}

/* Gone from the phone, or not the app's to see any more. Never a reason to change anything in HushOS. */
class NoSuchPhoto : java.io.IOException("This photo isn’t on the phone any more.")

package com.hushos.app.data.drive

import android.content.Context
import android.text.format.DateFormat
import com.hushos.app.data.families.FamilyFailure
import com.hushos.app.data.families.FamilyWords
import com.hushos.app.data.transfers.FileLocalSource
import com.hushos.app.data.transfers.toolReader
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.ViewerMark
import com.hushos.app.data.vault.familyWordsSince
import com.hushos.app.data.vault.keptAdmits
import com.hushos.app.data.vault.viewerMark
import com.hushos.app.data.vault.viewerStands
import com.hushos.core.PhotoInfo
import com.hushos.core.PhotoPlace
import com.hushos.core.RunControl
import com.hushos.core.photoInfo
import com.hushos.core.photoInfoLocal
import java.time.LocalDateTime
import java.time.format.DateTimeFormatter
import java.util.Locale
import java.util.concurrent.atomic.AtomicReference

/*
 * Photo details in Info (docs/editing-design.md, "As built: photo details in Info"): what a JPEG, PNG, WebP or HEIC says of
 * itself, read by the core (photo_info) by range, from the copy this phone keeps when there is one. Nothing is read before
 * the row that opens them is pressed, and nothing of it is kept: the sheet holds the answer, and it goes with the sheet.
 */
object PhotoDetails {
    const val TITLE = "Photo details"
    const val NONE = "No photo details."
    const val NO_OTHER = "No other photo details."
    const val UNREAD_PLACE = "This photo may hold a location HushOS can’t read"
    const val OPEN_IN_MAPS = "Open in Maps"
    const val COPY_LOCATION = "Copy location"
    const val COPIED_LOCATION = "Location copied"
    const val OPEN_DESTINATION_IN_MAPS = "Open destination in Maps"
    const val COPY_DESTINATION = "Copy destination"
    const val COPIED_DESTINATION = "Destination copied"
    const val FAILED = "Photo details couldn’t be read."
    const val NO_MAPS = "No app on this phone opens maps"

    private val TYPES = setOf("image/jpeg", "image/png", "image/webp", "image/heic", "image/heif")
    private val EXTENSIONS = setOf("jpg", "jpeg", "jpe", "png", "webp", "heic", "heif")

    /* Whether Info offers them: a kind the core reads, by its type or else its name (the web's editableImage). */
    fun offered(name: String, mime: String?): Boolean {
        val type = mime?.lowercase()
        if (type != null && type in TYPES) return true
        if (type != null && type.startsWith("image/") && type != "image/jpg") return false
        val dot = name.lastIndexOf('.')
        return dot > 0 && name.substring(dot + 1).lowercase() in EXTENSIONS
    }

    /* Only what the photo has, in the web's order. `clock`: how this phone writes a time of day. */
    fun rows(info: PhotoInfo, clock: (LocalDateTime) -> String): List<Pair<String, String>> = listOf(
        "Taken" to info.taken?.let { taken(it, info.takenOffset, clock) },
        "Camera" to info.camera,
        "Lens" to info.lens,
        "Exposure" to info.exposure,
        "Dimensions" to info.width?.let { width -> info.height?.let { "$width × $it" } },
        "Software" to info.software,
        "Author" to info.author,
        "Copyright" to info.copyright,
        "Caption" to info.caption,
    ).mapNotNull { (label, value) -> value?.let { label to it } }

    /* What stands under the rows when the photo says nothing of itself: every image has a size. */
    fun empty(info: PhotoInfo, rows: List<Pair<String, String>>): String? = when {
        info.place != PhotoPlace.None || info.destination != null || rows.any { it.first != "Dimensions" } -> null
        rows.isEmpty() -> NONE
        else -> NO_OTHER
    }

    /* A time of day as this phone's clock writes it, 12 or 24 hours as it is set to, whatever its language would. */
    fun clock(context: Context): (LocalDateTime) -> String {
        val hours = if (DateFormat.is24HourFormat(context)) "Hm" else "hm"
        val locale = context.resources.configuration.locales[0]
        val format = DateTimeFormatter.ofPattern(DateFormat.getBestDateTimePattern(locale, hours), locale)
        return { format.format(it) }
    }

    /* "30 Nov 2026, 16:20 (UTC+01:00)": the photo's own local time, never this phone's, with its offset when it has one. */
    internal fun taken(written: String, offset: String?, clock: (LocalDateTime) -> String): String? {
        val at = runCatching { LocalDateTime.parse(written) }.getOrNull() ?: return null
        return DateTimeFormatter.ofPattern("d MMM yyyy", Locale.UK).format(at) + ", " + clock(at) + (offset?.let { " (UTC$it)" } ?: "")
    }
}

/* What a photo's details are read under, taken before they are: a family's are shown no longer than its folder stands. */
fun Vault.photoMark(item: Opened): ViewerMark = viewerMark(item.node.workspaceId.takeIf { it.isNotEmpty() }, item.id)

/* Why what was read under `mark` may not be shown now, in the family's words; null while it may. */
fun Vault.photoRefusal(mark: ViewerMark): FamilyFailure? =
    if (viewerStands(mark)) null else FamilyFailure(mark.workspace?.let { familyWordsSince(it, mark.epoch) } ?: FamilyWords.OPEN_AGAIN)

/*
 * What `item`'s current version says of itself, under `control`: cancelled (the sheet closed, the session ended), the read
 * stops and lets go of what it fetched. Refused when its folder went meanwhile (`photoRefusal`), however the read itself
 * ended. Blocking: never on the main thread.
 */
fun Vault.photoInfo(item: Opened, control: RunControl, mark: ViewerMark = photoMark(item)): PhotoInfo {
    val read = runCatching { readPhotoInfo(item, control) }
    photoRefusal(mark)?.let { throw it }
    return read.getOrThrow()
}

private fun Vault.readPhotoInfo(item: Opened, control: RunControl): PhotoInfo {
    try {
        Offline.localCopy(context, item)?.let { kept ->
            // As an archive's kept copy (openArchive): held to every revocation this session holds.
            if (!keptAdmits(workspace = item.node.workspaceId, node = item.id, viaFamily = true)) throw FamilyFailure(FamilyWords.OPEN_AGAIN)
            return photoInfoLocal(FileLocalSource(kept), control)
        }
        val refused = AtomicReference<NotAuthenticated?>(null)
        return try {
            toolReader(item, control, refused = refused).use { photoInfo(it) }
        } catch (error: Exception) {
            throw refused.get() ?: error
        }
    } finally {
        control.finish()
    }
}

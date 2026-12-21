package com.hushos.app.data.transfers

import com.hushos.app.ui.drive.formatBytes
import com.hushos.core.toolFailedMessage

/*
 * What the archive screen says: the web's words (apps/web/src/lib/archives/words.ts, from
 * docs/file-tools-design.md section 1 (a), used as written) and iOS's (ArchiveWords.swift).
 * Change them together.
 */
object ArchiveWords {
    const val NEEDS_PASSWORD = "Needs a password"
    const val LINK = "Link, not opened"
    const val NESTED = "Extract it first, or download it."
    const val METHOD = "HushOS can’t open this item. Download the archive to open it elsewhere."
    const val ENCRYPTION = "HushOS can’t open this item. Download the archive to open it elsewhere."
    const val ENCRYPTED_DIRECTORY = "This archive is encrypted. HushOS can’t open it."
    const val EMPTY = "This folder is empty"
    const val PASSWORD_LABEL = "Password"
    const val OPEN = "Open"
    const val WRONG_PASSWORD = "That password isn’t right."
    /* A password only its quick check passed, and an item then read as damaged: let go of, asked for again. */
    const val PASSWORD_UNPROVEN = "That password didn’t open this item. Check it and try again."
    const val DOWNLOAD = "Download"
    const val DOWNLOAD_ARCHIVE = "Download the archive"
    const val CANCEL = "Cancel"
    const val STOP = "Stop"
    const val CONTINUE = "Continue"
    const val TRY_AGAIN = "Try again"
    const val CANT_SHOW = "This file can’t be shown"
    const val NO_PREVIEW = "This kind of file has no preview yet."
    const val ELSEWHERE = "Download it to open it in another app."
    const val COSTLY = "Opening it uses a lot of memory and may be slow on this device."
    /* A PDF before Android 11: PdfRenderer needs a file, and an entry is never written to one. */
    const val PDF_NEEDS_ANDROID_11 = "This needs Android 11. Download it to open it in another app."
    const val DOWNLOADED = "Downloaded."
    /* A read underneath that failed (the store, the network), the kept copy, and a destination that refused a piece. */
    const val UNREADABLE = "Couldn’t read this archive. Check your connection, then try again."
    const val KEPT_UNREADABLE = "Couldn’t read the copy kept on this phone."
    const val NOT_SAVED = "Couldn’t save it there. Check there’s room, then try again."

    fun hidden(count: Int) = if (count == 1) "1 Mac resource file isn’t shown." else "$count Mac resource files aren’t shown."
    fun items(count: Int) = if (count == 1) "1 item" else "${String.format(java.util.Locale.US, "%,d", count)} items"
    fun passwordTitle(name: String) = "“$name” needs a password"
    fun asksFirst(size: Long, packed: Long) = "This item expands to ${formatBytes(size)} from ${formatBytes(packed)}."
    fun downloading(name: String) = "Downloading “$name”"
    fun tooLarge(size: Long) = "This file is ${formatBytes(size)}, too large to preview here."
    fun large(size: Long) = "This file is ${formatBytes(size)}."
    /* A tar past this is listed only once the person asks (the large-file card): listing reads all of it. */
    const val TAR_CARD_BYTES = 512L shl 20
    fun archiveLarge(size: Long) = "This archive is ${formatBytes(size)}."
    const val ARCHIVE_LARGE_RISK = "Listing what’s inside reads all of it, which may be slow."

    /* An item whose bytes are damaged: one sentence, whichever check noticed first (the web's ITEM_DAMAGED). */
    private const val ITEM_DAMAGED = "This item is damaged, or isn’t something HushOS can read."

    /*
     * Why an archive or one of its items was refused, by the core's code; anything else is the tools'
     * failure. `entry`: an item's own refusal, where "damaged" says the item is, not the archive,
     * which still lists (the web's entryRefusalWords).
     */
    fun refusal(code: String, entry: Boolean = false): String = when (code) {
        "damaged" -> if (entry) ITEM_DAMAGED else "This archive is damaged, or isn’t an archive HushOS can read."
        "directory-too-large" -> "This archive is too large to open here. Download it instead."
        "too-many-entries" -> "This archive is too large to open here. Download it instead."
        "encrypted-directory" -> ENCRYPTED_DIRECTORY
        "split" -> "This is one part of a split archive. HushOS can’t open it."
        "overlap" -> "This may be a zip bomb, so HushOS won’t open it."
        "local" -> "This item doesn’t match the archive’s list, so HushOS won’t open it."
        "method" -> METHOD
        "encryption" -> ENCRYPTION
        "password" -> NEEDS_PASSWORD
        "wrong-password" -> WRONG_PASSWORD
        "password-unproven" -> PASSWORD_UNPROVEN
        // One sentence whichever check noticed the damage first: the web's decoders notice it at
        // their own point (words.ts, ITEM_DAMAGED).
        "crc", "auth", "size", "short" -> ITEM_DAMAGED
        "ratio" -> "This may be a zip bomb, so HushOS won’t open it."
        "link" -> "This item is a link, which HushOS doesn’t open."
        "directory" -> "This is a folder in the archive, not a file."
        "too-large" -> "Too large to preview here. Download it to open it."
        "nested" -> NESTED
        "gzip-ratio" -> "This may be a zip bomb, so HushOS won’t open it."
        else -> toolFailedMessage()
    }
}

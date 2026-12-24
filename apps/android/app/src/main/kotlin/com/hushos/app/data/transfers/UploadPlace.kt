package com.hushos.app.data.transfers

import com.hushos.app.data.TransferQueue
import com.hushos.app.data.vault.Opened

/*
 * Where files added to a folder go, as the screen says when adding begins (the picker, the camera or the scanner opens): through
 * the queue, to this account's own drive or a family's folder, or into somebody's share from the app. Kept with the files through
 * copying, the questions about their names and a picked folder's own folders, and never looked up by the folder's id again:
 * another drive may have a folder of the same id by then.
 * `share`: the drive it is in, where that is somebody else's. Neither: this account's own.
 */
data class UploadPlace(val family: TransferQueue.Family? = null, val share: String? = null) {
    val own get() = family == null && share == null

    /* The drive its folders are in, those of a picked folder too. `mine`: the own one. */
    fun drive(mine: String): String = family?.workspaceId ?: share ?: mine

    /* As a screen keeps it while the camera has the phone, which may stop the app. */
    fun saved(): List<String?> = listOf(family?.groupId, family?.workspaceId, share)

    companion object {
        val OWN = UploadPlace()

        fun of(saved: List<String?>): UploadPlace = UploadPlace(saved[0]?.let { TransferQueue.Family(it, saved[1]!!) }, saved[2])

        /*
         * `folder` as the screen has it (null: Files' top folder, not known yet). `opened`: the row it was opened by, which says the
         * drive exactly; else `root`, the own drive's top folder, or what is `drawn` of it. `mine`: the own drive; `family`: the
         * family a drive is of here.
         */
        fun of(folder: String?, root: String?, opened: Opened?, drawn: String?, mine: String?, family: (String) -> String?): UploadPlace {
            if (folder == null || folder == root && (opened == null || mine == null)) return OWN
            val drive = (opened?.node?.workspaceId ?: drawn)?.lowercase() ?: return OWN
            if (drive == mine?.lowercase()) return OWN
            return family(drive)?.let { UploadPlace(TransferQueue.Family(it, drive)) } ?: UploadPlace(share = drive)
        }
    }
}

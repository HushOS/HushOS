package com.hushos.app.data.families

import android.content.Context
import com.hushos.app.data.TransferQueue
import com.hushos.app.data.drive.FamilyCopies
import com.hushos.app.data.drive.Offline
import com.hushos.app.data.transfers.FailedTransfers
import com.hushos.app.data.transfers.WriteBacks

/*
 * The families this phone may still hold something of, whatever its record of them says: the one answer to who has to be asked
 * about when the server's list leaves them out (FamilySync.unlisted). What names a family only by its folder (the editors' drafts)
 * is found by the folders a record held, which are noted when the record goes first (FamilyRecords.noteAreas). A queued upload isn't
 * counted: its job asks for itself (FamilyUploads.open).
 */
internal object StillHere {
    fun families(context: Context, userId: String, records: FamilyRecords): Set<String> {
        val saves = FamilyCopies.unsent(context.filesDir).named.filter { it.account == null || it.account.equals(userId, ignoreCase = true) }.map { it.family }
        val failed = FailedTransfers.of(context).all().filter { it.kind == TransferQueue.UPLOAD && it.family != null && !it.sourceGone() }.mapNotNull { it.family }
        return (records.known(userId) + Offline.families(context) + saves + WriteBacks.familiesOf(context) + failed)
            .map { it.lowercase() }.filterTo(HashSet(), FamilyRecords::valid)
    }
}

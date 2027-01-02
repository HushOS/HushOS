import Foundation
import os

/*
 * The families this phone may still hold something of, whatever its record of them says: the one answer to who has to be asked about
 * when the server's list leaves them out (`FamilySync.unlisted`). What names a family only by its folder (the editors' drafts) is found
 * by the folders a record held, which are noted when the record goes first (`FamilyRecords.noteAreas`).
 */
public enum StillHere {
    private static let queue = OSAllocatedUnfairLock<(@Sendable () async -> Set<String>)?>(initialState: nil)

    /* The app's uploads and what it keeps are its own: another process of it (the share sheet) doesn't see them. */
    public static func asks(queue ask: @escaping @Sendable () async -> Set<String>) { queue.withLock { $0 = ask } }

    public static func queued() async -> Set<String> { await queue.withLock { $0 }?() ?? [] }
}

extension FamilySync {
    func stillHere() async -> Set<String> {
        let queued = await queued()
        return Set(records.known(userId: userId)).union(Offline.keptFamilies()).union(queued.map { $0.lowercased() }).filter(FamilyRecords.valid)
    }
}

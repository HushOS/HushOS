import Foundation
import HushOSCore

/*
 * Where this account stands with each family, kept beside its record for the next launch (Android's FamilyRecords.changeState,
 * the web's `states`; docs/family-fast-open-design.md 3.1). The core makes every row and says what one means
 * (`AreaLedger.changeFamily`, `familyStanding`), so nothing here decides whether a family may show. Beside the sealed state
 * the row holds the folders' ids in the clear, for deleting their copies while the account is locked, and their sealed keys.
 */
extension FamilyRecords {
    private struct Stored: Codable {
        struct Key: Codable {
            let workspaceId: String
            let keyVersion: UInt64
            let envelope: String
        }

        let envelope: String?
        let folders: [String]
        let keys: [Key]
    }

    private func stateFile(_ userId: String, _ groupId: String) -> URL? {
        guard Self.valid(userId.lowercased()), Self.valid(groupId) else { return nil }
        return folder.appendingPathComponent("\(userId.lowercased())_\(groupId).state")
    }

    /*
     * The family's row, nil when none is kept. Throws when one is there and the disk didn't give it: that is no answer, and a
     * family removed must not be taken for one never heard of. One that is damaged says nothing may show.
     */
    func state(userId: String, groupId: String) throws -> StoredFamily? {
        guard let url = stateFile(userId, groupId) else { return nil }
        let data: Data
        do { data = try Data(contentsOf: url) } catch CocoaError.fileReadNoSuchFile { return nil }
        guard let stored = try? JSONDecoder().decode(Stored.self, from: data) else { return StoredFamily(envelope: nil, folders: [], keys: []) }
        return StoredFamily(envelope: stored.envelope, folders: stored.folders, keys: stored.keys.map {
            KeptArea(workspaceId: $0.workspaceId, keyVersion: $0.keyVersion, envelope: $0.envelope)
        })
    }

    /*
     * The row `change` makes of the one stored, read and written under one hold of the folder's lock: nil leaves it as it is.
     * Throws when the lock, the read or the write failed, and what follows from the change must not be done then.
     */
    @discardableResult
    func changeState(userId: String, groupId: String, _ change: (StoredFamily?) throws -> StoredFamily?) throws -> StoredFamily? {
        guard let url = stateFile(userId, groupId) else { throw RecordsError.busy }
        Unbacked.folder(folder)
        var outcome: Result<StoredFamily?, Error> = .failure(RecordsError.busy)
        guard whileOpen({
            FileLock.withLock(lockPath, activity: activity) {
                outcome = Result {
                    let stored = try state(userId: userId, groupId: groupId)
                    guard let next = try change(stored) else { return stored }
                    let row = Stored(envelope: next.envelope, folders: next.folders, keys: next.keys.map {
                        Stored.Key(workspaceId: $0.workspaceId, keyVersion: $0.keyVersion, envelope: $0.envelope)
                    })
                    try JSONEncoder().encode(row).write(to: url, options: .atomic)
                    return next
                }
            }
        }) != nil else { throw RecordsError.busy }
        return try outcome.get()
    }

    /* The last of a family's cleanup: throws when the row is still there, and the cleanup is tried again then. */
    func deleteState(userId: String, groupId: String) throws {
        guard let url = stateFile(userId, groupId) else { return }
        var outcome: Result<Void, Error> = .failure(RecordsError.busy)
        guard whileOpen({
            FileLock.withLock(lockPath, activity: activity) {
                outcome = Result { do { try FileManager.default.removeItem(at: url) } catch CocoaError.fileNoSuchFile {} }
            }
        }) != nil else { throw RecordsError.busy }
        try outcome.get()
    }

    /* The families this account has a row of on this phone: one whose record is gone and whose cleanup isn't done, too. */
    func stateGroups(userId: String) -> [String] { groups(userId: userId, suffix: ".state") }
}

import Foundation

/*
 * What Remove earlier versions deletes, by the storage page's figures (`removableVersions`, the web's lib/billing/storage.ts). A server
 * from before `removableBytes` deletes those of files in the Trash too and has no size of them: `bytes` is then the least it is
 * (`all` false), and at 0 there may still be some. So there may where one has the same bytes as the file itself, which `upTo` tells of.
 */
extension StorageBreakdown {
    public struct Removable: Sendable, Equatable {
        public let bytes: Int64
        public let all: Bool
        public let any: Bool
    }

    public var removable: Removable {
        let all = removableBytes != nil
        let bytes = Int64(removableBytes ?? supersededBytes) ?? 0
        let any = switch removableUpTo {
        case .unsaid: bytes > 0 || !all
        case .nothing: false
        case .said: true
        }
        return Removable(bytes: bytes, all: all, any: any)
    }

    /* What the storage page lists. `own`: what this account's files take, with their earlier versions unless those `makeRoom`. */
    public func parts(of own: Int64, makeRoom: Bool) -> StorageParts {
        let (versions, trash) = (Int64(supersededBytes) ?? 0, Int64(trashBytes) ?? 0)
        guard makeRoom else { return StorageParts(files: max(0, own - trash - versions), versions: versions, trash: trash) }
        // Those of files in the Trash are with the others then, so that files and the Trash are what is used.
        let all = removable.bytes
        let binned = max(0, trash - (all - versions))
        return StorageParts(files: max(0, own - binned), versions: all, trash: binned)
    }
}

extension StorageBreakdown {
    /* A Remove pressed beside these figures; nil where they have nothing to remove. `shown`: the figure on its row. */
    public func asked(shown: Int64) -> EarlierVersions.Asked? {
        guard removable.any else { return nil }
        let upTo: String? = if case .said(let time) = removableUpTo { time } else { nil }
        return EarlierVersions.Asked(words: EarlierVersions.asks(removable, shown: shown), upTo: upTo)
    }

    /* The same where room is short: nil too where they made room already, or are known to give none back. */
    public func asked(toFreeRoomOf account: StorageAllowance) -> EarlierVersions.Asked? {
        guard !account.versionsMakeRoom, removable.bytes > 0 || !removable.all else { return nil }
        return asked(shown: parts(of: account.own, makeRoom: false).versions)
    }
}

public struct StorageParts: Sendable, Equatable {
    public let files: Int64
    public let versions: Int64
    public let trash: Int64

    public init(files: Int64, versions: Int64, trash: Int64) { (self.files, self.versions, self.trash) = (files, versions, trash) }
}

public enum EarlierVersions {
    public static let asks = "Remove earlier versions?"
    public static func removed(_ count: Int) -> String { count == 1 ? "Earlier version removed" : "Earlier versions removed" }
    public static let notRemoved = "Couldn’t remove the earlier versions."
    public static let unknown = "Couldn’t check that the earlier versions were removed."

    /*
     * What was on the screen when Remove was pressed: its question's words, and how far its requests go. Only figures make one
     * (`StorageBreakdown.asked`), and it goes from the press to the request as it is, so a refresh meanwhile changes neither.
     */
    public struct Asked: Sendable, Equatable {
        public let words: String
        let upTo: String?

        fileprivate init(words: String, upTo: String?) { (self.words, self.upTo) = (words, upTo) }

        /* Whether every one there is by now was asked about. The times are the server's, all written alike to the microsecond. */
        fileprivate func covers(_ now: StorageBreakdown) -> Bool {
            guard let upTo, case .said(let last) = now.removableUpTo else { return false }
            return last <= upTo
        }
    }

    /*
     * The question's words. A server that can't tell all of it has only the least it is. `shown` is the figure beside it, which leaves
     * out those of files in the Trash where the server counts them with the Trash.
     */
    static func asks(_ removable: StorageBreakdown.Removable, shown: Int64) -> String {
        let what = removable.bytes == 0 ? "every earlier version" : "\(removable.all ? "" : "at least ")\(formatSpace(removable.bytes))"
        let binned = !removable.all || removable.bytes > shown
        return "This deletes \(what)\(binned ? ", including from files in the Trash," : "") and can’t be undone."
    }

    public enum Removed: Sendable {
        /* `count`: as many as were answered for. */
        case all(count: Int)
        /* Some are still there. `bytes`: how much, once part of it went; nil where that isn't known, or newer ones are among them. `why`: nil where the server just took no more. */
        case left(bytes: Int64?, why: (any Error)?)
        /* The last answer was lost, and what is there now doesn't tell whether those asked about are gone. */
        case unknown
        /* The session it began in is over: nothing more was sent, and nobody is told. */
        case over
    }

    /* Whether a batch that failed so may have gone all the same: no answer by the app's one rule (`FamilySync.transient`), or one that doesn't read. */
    static func mayHaveLanded(_ error: any Error) -> Bool {
        // Neither of these was sent.
        if error is CatchingUp { return false }
        if case DriveAPIError.server(DriveAPIError.own, _) = error { return false }
        return error is DecodingError || FamilySync.transient(error)
    }

    /*
     * Every earlier version there was as `asked` was read, a batch at a time until none is left or none moves. Each batch goes only up
     * to then, so what somebody saves over after the question stays. `batch` is nil once the session ended. After a failure the
     * figures say what is left: the last batch may have landed and lost its answer. It isn't sent again. Where one there now was
     * replaced after `asked` was read, or no time is told, it may be all that is left.
     */
    @MainActor public static func remove(_ asked: Asked, stands: () -> Bool, batch: (_ upTo: String?) async throws -> EmptyTrashResult?,
                                         figures: () async throws -> StorageBreakdown?) async -> Removed {
        var gone = 0
        var why: (any Error)?
        var lost = false
        do {
            while true {
                guard stands(), let step = try await batch(asked.upTo) else { return .over }
                gone += step.purged
                // A server that doesn't say `removable` leaves those of files in the Trash out of what remains: none is left once it takes none.
                if step.removable == 0 || (step.purged == 0 && step.left == 0) { return stands() ? .all(count: gone) : .over }
                if step.purged == 0 { break }
            }
        } catch {
            why = error
            lost = mayHaveLanded(error)
        }
        guard stands() else { return .over }
        let now = try? await figures()
        let left = now?.removable
        guard stands() else { return .over }
        if left?.any == false { return .all(count: gone) }
        let theirs = now.map { asked.covers($0) } == true
        if lost, !theirs { return .unknown }
        return .left(bytes: gone > 0 && theirs ? left.flatMap { $0.bytes > 0 ? $0.bytes : nil } : nil, why: why)
    }
}

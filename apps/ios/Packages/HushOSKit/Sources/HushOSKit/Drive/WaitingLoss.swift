import Foundation
import HushOSCore

/*
 * What came through links, anybody's, and hasn't been added: it goes with the folder its link is on. Asked of the server before each
 * question that would delete such a folder, and sent back with the answer: with more there by then nothing is deleted, and the
 * question is asked again with the number there is. The web's lib/drive/waiting-loss.ts and Android's WaitingLoss.kt do the same.
 */
public enum WaitingLoss: Equatable, Sendable {
    /* Link by link, as every request of the deletion sends it. */
    case known([WaitingTold])
    /* From more links than one deletion can name. */
    case many
    case failed

    /* The most links one deletion can name: over it the server refuses the list. */
    public static let most = 500
    public static let nothing = WaitingLoss.known([])
    public static func of(_ told: [WaitingTold]) -> WaitingLoss { told.count > most ? .many : .known(told) }

    public var isKnown: Bool { if case .known = self { true } else { false } }
    /* What the question says, for its requests: nothing told where it isn't known, which the server then refuses where something waits. */
    public var told: [WaitingTold] { if case .known(let told) = self { told } else { [] } }

    /* Beside what else the question says. `families`: a family's folders go too, each of which can be deleted on its own. `again`: it is asked again. */
    public func words(after again: AskedAgain? = nil, families: Bool = false) -> String? {
        let parts: [String?]
        switch self {
        case .failed: parts = [AddLinkWords.unchecked]
        case .many: parts = [AddLinkWords.fromTooMany(families: families)]
        case .known(let told):
            let lost = AddLinkWords.lost(told.fileCount)
            parts = [lost, lost != nil && again?.since == true ? AddLinkWords.moreCame : nil]
        }
        // Whatever is known of the rest: what went can't be undone.
        let said = (parts + [AddLinkWords.went(again?.gone ?? 0)]).compactMap(\.self)
        return said.isEmpty ? nil : said.joined(separator: " ")
    }
}

/*
 * Why a question is asked again: what the server refused its last answer for. `since`: whether that one had said a number, which is no
 * longer right; `gone`: how many items were deleted before the refusal.
 */
public struct AskedAgain: Equatable, Sendable {
    public let refusal: FilesWaiting
    public let since: Bool
    public let gone: Int

    public init(_ refusal: FilesWaiting, told: [WaitingTold], gone: Int = 0) { (self.refusal, since, self.gone) = (refusal, told.fileCount > 0, gone) }
}

/* The same in a sheet that stays open: nil until known, and read again with each of its `tries`. */
public struct AskedLoss: Equatable, Sendable {
    public private(set) var loss: WaitingLoss?
    public private(set) var before: AskedAgain?
    public private(set) var tries = 0

    public init() {}

    public var told: [WaitingTold] { loss?.told ?? [] }
    /* Asked again, the links go off first: nobody who goes on sending can hold it up. Only then, and only once that was said. */
    public var endsLinks: Bool { before != nil && loss?.isKnown == true }

    public mutating func read(_ loss: WaitingLoss, try turn: Int) { if turn == tries { self.loss = loss } }
    public mutating func again() { (loss, tries) = (nil, tries + 1) }
    public mutating func refused(_ refusal: FilesWaiting) {
        before = AskedAgain(refusal, told: told)
        (loss, tries) = (.of(refusal.waiting), tries + 1)
    }
}

/* What keeps folders in a Trash, as it was asked when that was last read. Without an answer no row says anything. */
public struct TrashWaits: Sendable {
    private var counts: [WaitingCount] = []
    /* Whether the server has such links, once known: where it has none, nothing stays longer than it says. */
    public private(set) var offered: Bool?
    private var reads = 0

    public init() {}

    public mutating func begin() -> Int {
        reads += 1
        return reads
    }

    /* `counts`: nil where the server has no such links. */
    public mutating func read(_ counts: [WaitingCount]?, _ turn: Int) {
        guard turn == reads else { return }
        (self.counts, offered) = (counts ?? [], counts != nil)
    }

    public mutating func unanswered(_ turn: Int) { if turn == reads { counts = [] } }

    /* How many files sent through links keep this folder in the Trash. */
    public func files(in row: TrashRow) -> Int {
        guard row.mayDelete, row.item.isFolder else { return 0 }
        let (drive, ids) = (row.item.node.workspaceId.lowercased(), Set([row.id.lowercased()]))
        return counts.filter { $0.workspaceId.lowercased() == drive && $0.goesWith(ids) }.reduce(0) { $0 + $1.files }
    }
}

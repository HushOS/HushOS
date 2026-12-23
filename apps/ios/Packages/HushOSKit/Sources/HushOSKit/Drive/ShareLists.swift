import Foundation

/*
 * Lists of what is shared with this account, as they are asked for. They count in that order, not in the one they are answered
 * in: a list a later one overtook is dropped, its failure too. Each that counts is settled (what an ended share left on this
 * phone goes), whoever asked for it and whether or not they wait, since it stops the settling of the one before.
 */
@MainActor
public final class ShareLists<List: Sendable> {
    private var order = ListingOrder()
    /* The list that counts now, by its number; 0 before the first. */
    public private(set) var seen = 0

    public init() {}

    /*
     * `ask` answers nil when its session ended. `show` draws the list, and `settle` begins once it is drawn: it asks `seen`
     * after each of its own waits. Nil for a list that doesn't count; else its settling, which goes on by itself.
     */
    public func list(_ ask: () async throws -> List?, show: (Int, List) -> Void, settle: @escaping @MainActor (Int, List) async -> Void) async throws -> Task<Void, Never>? {
        let ticket = order.begin()
        let found: List?
        do { found = try await ask() } catch {
            if ticket < seen { return nil }
            throw error
        }
        guard let found, order.admits(ticket, of: "") else { return nil }
        seen = Int(ticket)
        show(seen, found)
        return Task { [seen] in await settle(seen, found) }
    }
}

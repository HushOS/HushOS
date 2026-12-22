import Foundation

/*
 * The transfer queue while the server no longer serves this version of the app (AppUpdate). Every transfer waits where it
 * was: nothing is started, counted against or failed, since a failure deletes a sealed upload's parts, and they may be the
 * only copy of the file. One part landing meanwhile is still taken. The pause is the account's whose transfer was refused:
 * another account, maybe on another server, was refused nothing.
 */
public struct QueuePause: Sendable {
    /* What to tell the person; nil while the queue runs. */
    public private(set) var words: String?
    private var owner: AccountOwner?

    public init() {}

    /* What a transfer's failure means for it: it keeps its place and its files, or the queue goes by the error. */
    public enum Failure: Equatable, Sendable { case waits, goesByError }

    public mutating func failure(_ error: any Error, of owner: AccountOwner?, signedIn: AccountOwner?) -> Failure {
        guard AppUpdate.needed(error) else { return words == nil ? .goesByError : .waits }
        // Answered for an account that has left since: its transfers go with it, and the one here now is asked for itself.
        if let owner, owner == signedIn { (words, self.owner) = (ErrorWords.say(error), owner) }
        return .waits
    }

    /* What follows a part that didn't land. */
    public enum Part: Equatable, Sendable { case waits, signAgain, looks, joins, again(after: TimeInterval), givesUp }

    /* The tries a transfer's parts have between them. */
    static let limit = 30

    /*
     * `failures`: this transfer's since a part last landed, this one counted. `looking`, for an upload's part: whether some
     * part of it waits for a new address already. The store answers 404 to a part of an upload the server may have closed,
     * which only the server says, asked for new addresses: one look serves every part missed until then, so a swept upload's
     * many parts don't use up the tries before it is asked.
     */
    public func part(status: Int, failures: Int, looking: Bool? = nil) -> Part {
        if words != nil { return .waits }
        // An address that ran out is signed again, as often as that happens.
        if status == 403 { return .signAgain }
        if status == 404, looking == true { return .joins }
        if failures > Self.limit { return .givesUp }
        return status == 404 && looking == false ? .looks : .again(after: Resumable.delay(attempt: min(failures, 7)))
    }

    /* Before a pass: a pause of an account that isn't the one signed in any more is over. */
    public mutating func end(unlessOf signedIn: AccountOwner?) { if owner != signedIn { end() } }

    public mutating func end() { (words, owner) = (nil, nil) }
}

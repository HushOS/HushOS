import Foundation

/*
 * The session something for the queue began in. Copying what was picked can outlast it: a photo comes down from iCloud, a
 * folder out of another app. The files were its account's, so once it has ended they go nowhere and leave the phone, whoever
 * signs in next, the same person included. It ends where the queue is cleared (`BackgroundTransfers.cancelAll`: a sign-out,
 * this phone removed, another account in), never with a session that is only suspended or a changed password: what the queue
 * already has waits then, and so does this.
 */
@MainActor
public final class QueueSession {
    /* Whose the files are, whoever is signed in by the time they are ready. */
    public let owner: AccountOwner
    public private(set) var stands = true

    public init(owner: AccountOwner) { self.owner = owner }

    public func end() { stands = false }

    /* The one `owner`'s drive gives the queue its files in: `current` while it stands and is theirs. Anybody else's ends. */
    public static func of(_ owner: AccountOwner, after current: QueueSession?) -> QueueSession {
        if let current, current.stands, current.owner == owner { return current }
        current?.end()
        return QueueSession(owner: owner)
    }

    /* Whether the upload goes on with the copies made for it. When not, they are removed. */
    public func keeps(_ copies: [URL]) -> Bool {
        if stands { return true }
        for copy in copies { try? FileManager.default.removeItem(at: copy) }
        return false
    }
}

/* An upload queued by an app before 2.0 (`Vault.ownsOlderUpload`). */
enum OlderUpload {
    /*
     * Whether the name is one Take photo or Scan document gave. A picture out of Photos ends in `.jpeg`, never `.jpg`; a scan
     * saved to Files keeps its name, and anybody can pick it there.
     */
    static func madeHere(_ name: String) -> Bool {
        name.wholeMatch(of: #/\d{4}-\d{2}-\d{2}-[0-9A-F]{6}\.jpg/#) != nil
            || name.wholeMatch(of: #/Scan \d{4}-\d{2}-\d{2} \d{2}\.\d{2}\.\d{2}\.pdf/#) != nil
    }
}

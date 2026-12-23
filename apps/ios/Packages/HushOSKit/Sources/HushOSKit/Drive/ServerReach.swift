/*
 * Whether the server is out of reach, as the offline line says it. What was said later stands: a sync that ends late, behind
 * its other work, takes back no "offline" said after its answer came.
 */
public struct ServerReach: Sendable {
    public private(set) var offline = false
    /* How often the server was found out of reach; an answer is as old as the count it came at. */
    public private(set) var losses = 0

    public init() {}

    public mutating func say(offline: Bool) {
        self.offline = offline
        if offline { losses += 1 }
    }

    /* An answer that came when `losses` was the count. */
    public mutating func answered(at losses: Int) {
        if losses == self.losses { offline = false }
    }
}

import Foundation

/*
 * Since when the server has refused the own drive, for what the Files app and Finder show of it. A fault at the server can
 * refuse every request for a moment, and asked again at once it says the same, so a refusal counts for them only once it has
 * stood for a minute, with nothing served in between. On disk, in the group's `local` folder: the app and the extension hear
 * the server by turns, and the system stops the extension between two questions. What this app draws goes at once (`Vault.askingDrive`).
 */
public final class DriveRefusal: @unchecked Sendable {
    /* Among the account's files (AccountStore.accountFiles): it goes with a sign-out. */
    static let path = "local/drive-refused.json"
    public static let shared = DriveRefusal(file: Unbacked.group.appendingPathComponent(path))

    private struct Record: Codable {
        let owner: AccountOwner
        let since: Date
    }

    private let file: URL
    private let pause: TimeInterval
    private let now: @Sendable () -> Date
    private let lock = NSLock()
    private var waiting = false

    init(file: URL, pause: TimeInterval = 60, now: @escaping @Sendable () -> Date = { Date() }) {
        self.file = file
        self.pause = pause
        self.now = now
    }

    private func since(_ owner: AccountOwner) -> Date? {
        guard let data = try? Data(contentsOf: file), let record = try? JSONDecoder().decode(Record.self, from: data), record.owner == owner else { return nil }
        // A clock set back since: counted from now, or it would stand for as long as the clock was ahead.
        return record.since <= now() ? record.since : nil
    }

    /* The server refused `owner`'s drive: noted, unless it was refused already. */
    func heard(_ owner: AccountOwner) {
        lock.withLock {
            guard since(owner) == nil, let data = try? JSONEncoder().encode(Record(owner: owner, since: now())) else { return }
            try? FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
            try? data.write(to: file, options: .atomic)
        }
    }

    /* Whether `owner`'s drive was refused and not served since. */
    func noted(_ owner: AccountOwner) -> Bool {
        lock.withLock { since(owner) != nil }
    }

    /* The server served `owner`'s drive; whether it was refused until now. */
    func served(_ owner: AccountOwner) -> Bool {
        lock.withLock {
            guard FileManager.default.fileExists(atPath: file.path), since(owner) != nil else { return false }
            return (try? FileManager.default.removeItem(at: file)) != nil
        }
    }

    /* Whether the refusal has stood long enough to be asked about once more. */
    func stands(_ owner: AccountOwner) -> Bool {
        lock.withLock { since(owner).map { now().timeIntervalSince($0) >= pause } ?? false }
    }

    /*
     * `owner`'s drive was refused: `letGo` runs once that has stood, and again every so often for as long as it says `stays`.
     * Served meanwhile, it is over; refused anew after that, it has to stand anew. One wait at a time in this process.
     */
    func whileItStands(_ owner: AccountOwner, again: TimeInterval = 120, _ letGo: @escaping @Sendable () async -> FilesDomain.LetGo) async {
        heard(owner)
        guard lock.withLock({ defer { waiting = true }; return !waiting }) else { return }
        // With the end of the wait in one step: a refusal heard next begins another.
        func left() -> TimeInterval? {
            lock.withLock {
                guard let since = since(owner) else { waiting = false; return nil }
                return max(0, pause - now().timeIntervalSince(since))
            }
        }
        while let left = left() {
            // A little longer, as the wait and the date are two clocks.
            if left > 0 { try? await Task.sleep(for: .seconds(left + min(1, pause / 10))); continue }
            guard await letGo() == .stays else { break }
            try? await Task.sleep(for: .seconds(again))
        }
        lock.withLock { waiting = false }
    }
}

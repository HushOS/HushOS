import Foundation

/*
 * Whether this account can still sign for a family, the one answer the app's own stop and the family page's menu go by.
 * `held`: it holds a key its entry on the member list names, its earlier identities included. `none`: it holds none (it
 * started over). `unknown`: this phone hasn't checked the family yet, or got no answer.
 */
public enum OwnKeys: Sendable { case held, none, unknown }

/* What "I'm here" asks of the session's families (FamilySync). */
protocol HereFamilies: Actor {
    nonisolated var userId: String { get }
    var newestList: NewestList.List? { get }
    func ownKeys(_ groupId: String) async -> OwnKeys
    /* Route 32, false when none ran; from its answer on, no list asked for before says anything. */
    @discardableResult func stopTakeover(_ groupId: String) async throws -> Bool
    /* News of a take-over: no list asked for before says anything any more. */
    func outdateLists()
}

/*
 * "I'm here" (docs/groups-design.md 3.7): somebody who manages a family opened HushOS or came back to it while the family's
 * stand-in is taking over, and that ends it. Only what a person does is an opening: HushOS came to the front from the
 * background unlocked, was unlocked by hand, was signed in to by hand, or a notice was tapped. Control Center, a call, a push
 * that arrives, the extensions and all work in the background are none. Android's Here.kt is the same, and the web's here.ts.
 *
 * An act is noted when it happens, for the account signed in then, since the drive may open seconds later. Were that another
 * account's by then, it says nothing.
 *
 * It goes by the newest list of families, whoever read it (NewestList). The app asks for one as it comes to the front and each
 * minute, so nothing is asked for here, and no timer starts anything: a stop that failed goes again with the next new list or
 * family check, then at the next opening. Nothing says a stop is done before the server did.
 */
@MainActor
public final class Here {
    /*
     * How long an opening holds while the app stays in front: somebody whose connection came minutes later was here. The first
     * list after it settles which take-overs it is about; one asked for later isn't stopped by it.
     */
    static let holds: Duration = .seconds(10 * 60)
    /* One this old that names one is acted on: ending one that no longer runs is nothing. */
    static let fresh: Duration = .seconds(5 * 60)

    private final class Opening {
        let at: ContinuousClock.Instant
        let userId: String
        /* The families it still has to say it in, by the first list it met. */
        var about: Set<String>?
        init(at: ContinuousClock.Instant, userId: String) { self.at = at; self.userId = userId }
    }

    /* In front, unlocked, and nothing over it: asked again after every wait. */
    private let present: @MainActor () -> Bool
    private let now: () -> ContinuousClock.Instant
    private var opening: Opening?
    /* Never held: a session that ended takes its vault and keys with it. */
    private weak var families: (any HereFamilies)?
    /* A take-over was stopped, or there is news of one: the list and the family are read again, and say themselves what is so. */
    private var readAgain: @MainActor (String) -> Void = { _ in }
    /* A stop met a session that is over, which ends as after any other request. */
    private var lost: @MainActor (Error) -> Void = { _ in }
    private var looking: Task<Void, Never>?
    private var again = false

    public init(present: @escaping @MainActor () -> Bool, now: @escaping () -> ContinuousClock.Instant = { .now }) {
        self.present = present
        self.now = now
    }

    /* A person opened HushOS or came back to it, signed in as `userId`; without one it is no opening. */
    public func opened(as userId: String?) {
        opening = userId.map { Opening(at: now(), userId: $0.lowercased()) }
        look()
    }

    /* Away from the screen, locked, or the session ended. */
    public func ended() { opening = nil }

    /* The session's families, once its drive is open. */
    public func attach(_ families: FamilySync, lost: @escaping @MainActor (Error) -> Void, readAgain: @escaping @MainActor (String) -> Void) {
        follow(families, lost: lost, readAgain: readAgain)
    }

    func follow(_ families: any HereFamilies, lost: @escaping @MainActor (Error) -> Void, readAgain: @escaping @MainActor (String) -> Void) {
        self.families = families
        self.readAgain = readAgain
        self.lost = lost
        if let opening, opening.userId != families.userId.lowercased() { self.opening = nil }
        look()
    }

    /* That session's drive closed. */
    public func detach(_ families: FamilySync) {
        guard self.families === families else { return }
        self.families = nil
        readAgain = { _ in }
        lost = { _ in }
    }

    /*
     * A notice about a family's take-over came with HushOS in front, or was tapped: what was listed before says nothing of it.
     * One the extension showed while HushOS was away is never heard of here: coming back asks for the list anew by itself.
     */
    public func news(of groupId: String) {
        guard let families else { return }
        Task {
            await families.outdateLists()
            if self.families === families { readAgain(groupId) }
        }
    }

    /* A new list of families came, or a family was checked. */
    public func look() {
        again = true
        guard looking == nil else { return }
        looking = Task {
            while again {
                again = false
                await once()
            }
            looking = nil
        }
    }

    /* For tests: what runs is through. */
    func settled() async { await looking?.value }

    /* The account too: an act may be noted while the last account's families are still read. */
    private func stands(_ mine: Opening, _ of: any HereFamilies) -> Bool {
        guard mine === opening, families === of, mine.userId == of.userId.lowercased(), present() else { return false }
        return now() - mine.at <= Self.holds
    }

    private func once() async {
        guard let mine = opening, let families, stands(mine, families) else { return }
        guard let named = Self.takenOver(await families.newestList, mine.at, mine.userId), stands(mine, families) else { return }
        // Those a newer list no longer names have ended.
        mine.about = mine.about.map { $0.intersection(named) } ?? named
        for groupId in mine.about ?? [] {
            let keys = await families.ownKeys(groupId)
            guard stands(mine, families) else { return }
            switch keys {
            case .unknown: continue
            case .none: break
            case .held:
                do { try await families.stopTakeover(groupId) } catch {
                    if endsSession(error), self.families === families { lost(error) }
                    continue
                }
                // Answered: whatever became of the opening since, the family is read again in the session that asked.
                if self.families === families { readAgain(groupId) }
            }
            mine.about?.remove(groupId)
        }
        if mine.about?.isEmpty == true, opening === mine { opening = nil }
    }

    /*
     * What the newest list says for an opening at `at`: the families somebody else is taking over, or nothing yet. One that
     * names none settles it only if it was asked for since: one could have begun after an earlier one.
     */
    static func takenOver(_ list: NewestList.List?, _ at: ContinuousClock.Instant, _ me: String) -> Set<String>? {
        guard let list else { return nil }
        let named = list.groups.filter { family in
            family.state == "active" && family.roles.contains("members") && family.takeover.map { $0.userId.lowercased() != me } == true
        }
        return at - list.ask.at <= (named.isEmpty ? .zero : fresh) ? Set(named.map(\.id)) : nil
    }
}

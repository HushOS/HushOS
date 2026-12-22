import Testing
@testable import HushOSKit

/*
 * Whose role change runs on the family page (RoleChanges), across a session reset. Codex #285, 2:
 * the same account's session adopted in place resets the families; a change begun before it must
 * not keep the menus disabled, and its late end must not clear the next session's change.
 */
@Suite struct RoleChangesTests {
    /* Fails if a reset leaves the last session's change running: the menus stay disabled for good. */
    @Test func aResetLetsTheNextSessionChangeRoles() {
        var changes = RoleChanges()
        let before = changes.begin("A")
        #expect(before != nil)
        #expect(changes.begin("B") == nil, "two changes at once")
        changes.reset()
        #expect(changes.busy == nil)
        #expect(changes.begin("B") != nil, "the next session's change couldn't begin")
    }

    /* Fails if the ended session's late answer clears the change the next session began. */
    @Test func aLateEndOfTheLastSessionLeavesTheNextOnesChangeRunning() throws {
        var changes = RoleChanges()
        let began = changes.begin("A")
        let old = try #require(began)
        changes.reset()
        let again = changes.begin("A")
        let next = try #require(again)
        changes.end(old)
        #expect(changes.busy == "a", "an ended session's answer cleared the next session's change")
        changes.end(next)
        #expect(changes.busy == nil)
    }

    /*
     * Whatever a removal came to, a lost session or plans to confirm among them, its sheet can be closed and what it offers
     * begins at once, while the family is still read again behind it; that read's end leaves the new press running. Fails if
     * the sheet stays running for good after a 401, or its buttons do nothing until a slow refresh is over.
     */
    @Test(arguments: [RemovalEnd.failed("You were signed out. Sign in again, then retry."), .held(by: nil, targetManages: true),
                      .endsLapsed([], KeptRemoval(FamilyMember(userId: "a", roles: [], since: 3), first: "Grace", endsLapsed: [], demote: false))])
    func whatARemovalOffersCanBeginAtOnce(end: RemovalEnd) throws {
        var (changes, run) = (RoleChanges(), RemovalRun())
        let began = changes.begin("A")
        let token = try #require(began)
        run.begin(demote: false)
        #expect(run.running)
        run.ended(end, who: "Grace", family: "Lindqvist family", token, in: &changes)
        #expect(!run.running)
        run.reached(.remove)
        #expect(!run.running, "a late step covered what it came to")
        let again = changes.begin("A")
        #expect(again != nil, "what the sheet offers did nothing")
        changes.end(token)
        #expect(changes.busy == "a", "the first press's late end ended the second")
    }
}

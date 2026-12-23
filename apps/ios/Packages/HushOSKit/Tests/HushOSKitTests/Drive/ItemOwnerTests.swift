import Testing
@testable import HushOSKit

/* Whose item a screen may say it is: Info and the viewer read "Only you" from `.own`, so it is never a guess. */
@Suite struct ItemOwnerTests {
    private static let mine = "7F6CD1A5-82E6-8A59-ACC7-9748BC1CF6E8"
    private static let ada = "7c330e31-607c-8d30-a304-9ce7e543f542"

    /* An app opened straight on Shared: Ada's file came through her share, and this account's own workspace isn't loaded. */
    @Test func someoneElsesFileIsTheirsBeforeOnesOwnWorkspaceLoads() {
        #expect(ItemOwner.of(workspace: Self.ada, family: false, own: nil, received: [Self.ada.uppercased()]) == .shared)
    }

    /* Neither known: not one's own (it would say "Only you"), and not somebody's share either (it may be one's own). */
    @Test func nothingIsSaidWhileNeitherIsKnown() {
        #expect(ItemOwner.of(workspace: Self.ada, family: false, own: nil, received: []) == .unknown)
        #expect(ItemOwner.of(workspace: Self.mine, family: false, own: nil, received: [Self.ada]) == .unknown)
    }

    /* Ids arrive in either case; and a share a server names in one's own workspace never makes one's own files somebody's. */
    @Test func onesOwnIsOnesOwnOnceKnown() {
        #expect(ItemOwner.of(workspace: Self.mine.lowercased(), family: false, own: Self.mine, received: [Self.mine]) == .own)
        #expect(ItemOwner.of(workspace: Self.ada, family: false, own: Self.mine, received: []) == .shared)
    }

    @Test func aFamilysIsTheFamilysWhateverElseIsKnown() {
        #expect(ItemOwner.of(workspace: Self.ada, family: true, own: nil, received: [Self.ada]) == .family)
    }
}

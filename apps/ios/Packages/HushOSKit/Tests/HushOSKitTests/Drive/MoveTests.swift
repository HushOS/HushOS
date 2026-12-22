import Foundation
import Testing
@testable import HushOSKit

/*
 * A move must take the item out of the folder it left at once, not after the change feed:
 * the source folder kept listing moved files until the catalogue was rebuilt. A move the
 * server refuses must leave both folders as they were.
 */
extension OnFakeDrive {
@Suite struct MoveTests {
    private func readyVault(_ server: FakeDrive) async throws -> Vault {
        FakeDrive.current = server
        let vault = Vault(api: DriveAPI(session: server.session, configuration: FakeDrive.configuration), session: server.session, account: CopyEpoch())
        await vault.adopt(workspace: WorkspaceView(workspaceId: server.workspace, changeSeq: nil, grant: nil, root: server.nodes[server.root]), key: server.workspaceKey)
        _ = try await vault.listChildren(of: server.root)
        _ = try await vault.listChildren(of: server.a)
        _ = try await vault.listChildren(of: server.b)
        await vault.markCatalogueReady()
        return vault
    }

    @Test func aMovedFileLeavesItsOldFolderAndShowsInTheNewOneBeforeAnySync() async throws {
        let server = try FakeDrive()
        let vault = try await readyVault(server)
        #expect(await vault.catalogueChildren(of: server.b)?.map(\.id) == [server.g])

        _ = try await vault.move(server.g, to: server.a)

        #expect(server.nodes[server.g]?.parentId == server.a)
        #expect(await vault.catalogueChildren(of: server.b)?.map(\.id) == [])
        #expect(Set(await vault.catalogueChildren(of: server.a)?.map(\.id) ?? []) == [server.f, server.g])
        // And back again (Undo): the same item, in the folder it came from, nowhere else.
        _ = try await vault.move(server.g, to: server.b)
        #expect(await vault.catalogueChildren(of: server.b)?.map(\.id) == [server.g])
        #expect(await vault.catalogueChildren(of: server.a)?.map(\.id) == [server.f])
    }

    @Test func aRefusedMoveLeavesBothFoldersAsTheyWere() async throws {
        let server = try FakeDrive()
        let vault = try await readyVault(server)
        server.failMoves = true

        await #expect(throws: (any Error).self) { _ = try await vault.move(server.g, to: server.a) }

        #expect(await vault.catalogueChildren(of: server.b)?.map(\.id) == [server.g])
        #expect(await vault.catalogueChildren(of: server.a)?.map(\.id) == [server.f])
        #expect(await vault.item(server.g)?.node.parentId == server.b)
    }

    // MARK: A key change on another device since the item was read (`FakeDrive.record` reads as a device that never saw the old key)

    /*
     * The file got a new key on another device after this phone listed it. Its old key under the new folder would replace the
     * envelope of the one it has now, and no device could open it again: the server refuses it by the epoch named, and the move
     * goes with the new key. Fails if the epoch is left out, or is the folder's and not the file's.
     */
    @Test func aMoveAfterAKeyChangeElsewhereGoesUnderTheNewKey() async throws {
        let server = try FakeDrive()
        let vault = try await readyVault(server)
        try server.locked { try server.rekeyHeld(server.g) }

        _ = try await vault.move(server.g, to: server.a)

        #expect(server.wrapsNamed == [1, 2])
        #expect(server.nodes[server.g]?.parentId == server.a)
        #expect(try server.record(server.g) == "g.txt")
    }

    /* The folder it goes to got the new key: the same, named by the folder's epoch. Fails if a refused move isn't looked up again. */
    @Test func aMoveIntoAFolderReKeyedElsewhereGoesUnderItsNewKey() async throws {
        let server = try FakeDrive()
        let vault = try await readyVault(server)
        try server.locked { try server.rekeyHeld(server.a) }

        _ = try await vault.move(server.g, to: server.a)

        #expect(server.nodes[server.g]?.parentKeyEpoch == 2)
        #expect(try server.record(server.g) == "g.txt")
    }

    /*
     * The same for a restore to the top folder, from a row the Trash listed before the key change: refused, nothing written,
     * and once the Trash is read again the same row goes back under the new key (the banner's Try again holds the old row).
     * Fails if the epoch is left out or is the top folder's, or if Try again sends the old row's for ever.
     */
    @Test func aRestoreToTheTopAfterAKeyChangeElsewhereIsRefusedThenGoesUnderTheNewKey() async throws {
        let server = try FakeDrive()
        let vault = try await readyVault(server)
        let listed = try #require(await vault.item(server.g))
        try await vault.trash(server.g)
        try await vault.trash(server.b)
        try server.locked { try server.rekeyHeld(server.g) }

        await #expect(throws: DriveAPIError.self) { _ = try await vault.restore(listed, parentTrashed: true) }
        #expect(server.nodes[server.g]?.trashedAt != nil)
        #expect(try server.record(server.g) == "g.txt")

        _ = try await vault.open(try #require(server.nodes[server.g]))
        _ = try await vault.restore(listed, parentTrashed: true)
        #expect(server.wrapsNamed == [1, 2])
        #expect(server.nodes[server.g]?.parentId == server.root)
        #expect(try server.record(server.g) == "g.txt")
    }

    /*
     * A restore in place wraps nothing, and its answer is the row as it is now: re-keyed while it was in the Trash. Fails if
     * the key this phone held is kept as that row's, so the next move wraps it and names the new epoch, which the server takes.
     */
    @Test func aWritesAnswerNeverMakesAnOldKeyTheRowsOwn() async throws {
        let server = try FakeDrive()
        let vault = try await readyVault(server)
        let listed = try #require(await vault.item(server.g))
        try await vault.trash(server.g)
        try server.locked { try server.rekeyHeld(server.g) }
        _ = try await vault.restore(listed, parentTrashed: false)

        _ = try await vault.move(server.g, to: server.a)

        #expect(server.nodes[server.g]?.parentId == server.a)
        #expect(try server.record(server.g) == "g.txt")
    }

    /*
     * However a row and a key that isn't its own came to be held together, the item's or the folder's, nothing is wrapped with
     * them. Fails if the epoch sent is taken from the row without looking at the key.
     */
    @Test(arguments: ["the item", "the folder"]) func aKeyThatIsntItsRowsIsNeverWrapped(_ which: String) async throws {
        let server = try FakeDrive()
        let vault = try await readyVault(server)
        let id = which == "the item" ? server.g : server.a
        let old = try #require(await vault.nodeKey(id))
        try server.locked { try server.rekeyHeld(id) }
        _ = try await vault.lookAgain(server.root, in: server.workspace)
        _ = try await vault.lookAgain(server.b, in: server.workspace)
        let row = try #require(await vault.item(id))
        #expect(row.node.keyEpoch == 2)
        await vault.holdUnchecked(row, key: old)

        await #expect(throws: DriveAPIError.self) { _ = try await vault.move(server.g, to: server.a) }

        #expect(server.wrapsNamed.isEmpty)
        #expect(server.nodes[server.g]?.parentId == server.b)
        #expect(try server.record(server.g) == "g.txt")
    }
}
}

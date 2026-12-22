import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

/*
 * A received share names its own node id and workspace, and the server picks both. Before
 * the caches were keyed by workspace, a share whose node id was one of the account's own
 * folders replaced that folder's key, and the next upload into it was sealed under a key the
 * server held. These hold the caches to: own keys are never replaced or answered for by a
 * received one, and a share into the account's own drive is refused before anything opens.
 */
struct NodeCacheTests {
    let session = SharedKeychain.Session(origin: "https://drive.test", token: "token", userId: UUID().uuidString.lowercased())
    let own = UUID().uuidString.lowercased()
    let foreign = UUID().uuidString.lowercased()
    // Node ids as the server serves them: lowercase UUIDs, the only ids the core seals under.
    let rootId = UUID().uuidString.lowercased()
    let childId = UUID().uuidString.lowercased()
    let plantedId = UUID().uuidString.lowercased()
    let theirsId = UUID().uuidString.lowercased()
    let newerId = UUID().uuidString.lowercased()
    let currentId = UUID().uuidString.lowercased()

    func sealed(_ id: String, workspace: String, parent: String?, parentKey: Data, key: Data, suite: Int? = nil) throws -> NodeView {
        let ctx = NodeKeyContext(workspaceId: workspace, nodeId: id, parentId: parent ?? workspace, parentKeyEpoch: 1, keyEpoch: 1)
        let metadata = try metadataSeal(ctx: MetadataContext(workspaceId: workspace, nodeId: id, metadataVersion: 1), nodeKey: key,
                                        metadata: NodeMetadata(name: id, mime: nil, size: nil, modified: nil, attributes: [:]))
        return NodeView(id: id, workspaceId: workspace, parentId: parent, kind: "folder", keyEpoch: 1, parentKeyEpoch: 1,
                        keyEnvelope: base64urlEncode(bytes: try nodeWrap(ctx: ctx, parentKey: parentKey, nodeKey: key)),
                        metadataVersion: 1, metadataEnvelope: base64urlEncode(bytes: metadata), currentVersion: nil,
                        trashedAt: nil, changeSeq: 1, createdAt: nil, updatedAt: nil, envelopeSuite: suite)
    }

    func received(workspace: String, node: NodeView) -> SharedWithMeView {
        SharedWithMeView(id: "share-1", workspaceId: workspace, role: "editor", keyEpoch: 1, shareEnvelope: "", prevShareEnvelope: nil,
                         prevKeyEpoch: nil, createdAt: "", granter: .init(id: "eve", name: "Eve", email: "eve@example.com", encryptionPublicKey: ""),
                         node: node)
    }

    /* A vault holding the own top folder `root`, opened under the workspace key. */
    func vault() async throws -> (Vault, root: NodeView, rootKey: Data) {
        let vault = Vault(api: DriveAPI(session: session), session: session, account: CopyEpoch())
        let workspaceKey = try randomBytes(length: 32)
        let rootKey = try randomBytes(length: 32)
        let root = try sealed(rootId, workspace: own, parent: nil, parentKey: workspaceKey, key: rootKey)
        await vault.adopt(workspace: WorkspaceView(workspaceId: own, changeSeq: nil, grant: nil, root: root), key: workspaceKey)
        try await vault.open(root)
        return (vault, root, rootKey)
    }

    @Test func aReceivedKeyUnderAnOwnNodesIdNeitherReplacesNorAnswersForIt() async throws {
        let (vault, _, rootKey) = try await vault()
        let serverKey = try randomBytes(length: 32)
        // The server's share: same id as the own top folder, in a workspace it controls.
        let fake = try sealed(rootId, workspace: foreign, parent: nil, parentKey: serverKey, key: serverKey)
        _ = try await vault.adopt(fake, nodeKey: serverKey, metadata: NodeMetadata(name: "Drive", mime: nil, size: nil, modified: nil, attributes: [:]), in: foreign)

        #expect(await vault.nodeKey(rootId) == rootKey)
        #expect(await vault.item(rootId)?.node.workspaceId == own)

        // A child of the own folder opens under the own key, and one wrapped under the server's key does not.
        let child = try sealed(childId, workspace: own, parent: rootId, parentKey: rootKey, key: try randomBytes(length: 32))
        #expect(try await vault.open(child).node.workspaceId == own)
        let planted = try sealed(plantedId, workspace: own, parent: rootId, parentKey: serverKey, key: try randomBytes(length: 32))
        await #expect(throws: CoreError.self) { try await vault.open(planted) }
    }

    /* A folder of Maya's shared with this account while its keys are changing: at epoch 2, its key before at epoch 1. */
    private struct Rekeying {
        let workspace: String
        let rootId: String
        let grantee: String
        let maya: FamilyPerson
        let me: FamilyPerson
        let oldKey: Data
        let newKey: Data

        func wrap(_ id: String, under parent: String, _ parentKey: Data, _ parentEpoch: UInt64, _ key: Data, _ epoch: UInt64) throws -> String {
            base64urlEncode(bytes: try nodeWrap(ctx: NodeKeyContext(workspaceId: workspace, nodeId: id, parentId: parent, parentKeyEpoch: parentEpoch, keyEpoch: epoch),
                                                parentKey: parentKey, nodeKey: key))
        }

        func row(_ id: String, parent: String, key: Data, epoch: UInt64, parentEpoch: UInt64, envelope: String) throws -> NodeView {
            let metadata = try metadataSeal(ctx: MetadataContext(workspaceId: workspace, nodeId: id, metadataVersion: 1), nodeKey: key,
                                            metadata: NodeMetadata(name: id, mime: nil, size: nil, modified: nil, attributes: [:]))
            return NodeView(id: id, workspaceId: workspace, parentId: parent, kind: "folder", keyEpoch: epoch, parentKeyEpoch: parentEpoch, keyEnvelope: envelope,
                            metadataVersion: 1, metadataEnvelope: base64urlEncode(bytes: metadata), currentVersion: nil, trashedAt: nil, changeSeq: 1,
                            createdAt: nil, updatedAt: nil)
        }

        /* A child of the shared folder, wrapped under its key at `epoch` (1: not reached by the change; 2: reached). */
        func child(_ id: String, at epoch: UInt64) throws -> NodeView {
            let key = try randomBytes(length: 32)
            return try row(id, parent: rootId, key: key, epoch: epoch, parentEpoch: epoch, envelope: try wrap(id, under: rootId, epoch == 1 ? oldKey : newKey, epoch, key, epoch))
        }

        /* The folder's key sealed to this account at `epoch`, signed by `by`. */
        func envelope(_ key: Data, epoch: UInt64, by signer: FamilyPerson) throws -> String {
            base64urlEncode(bytes: try shareSeal(ctx: ShareContext(workspaceId: workspace, nodeId: rootId, keyEpoch: epoch, granteeUserId: grantee, granterUserId: maya.userId),
                                                 nodeKey: key, granter: signer.keys, granteePublicKey: try base64urlDecode(value: me.keys.encryptionPublicKey),
                                                 granteeKemPublicKey: try base64urlDecode(value: me.keys.kemPublicKey!)))
        }

        func share(previous: String?, epoch: Int = 2, previousEpoch: Int = 1) throws -> SharedWithMeView {
            SharedWithMeView(id: "share-1", workspaceId: workspace, role: "viewer", keyEpoch: epoch, shareEnvelope: try envelope(newKey, epoch: 2, by: maya),
                             prevShareEnvelope: previous, prevKeyEpoch: previous == nil ? nil : previousEpoch, createdAt: "",
                             granter: .init(id: maya.userId, name: "Maya", email: "maya@example.com", encryptionPublicKey: maya.keys.encryptionPublicKey),
                             node: try row(rootId, parent: UUID().uuidString.lowercased(), key: newKey, epoch: 2, parentEpoch: 1, envelope: ""))
        }

        func pinned() throws -> PinnedGranter {
            PinnedGranter(signingPublicKey: try base64urlDecode(value: maya.keys.signingPublicKey), mlDsaPublicKey: try base64urlDecode(value: maya.keys.mlDsaPublicKey!),
                          replacedKeys: false, name: "Maya")
        }
    }

    private func rekeying() async throws -> Rekeying {
        Rekeying(workspace: foreign, rootId: theirsId, grantee: session.userId, maya: try await onLargeStack { try FamilyPerson() }, me: try await onLargeStack { try FamilyPerson() },
                 oldKey: try randomBytes(length: 32), newKey: try randomBytes(length: 32))
    }

    /*
     * A share whose folder is being re-keyed: what the change hasn't reached is still wrapped under the key before, which
     * the share (and a re-keyed folder inside it) carries. Both open meanwhile, beside what it has reached, and the key
     * before goes once the share stops carrying it. Fails if only the new key is kept: everything not reached yet won't
     * open until the change ends.
     */
    @Test func whatAKeyChangeHasNotReachedInAShareStillOpens() async throws {
        let (vault, _, _) = try await vault()
        let r = try await rekeying()
        _ = try await vault.openReceived(try r.share(previous: try r.envelope(r.oldKey, epoch: 1, by: r.maya)), granter: try r.pinned(), identities: [r.me.keys])
        #expect(try await vault.open(try r.child(childId, at: 1)).name == childId, "not reached yet")
        #expect(try await vault.open(try r.child(newerId, at: 2)).name == newerId, "reached")

        // Reached, but what it holds isn't: its own key before is served beside the new one.
        let (oldInner, newInner, deepKey) = (try randomBytes(length: 32), try randomBytes(length: 32), try randomBytes(length: 32))
        var inner = try r.row(currentId, parent: theirsId, key: newInner, epoch: 2, parentEpoch: 2, envelope: try r.wrap(currentId, under: theirsId, r.newKey, 2, newInner, 2))
        inner.prevKeyEnvelope = try r.wrap(currentId, under: theirsId, r.oldKey, 1, oldInner, 1)
        inner.prevKeyEpoch = 1
        inner.prevParentKeyEpoch = 1
        _ = try await vault.open(inner)
        let deep = try r.row(plantedId, parent: currentId, key: deepKey, epoch: 1, parentEpoch: 1, envelope: try r.wrap(plantedId, under: currentId, oldInner, 1, deepKey, 1))
        #expect(try await vault.open(deep).name == plantedId)

        // The change finished: the share carries no key before, and none is kept.
        _ = try await vault.openReceived(try r.share(previous: nil), granter: try r.pinned(), identities: [r.me.keys])
        let late = try r.child(UUID().uuidString.lowercased(), at: 1)
        await #expect(throws: CoreError.self) { try await vault.open(late) }
    }

    /*
     * A key before that is damaged, or signed by anyone but the share's granter, is only left out: the share and what the
     * change has reached open, and nothing opens under that key. Fails if it stops the share, or a stranger's is kept.
     */
    @Test func aBadPreviousEnvelopeLeavesTheShareAndWhatWasReKeyedOpen() async throws {
        let r = try await rekeying()
        let stranger = try await onLargeStack { try FamilyPerson() }
        for previous in [base64urlEncode(bytes: Data(repeating: 7, count: 4565)), "not base64url!", try r.envelope(r.oldKey, epoch: 1, by: stranger)] {
            let (vault, _, _) = try await vault()
            #expect(try await vault.openReceived(try r.share(previous: previous), granter: try r.pinned(), identities: [r.me.keys]).name == theirsId)
            #expect(try await vault.open(try r.child(childId, at: 2)).name == childId)
            let unreached = try r.child(newerId, at: 1)
            await #expect(throws: CoreError.self) { try await vault.open(unreached) }
        }
    }

    /*
     * Epochs below zero: the key before is left out and the share opens, and a share whose own epoch is one is refused.
     * Fails (the app stops) if either is converted.
     */
    @Test func anEpochBelowZeroLeavesOutTheKeyBeforeOrRefusesTheShare() async throws {
        let (vault, _, _) = try await vault()
        let r = try await rekeying()
        let previous = try r.envelope(r.oldKey, epoch: 1, by: r.maya)
        #expect(try await vault.openReceived(try r.share(previous: previous, previousEpoch: -1), granter: try r.pinned(), identities: [r.me.keys]).name == theirsId)
        #expect(try await vault.open(try r.child(childId, at: 2)).name == childId)
        let refused = try r.share(previous: nil, epoch: -1)
        await #expect(throws: ContactError.self) { _ = try await vault.openReceived(refused, granter: try r.pinned(), identities: [r.me.keys]) }
    }

    @Test func aWriteAnsweredForAnotherWorkspaceIsNotCached() async throws {
        let (vault, _, rootKey) = try await vault()
        let serverKey = try randomBytes(length: 32)
        // A reply claiming the own drive for a write made into a received folder: refused, own key kept.
        let reply = try sealed(rootId, workspace: own, parent: nil, parentKey: serverKey, key: serverKey)
        await #expect(throws: DriveAPIError.self) {
            _ = try await vault.adopt(reply, nodeKey: serverKey, metadata: NodeMetadata(name: "x", mime: nil, size: nil, modified: nil, attributes: [:]), in: foreign)
        }
        #expect(await vault.nodeKey(rootId) == rootKey)
    }

    @Test func aShareIntoTheOwnDriveOrNotMatchingItsNodeIsRefusedBeforeOpening() throws {
        let key = try randomBytes(length: 32)
        let ownNode = try sealed(rootId, workspace: own, parent: nil, parentKey: key, key: key)
        #expect(throws: DriveAPIError.self) { try Vault.checkReceived(received(workspace: own, node: ownNode), ownWorkspace: own) }
        // Names another workspace, but its node is the own one.
        #expect(throws: DriveAPIError.self) { try Vault.checkReceived(received(workspace: foreign, node: ownNode), ownWorkspace: own.uppercased()) }
        let theirs = try sealed(theirsId, workspace: foreign, parent: nil, parentKey: key, key: key)
        try Vault.checkReceived(received(workspace: foreign, node: theirs), ownWorkspace: own)
    }

    @Test func aRowSealedInANewerEnvelopeSuiteIsNotOpened() async throws {
        let (vault, _, rootKey) = try await vault()
        let newer = try sealed(newerId, workspace: own, parent: rootId, parentKey: rootKey, key: try randomBytes(length: 32), suite: 2)
        await #expect { try await vault.open(newer) } throws: { error in
            if case DriveAPIError.newerEnvelope = error { true } else { false }
        }
        let current = try sealed(currentId, workspace: own, parent: rootId, parentKey: rootKey, key: try randomBytes(length: 32), suite: 1)
        #expect(try await vault.open(current).id == currentId)
    }
}

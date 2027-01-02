import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

/*
 * A file's earlier versions through a key change of this phone's in its own drive, and after it: opened, judged and restored, by a
 * vault that holds none of the keys the change ended. Through the real Vault, DriveAPI and core against FakeDrive, which keeps
 * past keys as the server does (PastShelf). G is the owner's own file, in B.
 */
extension OnFakeDrive {
@Suite struct PastKeysTests {
    let server: FakeDrive
    let past = PastShelf()
    /* What G's first version is encrypted with, and its key then. */
    let first: Data
    let key: Data

    init() throws {
        server = try FakeDrive()
        server.past = past
        key = try server.serverKeyForTests(server.g)
        past.names[server.nodes[server.g]!.currentVersion!.id] = try PastShelf.Name(keyId: base64urlEncode(bytes: historyKeyId(key: key)), epoch: 1)
        first = try Self.opened(server.nodes[server.g]!.currentVersion!, under: key, in: server)
    }

    static func opened(_ version: VersionView, under key: Data, in server: FakeDrive) throws -> Data {
        try versionOpen(ctx: VersionContext(workspaceId: server.workspace, nodeId: server.g, versionId: version.id, objectId: version.objectId), suite: version.contentSuite,
                        nodeKey: key, envelope: try base64urlDecode(value: version.contentKeyEnvelope), rowSize: nil).key
    }

    /* Another phone of this account: it holds no key but those the server's rows open. */
    private func phone() async throws -> (vault: Vault, file: Opened) {
        let vault = try await RotationTests().readyVault(server)
        _ = try await vault.listChildren(of: server.root)
        _ = try await vault.listChildren(of: server.b)
        return (vault, try #require(await vault.item(server.g)))
    }

    private func changeKeys() async throws {
        let (vault, _) = try await phone()
        _ = try await vault.rotate(try #require(await vault.item(server.b)))
    }

    /* The version `id` as the list shows it. */
    private func listed(_ id: String, _ vault: Vault, _ file: Opened) async throws -> VersionListView {
        try #require(try await vault.versions(of: file.ref).first { $0.id == id })
    }

    private var current: VersionView { server.nodes[server.g]!.currentVersion! }

    /*
     * Two key changes with a save between them: every earlier version still opens on a phone that never had the keys that ended, and
     * is as well attested as before. Fails if a change sends no past keys, forgets an older one, or signs no list.
     */
    @Test func earlierVersionsOpenAfterTwoKeyChanges() async throws {
        let old = current.id
        try server.locked { try server.savedElsewhere(server.g) }
        let second = try Self.opened(current, under: key, in: server)
        try await changeKeys()
        try server.locked { try server.savedElsewhere(server.g) }
        try await changeKeys()
        let (vault, file) = try await phone()
        let versions = try await vault.versions(of: file.ref)
        #expect(versions.count == 3 && versions.last?.id == old)
        #expect(try await vault.openVersion(file, version: versions[1]).content.key == second)
        #expect(try await vault.openVersion(file, version: versions[2]).content.key == first)
        let read = try await vault.read(versions, of: file)
        #expect(read.map(\.listed) == [nil, .listed, .listed])
        #expect(read.allSatisfy { $0.confirmed && $0.restoreAs == .verified })
        #expect(past.entries[server.g]?.count == 2)
    }

    /* A version saved by an app that didn't name its key: the change finds it, names it, and it is on the list. Fails if it is left out, or sealed again as the present one. */
    @Test func aVersionWithoutANameIsFoundAndNamed() async throws {
        let old = current
        try server.locked { try server.savedElsewhere(server.g) }
        past.names[old.id] = nil
        try await changeKeys()
        #expect(try past.names[old.id] == PastShelf.Name(keyId: base64urlEncode(bytes: historyKeyId(key: key)), epoch: 1))
        #expect(past.earlier[server.g]?.first?.contentKeyEnvelope == old.contentKeyEnvelope)
        let (vault, file) = try await phone()
        let listed = try #require(try await vault.versions(of: file.ref).last)
        #expect(try await vault.openVersion(file, version: listed).content.key == first)
        #expect(try await vault.read([listed], of: file).first?.listed == .listed)
    }

    /*
     * A version under a key the file had before somebody's move gave it another: only what the server kept of that move opens it, and
     * the change goes and gets it. Fails if the ring goes out with a version said to be under no key, which nobody asks about again.
     */
    @Test func aVersionOnlyAKeptKeyOpensIsFoundInWhatWasKept() async throws {
        let old = current
        _ = server.keeping()
        try server.movedBy(KeptTests.carol, server.g, to: server.b, .swapped(try randomBytes(length: 32)))
        // Renamed and saved since, by a device that has the key of now.
        try server.renamedBy(KeptTests.carol, server.g, to: "plan.txt")
        try server.locked { try server.savedElsewhere(server.g) }
        past.names[old.id] = nil
        try await changeKeys()
        #expect(try past.names[old.id]?.keyId == base64urlEncode(bytes: historyKeyId(key: key)))
        let (vault, file) = try await phone()
        let listed = try #require(try await vault.versions(of: file.ref).last)
        #expect(try await vault.openVersion(file, version: listed).content.key == first)
    }

    /* A new version and a copy say which key they are under. Fails if either leaves its name out: the next key change would have to look for it. */
    @Test func aSaveAndACopyNameTheirKey() async throws {
        let (vault, file) = try await phone()
        let url = AppGroup.temporary.appendingPathComponent(UUID().uuidString)
        try Data("second".utf8).write(to: url)
        defer { try? FileManager.default.removeItem(at: url) }
        _ = try await vault.upload(fileURL: url, name: file.name, mime: nil, in: server.b, replacing: file)
        #expect(past.earlier[server.g]?.count == 1)
        #expect(try past.names[current.id] == PastShelf.Name(keyId: base64urlEncode(bytes: historyKeyId(key: server.serverKeyForTests(server.g))), epoch: server.nodes[server.g]!.keyEpoch))
        let copy = try await vault.copy(server.g, to: server.root)
        let node = try #require(server.nodes[copy.id])
        #expect(try past.names[node.currentVersion!.id] == PastShelf.Name(keyId: base64urlEncode(bytes: historyKeyId(key: server.serverKeyForTests(copy.id))), epoch: node.keyEpoch))
    }

    // Restoring.

    /*
     * An earlier version made the newest after a key change: a version of its own over the same stored bytes, under the file's key of
     * now, signed as this person's. Fails if the old record is sent as it is, or signed as one nobody vouches for.
     */
    @Test func anEarlierVersionIsRestoredAsANewOne() async throws {
        let old = current
        try server.locked { try server.savedElsewhere(server.g) }
        try await changeKeys()
        let (vault, file) = try await phone()
        _ = try await vault.restoreVersion(try await listed(old.id, vault, file), of: file.ref)
        #expect(current.id != old.id && current.objectId == old.objectId)
        let now = try server.serverKeyForTests(server.g)
        #expect(try Self.opened(current, under: now, in: server) == first)
        #expect(try past.names[current.id] == PastShelf.Name(keyId: base64urlEncode(bytes: historyKeyId(key: now)), epoch: server.nodes[server.g]!.keyEpoch))
        #expect(server.statements["version:" + current.id] == "ordinary")
        // The one whose place it took is there to go back to.
        let displaced = try #require(try await vault.versions(of: file.ref).first { !$0.current })
        #expect(displaced.id != old.id)
        let opened = try await vault.openVersion(file, version: displaced)
        #expect(opened.versionId == displaced.id)
    }

    /* A server without past keys puts the version itself in the present one's place, as every release has. Fails if the phone stops at "not supported". */
    @Test func aServerWithoutTheRouteRestoresTheVersionItself() async throws {
        let old = current.id
        try server.locked { try server.savedElsewhere(server.g) }
        past.served = false
        let (vault, file) = try await phone()
        _ = try await vault.restoreVersion(try await listed(old, vault, file), of: file.ref)
        #expect(current.id == old)
    }

    /* Refused for a key change that came between: read again and sent once more, by the id it was given first. Any other refusal is said, and nothing is sent again. */
    @Test func aRestoreGoesOnceMoreAfterAKeyChange() async throws {
        let old = current.id
        try server.locked { try server.savedElsewhere(server.g) }
        let (vault, file) = try await phone()
        let from = try await listed(old, vault, file)
        past.refusals = [("rotating", "Keys are being rotated for this folder. Try again in a moment.")]
        let restored = try await vault.restoreVersion(from, of: file.ref)
        #expect(past.restores.count == 2 && Set(past.restores.compactMap { $0["versionId"] as? String }) == [restored.node.currentVersion!.id])
        // The list as it is now, the restored one on top.
        let again = try #require(try await vault.versions(of: file.ref).first { !$0.current })
        past.refusals = [("held", "A group manager has paused changes to this folder.")]
        do {
            _ = try await vault.restoreVersion(again, of: file.ref)
            Issue.record("a held folder took it")
        } catch DriveAPIError.held {}
        #expect(past.restores.count == 3)
    }

    /* Somebody saved while the person looked at the list: their version isn't put aside unseen. Fails if the second try takes whatever is current by then. */
    @Test func aRestoreStopsAtAVersionThePersonDidntSee() async throws {
        let old = current.id
        try server.locked { try server.savedElsewhere(server.g) }
        let (vault, file) = try await phone()
        let from = try await listed(old, vault, file)
        let theirs = try server.locked { try server.savedElsewhere(server.g) }
        do {
            _ = try await vault.restoreVersion(from, of: file.ref)
            Issue.record("restored over a version nobody saw")
        } catch DriveAPIError.stale {}
        #expect(current.id == theirs)
        // Nor once this phone has heard of it: the list on the screen is still the one from before.
        let (heard, _) = try await phone()
        do {
            _ = try await heard.restoreVersion(from, of: file.ref)
            Issue.record("restored over a version nobody saw")
        } catch DriveAPIError.stale {}
        #expect(current.id == theirs)
        // Nor by a list read while it was saved, on which no version is the current one.
        let torn = try #require(FileVersions(versions: [from], whole: true).versions.first)
        do {
            _ = try await heard.restoreVersion(torn, of: file.ref)
            Issue.record("restored over a version nobody saw")
        } catch DriveAPIError.stale {}
        #expect(current.id == theirs)
    }

    /*
     * Another device changed the file's keys since this phone read it, so what the server serves of the earlier version's key opens
     * under one this phone doesn't have. Fails if the restore is given up for want of who wrote it.
     */
    @Test func aRestoreGoesOnAfterAKeyChangeThisPhoneHasntHeardOf() async throws {
        let old = current.id
        try server.locked { try server.savedElsewhere(server.g) }
        try await changeKeys()
        let (vault, file) = try await phone()
        let from = try await listed(old, vault, file)
        try await changeKeys()
        let restored = try await vault.restoreVersion(from, of: file.ref)
        #expect(past.restores.count == 1)
        let (fresh, now) = try await phone()
        #expect(try await fresh.openVersion(now).content.key == first && now.node.currentVersion?.id == restored.node.currentVersion?.id)
    }

    /*
     * A server without past keys restores whatever is current by then, so the phone looks itself. Fails if a save from between the
     * list on screen and the restore is put aside unseen, or if a version sealed again for a key change this phone hasn't heard of
     * isn't restored after another look.
     */
    @Test func aServerWithoutPastKeysIsLookedAtFirst() async throws {
        let old = current.id
        try server.locked { try server.savedElsewhere(server.g) }
        past.served = false
        let (vault, file) = try await phone()
        let from = try await listed(old, vault, file)
        let theirs = try server.locked { try server.savedElsewhere(server.g) }
        do {
            _ = try await vault.restoreVersion(from, of: file.ref)
            Issue.record("restored over a version nobody saw")
        } catch DriveAPIError.stale {}
        #expect(current.id == theirs)
        let (later, now) = try await phone()
        let again = try await listed(old, later, now)
        let before = try server.serverKeyForTests(server.g)
        try await changeKeys()
        // Such a server has every version sealed again with the file, which the test's own leaves out.
        let at = try #require(past.earlier[server.g]?.firstIndex { $0.id == old })
        let there = past.earlier[server.g]![at]
        let context = VersionContext(workspaceId: server.workspace, nodeId: server.g, versionId: there.id, objectId: there.objectId)
        let content = try versionOpen(ctx: context, suite: there.contentSuite, nodeKey: before, envelope: try base64urlDecode(value: there.contentKeyEnvelope), rowSize: nil)
        let sealed = try versionReseal(ctx: context, suite: there.contentSuite, nodeKey: try server.serverKeyForTests(server.g), content: content)
        let signature = try versionSign(signingSeed: server.identity.signingSeed,
                                        statement: VersionStatement(workspaceId: server.workspace, nodeId: server.g, versionId: there.id, objectId: there.objectId,
                                                                    contentSuite: there.contentSuite), contentKeyEnvelope: sealed)
        past.earlier[server.g]![at] = VersionView(id: there.id, objectId: there.objectId, contentKeyEnvelope: base64urlEncode(bytes: sealed), status: there.status,
                                                  contentSuite: there.contentSuite, chunkCount: there.chunkCount, contentNonce: there.contentNonce, plaintextSize: nil,
                                                  ciphertextSize: nil, readyAt: nil, signer: server.writer, signature: base64urlEncode(bytes: signature))
        _ = try await later.restoreVersion(again, of: now.ref)
        #expect(current.id == old)
    }

    /* Another device gave the account new signing keys: refused for the signature, the next try reads them. Fails if it signs with the ones from before again. */
    @Test func aRestoreRefusedForItsSignatureForgetsTheKeysItSignedWith() async throws {
        let old = current.id
        try server.locked { try server.savedElsewhere(server.g) }
        let (vault, file) = try await phone()
        let from = try await listed(old, vault, file)
        #expect(await vault.identity != nil)
        past.refusals = [("bad-signature", "This wasn’t signed by your keys.")]
        do {
            _ = try await vault.restoreVersion(from, of: file.ref)
            Issue.record("a signature the server refused was taken")
        } catch DriveAPIError.server(409, _) {}
        #expect(await vault.identity == nil)
    }

    /* A version that isn't listed: gone where this account is told of every one, and otherwise not this person's to restore. */
    @Test func aVersionThatIsntListedIsGoneOnlyWhereAllAreTold() async throws {
        let old = current.id
        try server.locked { try server.savedElsewhere(server.g) }
        let (vault, file) = try await phone()
        let from = try await listed(old, vault, file)
        past.earlier[server.g] = []
        do {
            _ = try await vault.restoreVersion(from, of: file.ref)
            Issue.record("restored a version that is gone")
        } catch DriveAPIError.notFound {}
        past.whole = false
        do {
            _ = try await vault.restoreVersion(from, of: file.ref)
            Issue.record("restored a version nobody was told of")
        } catch DriveAPIError.forbidden {}
        #expect(past.restores.isEmpty)
    }

    /* The version `old`'s record made and signed again under the key it had, after that key's list was. */
    private func sealedOnceMore(_ old: VersionView) throws {
        let at = VersionContext(workspaceId: server.workspace, nodeId: server.g, versionId: old.id, objectId: old.objectId)
        let content = try versionOpen(ctx: at, suite: old.contentSuite, nodeKey: key, envelope: try base64urlDecode(value: old.contentKeyEnvelope), rowSize: nil)
        let again = try versionReseal(ctx: at, suite: old.contentSuite, nodeKey: key, content: content)
        past.earlier[server.g] = [VersionView(
            id: old.id, objectId: old.objectId, contentKeyEnvelope: base64urlEncode(bytes: again), status: old.status, contentSuite: old.contentSuite, chunkCount: old.chunkCount,
            contentNonce: old.contentNonce, plaintextSize: nil, ciphertextSize: nil, readyAt: nil, signer: server.writer,
            signature: base64urlEncode(bytes: try versionSign(signingSeed: server.identity.signingSeed, statement: VersionStatement(
                workspaceId: server.workspace, nodeId: server.g, versionId: old.id, objectId: old.objectId, contentSuite: old.contentSuite), contentKeyEnvelope: again)))]
    }

    private func marks() async throws -> [Provenance?] {
        let (vault, file) = try await phone()
        let (shown, signers) = (try await vault.shownVersions(of: file.ref), try await vault.signers())
        #expect(shown.versions.allSatisfy { shown.sizes[$0.id] != nil })
        return shown.versions.map { signers.provenance(of: $0, in: shown.item.node) }
    }

    /*
     * What the versions list shows: nothing beside a version on the list of its key, and "Couldn't check" beside one that isn't, while
     * it opens and has its size. Fails if its own signature is taken for enough, or if the current one is marked with it.
     */
    @Test func theVersionsListMarksWhatIsntConfirmed() async throws {
        let old = current
        try server.locked { try server.savedElsewhere(server.g) }
        try await changeKeys()
        #expect(try await marks() == [nil, nil])
        // By whom this account trusts now: the same list, closed by keys that aren't trusted any more.
        let (vault, file) = try await phone()
        let (shown, signers) = (try await vault.shownVersions(of: file.ref), try await vault.signers())
        var ended = try #require(shown.versions.last)
        ended.confirmed = ConfirmedBy(closer: ended.confirmed?.closer, keys: [Data(repeating: 1, count: 32)])
        #expect(ended.confirmed?.closer != nil && signers.provenance(of: ended, in: shown.item.node) == .unchecked)
        // By somebody whose key is noted since as never having signed in version 1, as that list is.
        let maya = UUID().uuidString.lowercased()
        var pin = try pinned(maya, try makeIdentity(maya).keys)
        let then = try TrustedSigners(userId: server.writer.id, identities: [], pins: [pin])
        ended.confirmed = ConfirmedBy(closer: maya, keys: try #require(then.trusted(Signer(id: maya))?.all))
        #expect(then.provenance(of: ended, in: shown.item.node) != .unchecked)
        pin.onlyVersion2 = [pin.signingPublicKey]
        #expect(try TrustedSigners(userId: server.writer.id, identities: [], pins: [pin]).provenance(of: ended, in: shown.item.node) == .unchecked)
        // Nor by a key that counted as one of theirs from before, and is only noted now.
        pin.onlyVersion2 = nil
        let before = try makeIdentity(maya).keys.signingPublicKey
        pin.previousSigningKeys = [before]
        let whenRetired = try TrustedSigners(userId: server.writer.id, identities: [], pins: [pin])
        ended.confirmed = ConfirmedBy(closer: maya, keys: try #require(whenRetired.trusted(Signer(id: maya))?.all))
        (pin.previousSigningKeys, pin.onlyVersion2) = (nil, [before])
        #expect(try TrustedSigners(userId: server.writer.id, identities: [], pins: [pin]).provenance(of: ended, in: shown.item.node) == .unchecked)
        // A name nobody signed says less than that: "Unverified" has no Try again.
        var unsigned = shown.item.node
        (unsigned.metadataSigner, unsigned.metadataSignature) = (nil, nil)
        #expect(signers.provenance(of: ended, in: unsigned) == .unchecked)
        try sealedOnceMore(old)
        #expect(try await marks() == [nil, .unchecked])
    }

    /* The server leaves out the key that ended, and with it the list: the version couldn't be checked. Fails if one that nothing opens passes for one under the present key. */
    @Test func aVersionWhoseKeyIsntServedCouldntBeChecked() async throws {
        try server.locked { try server.savedElsewhere(server.g) }
        try await changeKeys()
        past.entries = [:]
        let (vault, file) = try await phone()
        #expect(try await vault.shownVersions(of: file.ref).versions.map { $0.confirmed != nil } == [true, false])
        // Nor where whom this account trusts can't be had just now.
        await vault.forgetSigners()
        #expect(try await vault.shownVersions(of: file.ref).versions.map { $0.confirmed != nil } == [true, false])
    }

    /*
     * The keys were changed since this phone read the file, a version was sealed again after that, and the second look gets no answer:
     * it opens with the key held here, and no version counts. Fails if that key passes for the present one. With an answer it isn't on
     * its list, and the others count.
     */
    @Test func withoutAnAnswerNoVersionCounts() async throws {
        let old = current
        try server.locked { try server.savedElsewhere(server.g) }
        let late = try await phone()
        try await changeKeys()
        try sealedOnceMore(old)
        past.left = 1
        let alone = try await late.vault.shownVersions(of: late.file.ref)
        #expect(alone.sizes[old.id] != nil && alone.versions.allSatisfy { $0.confirmed == nil && $0.unsure == true })
        past.left = nil
        #expect(try await late.vault.shownVersions(of: late.file.ref).versions.map { $0.confirmed != nil } == [true, false])
    }

    /*
     * What a version on screen may show is said of the row it was read under and of the row this phone has now: once that one has a
     * later key, or is another row in any way (a key with no new epoch, another name), it is being checked while the versions are read again, and couldn't be where they can't be, in the list and in the
     * viewer. Fails if a later key is taken no notice of, if an older answer takes a newer one's place, or if another record that goes
     * by its id is taken for the one that is on screen. Also if a row that is let go of is forgotten, or one that lags behind counts.
     */
    @Test func aVersionOnScreenSaysNothingOnceALaterKeyIsKnown() async throws {
        let sealed = current
        try server.locked { try server.savedElsewhere(server.g) }
        let (vault, held) = try await phone()
        let before = try await vault.shownVersions(of: held.ref)
        let old = try #require(before.versions.first { $0.id == sealed.id })
        var read = VersionsOnScreen()
        read.answered(read.asked(), before)
        func says(_ place: VersionsOnScreen, _ live: Opened?) -> VersionsOnScreen.Standing {
            var place = place
            place.saw(live)
            return place.standing(of: old)
        }
        #expect([held, nil].map { says(read, $0) } == [.counts, .counts])
        // Another key under the epoch it had, as a move can give it, and another name record: neither says which row is newer.
        func row(_ field: String) throws -> Opened {
            var json = try #require(try JSONSerialization.jsonObject(with: JSONEncoder().encode(held.node)) as? [String: Any])
            json[field] = "another"
            return Opened(node: try JSONDecoder().decode(NodeView.self, from: JSONSerialization.data(withJSONObject: json)), metadata: held.metadata, nodeKey: nil)
        }
        #expect(try ["keyEnvelope", "metadataEnvelope"].map { says(read, try row($0)) } == [.unchecked, .unchecked])
        try await changeKeys()
        let other = try await phone()
        let (live, fresh) = (other.file, try await other.vault.shownVersions(of: held.ref))
        #expect(says(read, live) == .unchecked)
        // Let go of, as a key change does with rows, it is still known of; one from before says nothing against what was read since.
        var since = read
        since.saw(live)
        #expect(says(since, nil) == .unchecked)
        var moved = read
        moved.answered(moved.asked(), fresh)
        #expect([held, nil].map { says(moved, $0) } == [.counts, .counts])
        // Two rows neither of which is newer, as a shared file's: the one read after the other was seen, which never comes back.
        let (one, two) = (try row("keyEnvelope"), try row("metadataEnvelope"))
        var tied = VersionsOnScreen()
        tied.saw(held)
        tied.answered(tied.asked(), ShownVersions(item: one, versions: before.versions, sizes: before.sizes, whole: true))
        #expect([held, nil].map { says(tied, $0) } == [.counts, .counts])
        #expect(says(tied, two) == .unchecked)
        // Seen while it was read, it is the one that is read next.
        let during = tied.asked()
        tied.saw(two)
        tied.answered(during, ShownVersions(item: one, versions: before.versions, sizes: before.sizes, whole: true))
        #expect(says(tied, nil) == .unchecked)
        var failed = read
        let ask = failed.asked()
        #expect(says(failed, live) == .checking)
        failed.answered(ask, nil)
        #expect(says(failed, live) == .unchecked)
        // The server's word of any version is enough, though this phone's row hasn't moved yet.
        var told = read
        told.answered(told.asked(), ShownVersions(item: held, versions: [old] + fresh.versions.filter(\.current), sizes: before.sizes, whole: true))
        #expect(says(told, held) == .unchecked)
        var again = read
        let (older, newer) = (again.asked(), again.asked())
        again.answered(newer, fresh)
        #expect(says(again, live) == .counts)
        again.answered(older, before)
        #expect(says(again, live) == .counts)
        try sealedOnceMore(sealed)
        again.answered(again.asked(), try await other.vault.shownVersions(of: held.ref))
        #expect(says(again, live) == .unchecked)
    }

    /* This phone changed the keys itself, and let go of the row, while a list was on screen. Fails if the version is tried only as that list had it. */
    @Test func aVersionOpensAfterThisPhonesOwnKeyChange() async throws {
        let old = current.id
        try server.locked { try server.savedElsewhere(server.g) }
        let (vault, file) = try await phone()
        let from = try await listed(old, vault, file)
        _ = try await vault.rotate(try #require(await vault.item(server.b)))
        #expect(await vault.item(server.g) == nil)
        #expect(try await vault.renewed(file, from)?.sizes[old] != nil)
    }

    /* A version saved between two key changes, with its content key: a phone that read the file before them never had its key. Another is saved after it. */
    private func savedBetweenTwoChanges() async throws -> (id: String, content: Data) {
        try await changeKeys()
        try server.locked { try server.savedElsewhere(server.g) }
        let (vault, file) = try await phone()
        let made = (current.id, try await vault.openVersion(file).content.key)
        try server.locked { try server.savedElsewhere(server.g) }
        try await changeKeys()
        return made
    }

    /*
     * The keys were changed since this phone read the file: the list and a version asked for by it are opened after another look at both.
     * Fails if the key held then is the only one tried. One that doesn't open under any key is looked at again once, and stands without a size.
     */
    @Test func aVersionOpensAfterAKeyChangeThisPhoneHasntHeardOf() async throws {
        try server.locked { try server.savedElsewhere(server.g) }
        let (lists, looks, cut) = (try await phone(), try await phone(), try await phone())
        let (old, content) = try await savedBetweenTwoChanges()
        let shown = try await lists.vault.shownVersions(of: lists.file.ref)
        #expect(shown.versions.count == 4 && shown.sizes.count == 4)
        var from = try await listed(old, looks.vault, looks.file)
        #expect(from.confirmed == nil)
        // That nothing opened it was so when the list was read.
        from.unopened = true
        let now = try #require(try await looks.vault.renewed(looks.file, from))
        let version = try #require(now.versions.first { $0.id == old })
        #expect(version.confirmed != nil)
        #expect(try await looks.vault.openVersion(now.item, version: version).content.key == content)
        #expect(try await looks.vault.renewed(now.item, version) == nil)
        // No connection for it: that is what is said, not that it doesn't open.
        past.left = 0
        do {
            _ = try await cut.vault.renewed(cut.file, from)
            Issue.record("a version was read again without a connection")
        } catch DriveAPIError.transport {}
        past.left = nil
        try server.locked {
            var row = try #require(try JSONSerialization.jsonObject(with: JSONEncoder().encode(past.earlier[server.g]![0])) as? [String: Any])
            row["contentKeyEnvelope"] = base64urlEncode(bytes: Data(repeating: 7, count: 80))
            past.earlier[server.g]![0] = try JSONDecoder().decode(VersionView.self, from: JSONSerialization.data(withJSONObject: row))
        }
        let (vault, file) = try await phone()
        past.pages = 0
        let damaged = try await vault.shownVersions(of: file.ref)
        #expect(damaged.versions.map { damaged.sizes[$0.id] != nil } == [true, false, true, true] && past.pages == 2)
    }

    /*
     * The key changed, and by now this account may only read: the version isn't listed, which doesn't make it gone. Fails if it is said
     * to be. Deleted, it is.
     */
    @Test func aVersionNotToldOfIsntSaidToBeGone() async throws {
        try server.locked { try server.savedElsewhere(server.g) }
        let late = [try await phone(), try await phone()]
        let (old, _) = try await savedBetweenTwoChanges()
        let from = try await listed(old, late[0].vault, late[0].file)
        past.earlier[server.g] = []
        for (phone, whole) in zip(late, [false, true]) {
            past.whole = whole
            do {
                _ = try await phone.vault.renewed(phone.file, from)
                Issue.record("a version that isn't listed was read")
            } catch DriveAPIError.forbidden where !whole {} catch DriveAPIError.notFound where whole {}
        }
    }

    /*
     * A version whose record was made again after its key ended opens, "couldn't be checked", and one made of it doesn't pass for its
     * writer's. Fails if the version's own signature alone is asked.
     */
    @Test func aVersionThatIsntOnItsListCouldntBeChecked() async throws {
        let old = current
        try server.locked { try server.savedElsewhere(server.g) }
        try await changeKeys()
        try sealedOnceMore(old)
        let (vault, file) = try await phone()
        let listed = try #require(try await vault.versions(of: file.ref).last)
        let read = try #require(try await vault.read([listed], of: file).first)
        #expect(read.listed == .unlisted && !read.confirmed && read.restoreAs == .resealed)
        #expect(try await vault.openVersion(file, version: listed).content.key == first)
    }

    /*
     * The list that closed the key isn't signed by this account, in its own drive, where every key it ever had is known here: the
     * version is on no list. Fails if it is read as one that may turn out signed yet, and can't be restored at all.
     */
    @Test func aListThisAccountDidntSignIsNone() async throws {
        let old = current.id
        try server.locked { try server.savedElsewhere(server.g) }
        try await changeKeys()
        past.entries[server.g]![0].signature = base64urlEncode(bytes: Data(repeating: 7, count: 64))
        let (vault, file) = try await phone()
        let read = try #require(try await vault.read([try await listed(old, vault, file)], of: file).first)
        #expect(read.listed == .unlisted && read.restoreAs == .resealed)
    }

    /*
     * Somebody's move gave the file another key at the same epoch: this phone, which holds the one from before, makes nothing under
     * that. Fails if the key held is taken for the row's: nobody could open the version.
     */
    @Test func aRestoreGoesUnderTheKeyOfTheRowItNames() async throws {
        let old = current.id
        try server.locked { try server.savedElsewhere(server.g) }
        let (vault, file) = try await phone()
        let from = try await listed(old, vault, file)
        _ = server.keeping()
        try server.movedBy(KeptTests.carol, server.g, to: server.b, .swapped(try randomBytes(length: 32)))
        let present = current.id
        for _ in 0 ..< 2 { await #expect(throws: (any Error).self) { _ = try await vault.restoreVersion(from, of: file.ref) } }
        #expect(current.id == present)
        // Told of the row it had, the server takes nothing: that it was sent at all is fine.
        #expect(!past.restores.contains { $0["keyEnvelope"] as? String == server.nodes[server.g]!.keyEnvelope })
    }

    /* The row here has a key envelope that its folder's key doesn't open, only its name does. Fails if a version is made under a key nobody else gets from it. */
    @Test func aRowWhoseKeyItsFolderDoesntOpenIsntRestored() async throws {
        let old = current.id
        try server.locked { try server.savedElsewhere(server.g) }
        let (vault, file) = try await phone()
        let from = try await listed(old, vault, file)
        var row = try #require(try JSONSerialization.jsonObject(with: JSONEncoder().encode(server.nodes[server.g]!)) as? [String: Any])
        row["keyEnvelope"] = base64urlEncode(bytes: try randomBytes(length: 72))
        let shut = try JSONDecoder().decode(NodeView.self, from: JSONSerialization.data(withJSONObject: row))
        server.nodes[server.g] = shut
        _ = try await vault.adopt(shut, nodeKey: key, metadata: file.metadata, in: server.workspace)
        #expect(await vault.item(server.g)?.node.keyEnvelope == shut.keyEnvelope)
        await #expect(throws: (any Error).self) { _ = try await vault.restoreVersion(from, of: file.ref) }
        #expect(past.restores.isEmpty)
    }

    // The list.

    /* A history of several pages, each version with the past key it is under. Fails if the first page passes for all of it, or a page's keys are dropped. */
    @Test func aLongHistoryIsReadToItsEnd() async throws {
        for _ in 0 ..< 4 { try server.locked { try server.savedElsewhere(server.g) } }
        let ids = [current.id] + past.earlier[server.g]!.map(\.id)
        try await changeKeys()
        past.page = 2
        let (vault, file) = try await phone()
        let versions = try await vault.versions(of: file.ref)
        #expect(versions.map(\.id) == ids)
        for version in versions { _ = try await vault.openVersion(file, version: version) }
        let now = try #require(try await vault.versionsNow(of: file.ref))
        #expect(now.versions.count == 5 && now.changes == past.changes)
        // Not told of every version: no list to decide by, so nothing is said to be deleted from it.
        past.whole = false
        #expect(try await vault.versionsNow(of: file.ref) == nil)
        #expect(!ImageClean.mayReplaceOriginal(try await vault.versionsNow(of: file.ref)?.versions))
    }

    /*
     * A past key's list, 32 bytes for each version there was, comes once and serves every page. Fails if each page brings it again, or
     * the later pages' versions are left without it.
     */
    @Test func aListIsServedOnceAndCountsOnEveryPage() async throws {
        for _ in 0 ..< 5 { try server.locked { try server.savedElsewhere(server.g) } }
        try await changeKeys()
        past.page = 2
        let (vault, file) = try await phone()
        let versions = try await vault.versions(of: file.ref).filter { $0.pastKey != nil }
        #expect(versions.count == 5 && past.lists == 1)
        #expect(try await vault.read(versions, of: file).allSatisfy { $0.listed == .listed })
    }

    /* A list signed again after the page that had it: the next page is read whole. Fails if the one from before is taken for it, or none is. */
    @Test func aListSignedAgainBetweenPagesIsReadAgain() async throws {
        for _ in 0 ..< 5 { try server.locked { try server.savedElsewhere(server.g) } }
        try await changeKeys()
        past.page = 2
        let (vault, file) = try await phone()
        let again = base64urlEncode(bytes: Data(repeating: 9, count: 64))
        let (g, shelf) = (server.g, past)
        past.afterPage = { if $0 == 1 { (shelf.entries[g]![0].signature, shelf.entries[g]![0].listed) = (again, Data(repeating: 8, count: 32)) } }
        let keys = try await vault.versions(of: file.ref).compactMap(\.pastKey)
        #expect(keys.first?.signature != again && keys.last?.signature == again)
        #expect(keys.last?.listed == base64urlEncode(bytes: Data(repeating: 8, count: 32)))
        #expect(past.lists == 2)
    }

    /* Two pages that name each other: the list isn't had. Fails if it is asked for as long as the server answers. */
    @Test func aHistoryThatGoesRoundIsNoList() async throws {
        for _ in 0 ..< 4 { try server.locked { try server.savedElsewhere(server.g) } }
        past.page = 2
        let (vault, file) = try await phone()
        past.rounds = 20
        await #expect(throws: DriveAPIError.self) { try await vault.versions(of: file.ref) }
        #expect(past.pages < 8)
    }
}
}

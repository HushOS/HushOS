import Foundation
import HushOSCore
import SQLite3
import Testing
@testable import HushOSKit

/*
 * What the core can't see to by itself of "never twice, and never left out" (docs/photos-design.md 3.5): that each of its
 * answers is taken and each of its questions truly asked. Going wrong fills somebody's space with copies, or leaves a photo
 * without a backup while the phone says it has one. The core's own rules are held in `tests/backup_photo.rs`; Android's twin
 * of this is PhotoFinderTest.kt.
 */
extension OnFakeDrive {
@Suite struct PhotoFinderTests {
    private static let one = PhotoRef(id: "1")

    /* A library that can do what the real ones do. */
    private final class Phone: PhotoLibrary, @unchecked Sendable {
        var bytes: [String: String] = [:]
        var marks: [String: String] = [:]
        var era = "library-1"
        var exact = true
        /* What was taken is what begins with an "a", as in "a|home": anything else is an edit. */
        var knows = true
        var shows = true
        var reads = 0
        /* Those it can't read now: only in iCloud, and no network. */
        var broken: Set<String> = []
        var whileReading: () -> Void = {}

        func take(_ id: String, _ text: String, _ mark: String) { (bytes[id], marks[id]) = (text, mark) }
        func whole() async -> Bool { shows }
        func mark(of photo: PhotoRef) async -> String? { marks[photo.id] }
        func untouched(_ photo: PhotoRef) async -> Bool { knows && bytes[photo.id]?.first == "a" }
        /* The place is the part after the bar; a phone that hides it hands over the rest. */
        func given(_ photo: PhotoRef) throws -> Data {
            guard let whole = bytes[photo.id] else { throw NoSuchPhoto() }
            return Data((shows ? whole : String(whole.prefix { $0 != "|" })).utf8)
        }
        func read(_ photo: PhotoRef, into take: @escaping @Sendable (Data) throws -> Void) async throws {
            if broken.contains(photo.id) { throw URLError(.notConnectedToInternet) }
            let bytes = try given(photo)
            reads += 1
            whileReading()
            try take(bytes.prefix(1))
            try take(bytes.dropFirst(1))
        }
    }

    /* The feed's server, which hands back what the store was given as well. */
    private final class Store: FeedServerProtocol {
        nonisolated(unsafe) static var fetched = 0
        /* What the store answers instead of the file. */
        nonisolated(unsafe) static var instead: (status: Int, bytes: Int)?
        override func startLoading() {
            let parts = (request.url?.path ?? "").split(separator: "/").map(String.init)
            guard request.httpMethod == "GET", parts.first == "objects", let server = FakeDrive.current else { return super.startLoading() }
            Self.fetched += 1
            if let instead = Self.instead {
                client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: instead.status, httpVersion: "HTTP/1.1", headerFields: nil)!, cacheStoragePolicy: .notAllowed)
                client?.urlProtocol(self, didLoad: Data(count: instead.bytes))
                client?.urlProtocolDidFinishLoading(self)
                return
            }
            let upload = server.uploads.first { $0.value["versionId"] as? String == parts[1] }?.key ?? ""
            let whole = server.stored.filter { $0.key.hasPrefix(upload + "/") }.sorted { $0.key < $1.key }.reduce(into: Data()) { $0 += $1.value }
            let range = (request.value(forHTTPHeaderField: "Range") ?? "").dropFirst("bytes=".count).split(separator: "-").compactMap { Int($0) }
            guard range.count == 2, range[0] <= range[1], range[1] < whole.count else { client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse)); return }
            client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: 206, httpVersion: "HTTP/1.1", headerFields: nil)!, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: whole.subdata(in: range[0] ..< range[1] + 1))
            client?.urlProtocolDidFinishLoading(self)
        }
    }

    /* This phone, its account and the server. */
    private final class Here: @unchecked Sendable {
        let feed: FeedServer
        let file = AppGroup.temporary.appendingPathComponent("mirror-\(UUID().uuidString).sqlite")
        let phone = Phone()
        let accountKey: Data
        var key: Data
        var clock = Date(timeIntervalSince1970: 1_800_000_000)
        var vault: Vault!
        let epoch = CopyEpoch()
        private var seq = 100
        // The server's word: what each file is said to be, where it isn't simply there and nobody else's to open.
        var said: [String: (String, Bool)] = [:]
        var linked: Set<String> = []
        var refuses: Int?
        var sharingDown = false
        var asked: [[String: Any]] = []
        /* Whose shares or links were asked for. */
        var sharing: [String] = []

        var server: FakeDrive { feed.drive }
        var place: PhotoTarget { PhotoTarget(space: server.workspace, folder: server.a, open: false) }

        init() async throws {
            feed = try FeedServer()
            (accountKey, key) = (try randomBytes(length: 32), try randomBytes(length: 32))
            FakeDrive.current = feed.drive
            FeedServer.current = feed
            server.intercept = { [unowned self] method, path, body in answer(method, path, body) }
            try await launch()
        }

        private func answer(_ method: String, _ path: [String], _ body: [String: Any]) -> (Int, Any)? {
            if path.suffix(2) == ["copies", "check"] {
                asked.append(body)
                if let refuses { return (refuses, ["code": refuses == 404 ? "not-found" : "down", "message": "No."]) }
                let items = body["items"] as? [[String: String]] ?? []
                // As the server does (packages/drive, checkCopies): one file named twice, or more than 200, and nothing is answered.
                let named = items.compactMap { $0["id"]?.lowercased() }
                if named.isEmpty || named.count > 200 || Set(named).count != named.count { return (400, ["code": "invalid", "message": "An item is named twice."]) }
                return (200, ["results": items.map { item -> [String: Any] in
                    let held = server.nodes[item["id"]!]
                    let (state, placed) = said[item["id"]!] ?? (held == nil ? ("gone", false) : held?.trashedAt != nil ? ("trashed", true)
                        : (held?.currentVersion?.id == item["versionId"] ? "there" : "replaced", true))
                    return ["id": item["id"]!, "state": state, "placed": placed]
                }])
            }
            if method == "GET", path.count == 5, path[2] == "versions", path[4] == "url" {
                return (200, ["url": "https://drive.test/objects/\(path[3])", "expiresAt": "2099-01-01T00:00:00Z"])
            }
            guard method == "GET", path.count == 5, path[2] == "nodes", path[4] == "shares" || path[4] == "links" else { return nil }
            sharing.append(path[3])
            if sharingDown { return (503, ["message": "Down."]) }
            let link: [String: Any] = ["id": "l", "keyEpoch": 1, "hasPassword": false, "useCount": 0, "createdAt": "2026-12-01T00:00:00.000Z", "expiresAt": NSNull()]
            return (200, [path[4]: path[4] == "links" && linked.contains(path[3]) ? [link] : []])
        }

        /* The app as its next launch finds this phone: what is on disk. */
        func launch(whole: Bool = true) async throws {
            let configuration = URLSessionConfiguration.ephemeral
            configuration.protocolClasses = [Store.self]
            vault = Vault(api: DriveAPI(session: server.session, configuration: configuration), session: server.session, account: epoch)
            await vault.adopt(workspace: WorkspaceView(workspaceId: server.workspace, changeSeq: nil, grant: nil, root: server.nodes[server.root]), key: server.workspaceKey)
            await vault.adopt(identity: server.identity)
            await vault.adopt(signers: try server.ownerTrusts())
            await vault.adopt(accountKey: accountKey)
            await vault.useMirror(try #require(Mirror(url: file)), page: 100)
            if whole { #expect(await vault.buildCatalogue()) }
        }

        func finder(_ at: PhotoTarget? = nil) async throws -> PhotoFinder {
            try await PhotoFinder(vault, phone, at ?? place, key: key) { [self] in clock }
        }
        func look(_ photo: PhotoRef = one, at: PhotoTarget? = nil, all: Bool = false) async throws -> PhotoFound {
            _ = try await vault.sync()
            return try #require(try await finder(at).find([photo], compareAll: all).first)
        }
        func goes(_ step: PhotoStep, _ found: PhotoFound, sourceLocation: SourceLocation = #_sourceLocation) throws -> PhotoGoing {
            guard case .goes(let going) = found else { Issue.record("\(found), not \(step)", sourceLocation: sourceLocation); throw NoSuchPhoto() }
            #expect(going.step == step, sourceLocation: sourceLocation)
            return going
        }

        /* Sent the way any file is, by the app's own upload; the list isn't told. */
        func send(_ bytes: Data, _ name: String = "IMG_1.HEIC", over: PhotoCopy? = nil) async throws -> PhotoCopy {
            let url = AppGroup.temporary.appendingPathComponent(UUID().uuidString)
            try bytes.write(to: url)
            defer { try? FileManager.default.removeItem(at: url) }
            var replaced: Opened?
            if let over { replaced = try #require(await vault.item(over.id)) }
            let up = try await vault.upload(fileURL: url, name: name, mime: "image/heic", in: server.a, replacing: replaced)
            changed(up.id)
            return try #require(up.photoCopy)
        }
        func send(_ going: PhotoGoing, _ name: String = "IMG_1.HEIC") async throws -> PhotoCopy {
            try await send(try phone.given(going.photo), name, over: going.over)
        }
        func back(_ step: PhotoStep, _ photo: PhotoRef = one) async throws -> PhotoCopy {
            let going = try goes(step, try await look(photo))
            let copy = try await send(going)
            try await finder().landed(going, as: copy, asRead: true)
            return copy
        }
        func changed(_ id: String) { seq += 1; feed.show(id, at: seq) }
        func trash(_ id: String) { seq += 1; feed.trash(id, at: seq) }

        /* `id`'s record as this account's other device leaves it. */
        func says(_ id: String, _ attributes: [String: String]) throws {
            let old = try #require(server.nodes[id])
            let version = old.metadataVersion + 1
            let sealed = try metadataSeal(ctx: MetadataContext(workspaceId: server.workspace, nodeId: id, metadataVersion: version), nodeKey: try server.serverKeyForTests(id),
                                          metadata: NodeMetadata(name: "IMG_1.HEIC", mime: "image/heic", size: nil, modified: nil, attributes: attributes))
            var node = NodeView(id: old.id, workspaceId: old.workspaceId, parentId: old.parentId, kind: old.kind, keyEpoch: old.keyEpoch, parentKeyEpoch: old.parentKeyEpoch,
                                keyEnvelope: old.keyEnvelope, metadataVersion: version, metadataEnvelope: base64urlEncode(bytes: sealed), currentVersion: old.currentVersion,
                                trashedAt: nil, changeSeq: nil, createdAt: nil, updatedAt: nil)
            node.metadataSigner = server.writer
            node.metadataSignature = base64urlEncode(bytes: try metadataSign(
                signingSeed: server.identity.signingSeed, statement: MetadataStatement(workspaceId: server.workspace, nodeId: id, kind: .file, metadataVersion: version), metadataEnvelope: sealed))
            server.nodes[id] = node
            changed(id)
        }

        func month() async throws -> Int {
            clock += 31 * 24 * 60 * 60
            _ = try await vault.sync()
            return try await finder().recheck()
        }
        /* Another device of this account's puts its own version over the file. */
        func replace(_ id: String) throws {
            let old = try #require(server.nodes[id]?.currentVersion)
            var version = VersionView(
                id: UUID().uuidString.lowercased(), objectId: old.objectId, contentKeyEnvelope: old.contentKeyEnvelope, status: old.status,
                contentSuite: old.contentSuite, chunkCount: old.chunkCount, contentNonce: old.contentNonce, plaintextSize: old.plaintextSize,
                ciphertextSize: old.ciphertextSize, readyAt: old.readyAt)
            (version.signer, version.signature, version.objectStatus) = (old.signer, old.signature, old.objectStatus)
            server.nodes[id] = server.nodes[id]?.with(version: version)
            changed(id)
        }
        func list() throws -> Mirror { try #require(Mirror(url: file)) }

        var files: Int { server.nodes.values.count { $0.parentId == server.a && $0.id != server.f } }
        func row(_ photo: PhotoRef = one) async throws -> ListedPhoto? { try Mirror(url: file)?.photo(photo, at: place) }
    }

    /*
     * The photo is in HushOS and the phone stops before its list is written: the next start finds it there by its fingerprint.
     * Fails if it goes up a second time.
     */
    @Test func aPhotoWhoseListWasNeverWrittenIsNotSentTwice() async throws {
        let here = try await Here()
        here.phone.take("1", "a|home", "7")
        _ = try await here.send(try here.goes(.send, try await here.look()))
        #expect(try await here.row() == nil)
        try await here.launch()
        #expect(try await here.look() == .settled(Self.one))
        #expect(here.files == 1)
        // And its list has it now: nothing is read or asked the next time.
        let (reads, questions) = (here.phone.reads, here.asked.count)
        #expect(try await here.look() == .settled(Self.one))
        #expect(here.phone.reads == reads && here.asked.count == questions)
    }

    /* A photo saved twice on the phone is one file in HushOS, also when both are looked at at once. */
    @Test func aPhotoTheLibraryHasTwiceGoesOnce() async throws {
        let here = try await Here()
        let two = PhotoRef(id: "2")
        for photo in [Self.one, two] { here.phone.take(photo.id, "a|home", "7") }
        let both = try await here.finder().find([Self.one, two])
        #expect(both[1] == .waits(two))
        let going = try here.goes(.send, both[0])
        try await here.finder().landed(going, as: try await here.send(going), asRead: true)
        #expect(try await here.look(two) == .settled(two))
        #expect(here.files == 1)
    }

    /* A favourite moves the mark and not the picture; an edit goes beside the original, and the next one over the edited file alone. */
    @Test func anEditNeverGoesOverTheOriginal() async throws {
        let here = try await Here()
        here.phone.take("1", "a|home", "7")
        let original = try await here.back(.send)
        here.phone.marks["1"] = "8"
        #expect(try await here.look() == .settled(Self.one))
        let reads = here.phone.reads
        _ = try await here.look()
        #expect(here.phone.reads == reads, "read once for each move of the mark")
        here.phone.take("1", "b|home", "9")
        let first = try here.goes(.edited, try await here.look())
        #expect(first.over == nil, "not over the original")
        let edited = try await here.send(first, "IMG_1 (edited).HEIC")
        try await here.finder().landed(first, as: edited, asRead: true)
        here.phone.take("1", "c|home", "10")
        #expect(try here.goes(.edited, try await here.look()).over == edited)
        // Not one with a link of its own, whose people see no change; and nothing is known without an answer.
        here.linked = [edited.id]
        #expect(try here.goes(.edited, try await here.look()).over == nil)
        here.sharingDown = true
        #expect(try await here.look() == .waits(Self.one))
        // Undone: HushOS has these bytes, as the original. Another edit must not take it for the edited file.
        here.sharingDown = false
        here.phone.take("1", "a|home", "11")
        #expect(try await here.look() == .settled(Self.one))
        #expect(try await here.row()?.copy.id == original.id)
        here.phone.take("1", "d|home", "12")
        #expect(try here.goes(.edited, try await here.look()).over == nil)
        // Nor where the phone can't say that the first it sent was the photo as it was taken: it may have been undone since.
        here.phone.knows = false
        let two = PhotoRef(id: "2")
        here.phone.take("2", "e|home", "7")
        _ = try await here.back(.send, two)
        here.phone.take("2", "a2|home", "8")
        _ = try await here.back(.edited, two)
        here.phone.take("2", "f|home", "9")
        #expect(try here.goes(.edited, try await here.look(two)).over == nil)
    }

    /* Uploaded by hand before backup was on. Only a copy the server vouches for, where a copy counts, stands for the photo. */
    @Test func onlyACopyThatIsThereStandsForAPhoto() async throws {
        let here = try await Here()
        here.phone.take("1", "a|home", "7")
        let hand = try await here.send(try here.goes(.send, try await here.look()))
        for word in [("missing", true), ("there", false), ("gone", false), ("replaced", true), ("a later server's", true)] {
            here.said[hand.id] = word
            _ = try here.goes(.send, try await here.look())
        }
        here.said = [:]
        for status in [503, 429, 404] {
            here.refuses = status
            #expect(try await here.look() == .waits(Self.one), "no answer (\(status))")
        }
        here.refuses = nil
        #expect(try await here.row() == nil)
        // Thrown away in HushOS: it doesn't come back.
        here.trash(hand.id)
        #expect(try await here.look() == .settled(Self.one))
        #expect(here.asked.last?["within"] == nil, "asked where nobody else can open it")
        _ = try await here.look(at: PhotoTarget(space: here.server.workspace, folder: here.server.b, open: true))
        #expect(here.asked.last?["within"] as? String == here.server.b, "asked of the folder others can open")
    }

    /* Whoever may write to a file can put any fingerprint in its record. Fails if a planted one leaves the photo without a backup. */
    @Test func aFingerprintSomebodyElseWroteLeavesNothingOut() async throws {
        let here = try await Here()
        here.phone.take("1", "a|home", "7")
        let going = try here.goes(.send, try await here.look())
        // Other bytes of another length, whose record claims to be the photo.
        let other = try await here.send(Data("something else entirely".utf8))
        _ = try await here.vault.sync()
        let item = try #require(await here.vault.item(other.id))
        let content = try await here.vault.openVersion(item).content
        var says = photoUnread(name: "IMG_1.HEIC", mime: "image/heic")
        says.fingerprint = going.fingerprint
        try here.says(other.id, [photoAttribute(): try photoSeal(details: says, contentKey: content.key, ctx: PhotoContext(workspaceId: here.server.workspace, objectId: content.objectId), owner: nil)])
        _ = try here.goes(.send, try await here.look())
        #expect(here.asked.isEmpty)
    }

    /* An older app's upload says nothing of its bytes: one of the same exact size is read from HushOS, once, and compared. */
    @Test func aFileThatSaysNothingIsReadOnceAndCompared() async throws {
        let here = try await Here()
        let old = try await here.send(Data("a|home".utf8))
        let other = try await here.send(Data("z|home".utf8))
        for copy in [old, other] { try here.says(copy.id, [:]) }
        here.phone.take("1", "a|home", "7")
        here.phone.take("2", "b|home", "7")
        let before = Store.fetched
        // As long as both, and neither.
        _ = try here.goes(.send, try await here.look(PhotoRef(id: "2")))
        #expect(try await here.look() == .settled(Self.one))
        let row = try #require(try await here.row())
        #expect(row.copy.id == old.id && !row.sent.ours, "found there, not sent by this backup")
        _ = try here.goes(.send, try await here.look(PhotoRef(id: "2")))
        #expect(Store.fetched - before == 2, "each of the two read once")
        // One HushOS can't hand over now may be this very photo: it waits. One that isn't in its store any more is no copy.
        let three = PhotoRef(id: "3")
        let big = try await here.send(Data("quite another|home".utf8))
        try here.says(big.id, [:])
        here.phone.take("3", "quite another|home", "7")
        defer { Store.instead = nil }
        // More than was asked for: said once, not a reason to try again for minutes.
        Store.instead = (206, 1 << 20)
        #expect(try await here.look(three) == .waits(three))
        Store.instead = (404, 0)
        _ = try here.goes(.send, try await here.look(three))
        Store.instead = nil
        // Signed out between two pieces: the rest is nobody's here.
        let item = try #require(await here.vault.item(big.id))
        await here.vault.setBeforeChunk { [epoch = here.epoch] _ in TemporaryCopies.endAccount(epoch) }
        await #expect(throws: CancellationError.self) { try await here.vault.readThrough(item, versionId: big.versionId) { _ in Issue.record("handed over after the sign-out") } }
    }

    /*
     * Files the phone has twice over, or HushOS has: each is asked about once, however many photos wait for the answer, and
     * in as many questions as it takes. Fails if the server refuses, or if one of the copies is never asked about.
     */
    @Test func everyCopyIsAskedAboutOnce() async throws {
        let here = try await Here()
        let two = PhotoRef(id: "2"), three = PhotoRef(id: "3")
        for photo in [Self.one, two] { here.phone.take(photo.id, "a|home", "7") }
        _ = try await here.send(try here.goes(.send, try await here.look()))
        _ = try await here.vault.sync()
        #expect(try await here.finder().find([Self.one, two]) == [.settled(Self.one), .settled(two)])
        #expect(try await here.month() == 2, "the month's question too")
        // Many copies of one photo, each of which says what it is.
        for _ in 0 ..< 200 { _ = try await here.send(Data("a|home".utf8)) }
        _ = try await here.vault.sync()
        let all = Set(here.server.nodes.values.filter { $0.parentId == here.server.a && $0.id != here.server.f }.map(\.id))
        #expect(all.count == 201)
        for id in all { here.said[id] = ("gone", false) }
        here.asked = []
        here.phone.take("3", "a|home", "7")
        _ = try here.goes(.send, try await here.look(three))
        func named(_ body: [String: Any]) -> [String] { (body["items"] as? [[String: String]] ?? []).compactMap { $0["id"] } }
        #expect(Set(here.asked.flatMap(named)) == all)
        here.said[try #require(here.asked.last.flatMap { named($0).last })] = ("there", true)
        #expect(try await here.look(three) == .settled(three))
        let sent = PhotoSent(mark: "7", fingerprint: "x", blanked: false, hidden: false, ours: true, original: true, edited: false, lost: nil, owed: [])
        let list = try here.list()
        for at in 0 ..< 201 {
            try list.putPhoto(PhotoRef(id: "m\(at)"), at: here.place, ListedPhoto(sent: sent, copy: PhotoCopy(id: UUID().uuidString, versionId: UUID().uuidString), askedAt: here.clock, shared: false), era: here.phone.era)
        }
        here.clock += 31 * 24 * 60 * 60
        #expect(try await here.finder().recheck(most: 300) == 204, "the month's question")
    }

    /* The phone hid the place, then shows it: the original goes over the very version that was sent, unless somebody was given that file. */
    @Test func anOriginalWaitsForTheServersWordOnWhoHasTheFile() async throws {
        let here = try await Here()
        here.phone.shows = false
        here.phone.take("1", "a|home", "7")
        let blanked = try await here.back(.send)
        here.phone.shows = true
        here.sharingDown = true
        #expect(try await here.look() == .waits(Self.one))
        here.sharingDown = false
        #expect(try here.goes(.original, try await here.look()).over == blanked)
        // A link made a moment ago, which this phone's tree hasn't heard of.
        here.linked = [blanked.id]
        #expect(try here.goes(.edited, try await here.look()).over == nil)
        // A mark that an edit can keep doesn't say that this is the picture that was sent.
        here.linked = []
        here.phone.exact = false
        #expect(try here.goes(.edited, try await here.look()).over == nil)
    }

    /*
     * Somebody was given the copy without its place, so the original goes beside it. It is found there if the phone stops
     * before its list has it, and stays when the photo is edited. Fails if the only whole original is replaced.
     */
    @Test func anOriginalBesideItsBlankedCopyStaysForGood() async throws {
        let here = try await Here()
        here.phone.shows = false
        here.phone.take("1", "a|home", "7")
        here.linked = [try await here.back(.send).id]
        here.phone.shows = true
        let beside = try here.goes(.edited, try await here.look())
        let original = try await here.send(beside)
        let row = try #require(try await here.row())
        #expect(try await here.look() == .settled(Self.one), "found, not sent once more")
        #expect(try await here.row()?.copy == original)
        #expect(here.files == 2)
        // The same, had its landing been written.
        try here.list().putPhoto(Self.one, at: here.place, row, era: here.phone.era)
        try await here.finder().landed(beside, as: original, asRead: true)
        here.phone.take("1", "b|home", "8")
        #expect(try here.goes(.edited, try await here.look()).over == nil)
    }

    /*
     * The edited file of one photo is the backup of another, which has the same bytes: the next edit doesn't take it away. Fails
     * if the other photo is called backed up while its only copy is an earlier version that goes.
     */
    @Test func aFileAnotherPhotoStandsAtIsNotReplaced() async throws {
        let two = PhotoRef(id: "2"), three = PhotoRef(id: "3")
        do {
            let here = try await Here()
            here.phone.take("1", "a|home", "7")
            _ = try await here.back(.send)
            here.phone.take("1", "b|home", "8")
            _ = try await here.back(.edited)
            here.phone.take("1", "c|home", "9")
            here.phone.take("2", "b|home", "7")
            // Both looked at at once, the edit first.
            _ = try await here.vault.sync()
            let both = try await here.finder().find([Self.one, two])
            #expect(both[1] == .settled(two))
            #expect(try here.goes(.edited, both[0]).over == nil)
            #expect(try here.goes(.edited, try await here.look()).over == nil)
        }
        // Found there while the edit was on its way over it: that one has to go up again, and isn't called backed up until then.
        let here = try await Here()
        here.phone.take("1", "a|home", "7")
        _ = try await here.back(.send)
        here.phone.take("1", "b|home", "8")
        let edited = try await here.back(.edited)
        here.phone.take("1", "c|home", "9")
        let over = try here.goes(.edited, try await here.look())
        #expect(over.over == edited)
        here.phone.take("3", "b|home", "7")
        #expect(try await here.look(three) == .settled(three))
        try await here.finder().landed(over, as: try await here.send(over), asRead: true)
        #expect(try await here.finder().lost() == [.notBackedUp: 1])
        let again = try here.goes(.send, try await here.look(three))
        try await here.finder().landed(again, as: try await here.send(again, "IMG_3.HEIC"), asRead: true)
        #expect(try await here.finder().lost() == [:])
    }

    /*
     * Edits that wait for one another: 3 is found where 1 was going over, and 4 where 2 was. Each photo is decided and each
     * question asked once, or a phone would go on asking for as long as it is awake.
     */
    @Test func aLookEndsHoweverThePhotosStandToEachOther() async throws {
        let here = try await Here()
        let two = PhotoRef(id: "2"), three = PhotoRef(id: "3"), four = PhotoRef(id: "4")
        here.phone.take("1", "a|home", "7")
        here.phone.take("2", "a2|home", "7")
        for photo in [Self.one, two] { _ = try await here.back(.send, photo) }
        here.phone.take("1", "b|home", "8")
        here.phone.take("2", "c|home", "8")
        for photo in [Self.one, two] { _ = try await here.back(.edited, photo) }
        here.phone.take("1", "d|home", "9")
        here.phone.take("2", "e|home", "9")
        here.phone.take("3", "b|home", "7")
        here.phone.take("4", "c|home", "7")
        _ = try await here.vault.sync()
        (here.phone.reads, here.asked, here.sharing) = (0, [], [])
        let found = try await here.finder().find([Self.one, two, three, four])
        #expect(Array(found.suffix(2)) == [.settled(three), .settled(four)])
        for photo in found.prefix(2) { #expect(try here.goes(.edited, photo).over == nil) }
        #expect(here.phone.reads == 4)
        #expect(here.asked.count == 1)
        // The shares and the links of the two files, once.
        #expect(here.sharing.count == 4)
    }

    /* Another device put its own version over the edited file: the next edit doesn't name the one that was, and isn't refused for ever. */
    @Test func onlyTheVersionThatWasSentIsReplaced() async throws {
        let here = try await Here()
        here.phone.take("1", "a|home", "7")
        _ = try await here.back(.send)
        here.phone.take("1", "b|home", "8")
        let edited = try await here.back(.edited)
        here.phone.take("1", "c|home", "9")
        #expect(try here.goes(.edited, try await here.look()).over == edited)
        try here.replace(edited.id)
        #expect(try here.goes(.edited, try #require(try await here.finder().find([Self.one]).first)).over == nil, "the server knows, the tree not yet")
        here.said[edited.id] = ("there", true)
        #expect(try here.goes(.edited, try await here.look()).over == nil, "the tree knows")
    }

    /* Half of the old bytes and half of the new ones: nothing is decided, and it is read again though the mark is what it was. */
    @Test func aPhotoThatChangesWhileItIsReadIsReadAgain() async throws {
        let here = try await Here()
        here.phone.take("1", "a|home", "7")
        _ = try await here.back(.send)
        here.phone.marks["1"] = "8"
        here.phone.whileReading = { [phone = here.phone] in phone.marks["1"] = "9" }
        #expect(try await here.look() == .waits(Self.one))
        here.phone.whileReading = {}
        here.phone.take("1", "b|home", "7")
        _ = try here.goes(.edited, try await here.look())
        // Also where nobody could say what is in HushOS meanwhile.
        let two = PhotoRef(id: "2")
        here.phone.take("2", "a2|home", "7")
        _ = try await here.back(.send, two)
        here.phone.marks["2"] = "8"
        here.phone.whileReading = { [phone = here.phone] in phone.marks["2"] = "9" }
        try await here.launch(whole: false)
        #expect(try await here.finder().find([two]) == [.waits(two)])
        try await here.launch()
        here.phone.whileReading = {}
        here.phone.take("2", "b2|home", "7")
        _ = try here.goes(.edited, try await here.look(two))
        // Changed on its way up: nobody knows what went, so the mark alone doesn't make it backed up.
        let going = try here.goes(.edited, try await here.look())
        try await here.finder().landed(going, as: try await here.send(going), asRead: false)
        let reads = here.phone.reads
        _ = try await here.look()
        #expect(here.phone.reads == reads + 1)
    }

    /* The library starts over and its marks begin again: an edit has the mark the photo was sent with. Fails if it is passed over. */
    @Test func noMarkOutlivesTheLibraryItCameFrom() async throws {
        let here = try await Here()
        here.phone.take("1", "a|home", "7")
        _ = try await here.back(.send)
        here.phone.era = "library-2"
        here.phone.take("1", "b|home", "7")
        _ = try here.goes(.edited, try await here.look())
        // Nothing changed otherwise: read, and nothing goes up.
        here.phone.take("1", "a|home", "7")
        #expect(try await here.look() == .settled(Self.one))
        // The same finder, asked again after its library began again.
        let kept = try await here.finder()
        #expect(try await kept.find([Self.one]) == [.settled(Self.one)])
        here.phone.era = "library-3"
        here.phone.take("1", "b|home", "7")
        let going = try here.goes(.edited, try #require(try await kept.find([Self.one]).first))
        // It began again while that one was on its way up: its mark is an old one too.
        here.phone.era = "library-4"
        #expect(try await here.look(PhotoRef(id: "9")) == .gone(PhotoRef(id: "9")))
        try await here.finder().landed(going, as: try await here.send(going), asRead: true)
        here.phone.take("1", "c|home", "7")
        _ = try here.goes(.edited, try await here.look())
        // Or in the middle of a look.
        here.phone.whileReading = { [phone = here.phone] in phone.era = "library-5" }
        #expect(try await here.look() == .waits(Self.one))
    }

    /* One photo the phone can't read now stops none of the others, and isn't taken for a different one. */
    @Test func aPhotoThatCantBeReadWaitsByItself() async throws {
        let here = try await Here()
        here.phone.take("1", "a|home", "7")
        here.phone.take("2", "b|home", "7")
        here.phone.broken = ["1"]
        let both = try await here.finder().find([Self.one, PhotoRef(id: "2")])
        #expect(both[0] == .waits(Self.one))
        _ = try here.goes(.send, both[1])
    }

    /* A disk that refuses at the very end: nothing was written, and that is said. Fails if a photo whose list isn't kept counts as landed. */
    @Test func aListThatIsntKeptIsNotCalledKept() async throws {
        let here = try await Here()
        here.phone.take("1", "a|home", "7")
        let copy = try await here.back(.send)
        let row = try #require(try await here.row())
        let list = try here.list()
        sqlite3_commit_hook(list.db, { _ in 1 }, nil)
        #expect(throws: Mirror.PhotosUnkept.self) { try list.photosFollow(era: "library-2") }
        #expect(throws: Mirror.PhotosUnkept.self) { try list.putPhoto(PhotoRef(id: "2"), at: here.place, row, era: here.phone.era) }
        #expect(throws: Mirror.PhotosUnkept.self) { try list.photoChecked(Self.one, at: here.place, copy, lost: .missing, askedAt: here.clock, shared: false) }
        #expect(try await here.row() == row)
    }

    /*
     * A question about copies writes nothing, so it passes where a write to a family's folder would be held. Fails if a photo
     * that is in a family's folder is never found there.
     */
    @Test func askingAboutCopiesIsNoWrite() async throws {
        let here = try await Here()
        here.phone.take("1", "a|home", "7")
        let copy = try await here.send(try here.goes(.send, try await here.look()))
        here.vault.api.writeGate.set { _ in throw FamilyFailure(message: "a write") }
        #expect(try await here.vault.api.checkCopies(workspaceId: here.server.workspace, within: nil, [copy]) == [CopySaid(state: "there", placed: true)])
    }

    /* A mark that an edit can keep: found when everything is read again. */
    @Test func aMonthsReadingFindsAnEditThatKeptItsMark() async throws {
        let here = try await Here()
        here.phone.exact = false
        here.phone.take("1", "a|home", "size and date")
        _ = try await here.back(.send)
        here.phone.take("1", "b|home", "size and date")
        #expect(try await here.look() == .settled(Self.one))
        _ = try here.goes(.edited, try await here.look(all: true))
    }

    /* Without the whole tree nobody knows what is there: nothing is sent twice, and nothing called backed up. */
    @Test func nothingIsDecidedWithoutTheTree() async throws {
        let here = try await Here()
        here.phone.take("1", "a|home", "7")
        _ = try await here.send(try here.goes(.send, try await here.look()))
        try await here.launch(whole: false)
        #expect(try await here.finder().find([Self.one]) == [.waits(Self.one)])
    }

    /*
     * The month's question. A lost file goes up again while the phone has the photo; what others threw away is shown, not
     * argued with; without an answer nothing changes.
     */
    @Test func aLossIsRepairedOrShown() async throws {
        let here = try await Here()
        here.phone.take("1", "a|home", "7")
        let copy = try await here.back(.send)
        here.clock += 29 * 24 * 60 * 60
        #expect(try await here.finder().recheck() == 0, "not asked twice in a month")
        here.refuses = 503
        here.said[copy.id] = ("missing", true)
        #expect(try await here.month() == 0)
        #expect(try await here.look() == .settled(Self.one))
        here.refuses = nil
        #expect(try await here.month() == 1)
        #expect(try await here.finder().lost() == [.notBackedUp: 1])
        let again = try here.goes(.send, try await here.look())
        try await here.finder().landed(again, as: copy, asRead: true)
        #expect(try await here.finder().lost() == [:])
        // The phone has it no longer: it may exist nowhere, and that is said.
        here.phone.bytes = [:]
        _ = try await here.month()
        #expect(try await here.finder().lost() == [.notBackedUp: 1])
        here.said[copy.id] = ("trashed", true)
        _ = try await here.month()
        #expect(try await here.finder().lost() == [:], "where nobody else can change anything it was the person")
        // Others could open it when it was last there.
        here.said[copy.id] = ("there", false)
        _ = try await here.month()
        here.said[copy.id] = ("gone", false)
        _ = try await here.month()
        #expect(try await here.finder().lost() == [.lostThere: 1])
        here.said = [:]
        _ = try await here.month()
        #expect(try await here.finder().lost() == [:], "back again")
    }

    /* A lost original, and the photo was edited before it could go up again. Fails if the edit makes the phone forget the loss. */
    @Test func aLossIsSaidUntilTheSameBytesAreBack() async throws {
        let here = try await Here()
        here.phone.take("1", "a|home", "7")
        let original = try await here.back(.send)
        here.phone.take("1", "b|home", "8")
        // Found lost while the edit is on its way.
        let edit = try here.goes(.edited, try await here.look())
        here.said[original.id] = ("missing", true)
        #expect(try await here.month() == 1)
        try await here.finder().landed(edit, as: try await here.send(edit), asRead: true)
        #expect(try await here.look() == .settled(Self.one))
        #expect(try await here.finder().lost() == [.notBackedUp: 1])
        here.phone.take("1", "c|home", "9")
        _ = try await here.back(.edited)
        #expect(try await here.finder().lost() == [.notBackedUp: 1])
        here.phone.take("1", "a|home", "10")
        let undone = try here.goes(.edited, try await here.look())
        #expect(undone.over == nil)
        try await here.finder().landed(undone, as: try await here.send(undone), asRead: true)
        #expect(try await here.finder().lost() == [:])
    }

    /* The server says the file has a new version. Whose it is can't be told from the one the phone still knows, which is its own. */
    @Test func aReplacementIsJudgedByItsOwnAuthor() async throws {
        let here = try await Here()
        here.phone.take("1", "a|home", "7")
        let copy = try await here.back(.send)
        here.said[copy.id] = ("replaced", true)
        #expect(try await here.month() == 0, "no answer yet, and asked again")
        here.said = [:]
        try here.replace(copy.id)
        here.clock += 31 * 24 * 60 * 60
        #expect(try await here.finder().recheck() == 1, "the tree is brought up to date first")
        #expect(try await here.finder().lost() == [:])
    }

    /*
     * The database holds no fingerprint anybody could test a file against, and nothing at all once the account left. A list whose
     * key is gone compares equal to nothing: read again, never taken for a library full of edits.
     */
    @Test func theListSaysNothingWithoutItsKeyAndGoesWithTheAccount() async throws {
        let here = try await Here()
        here.phone.take("1", "a|home", "7")
        let going = try here.goes(.send, try await here.look())
        try await here.finder().landed(going, as: try await here.send(going), asRead: true)
        #expect(try await here.row() != nil, "the list is there")
        for name in ["", "-wal"] {
            let disk = (try? Data(contentsOf: URL(fileURLWithPath: here.file.path + name))) ?? Data()
            #expect(disk.range(of: Data(going.fingerprint.utf8)) == nil)
        }
        // Read from HushOS, for its record doesn't say what it is: that is kept under the same key.
        let two = PhotoRef(id: "2")
        let old = try await here.send(Data("bb|home".utf8))
        try here.says(old.id, [:])
        here.phone.take("2", "bb|home", "7")
        #expect(try await here.look(two) == .settled(two))
        here.key = try randomBytes(length: 32)
        #expect(try await here.look() == .settled(Self.one))
        here.phone.marks["2"] = "8"
        #expect(try await here.look(two) == .settled(two))
        #expect(here.files == 2)
        #expect(try #require(Mirror(url: here.file)).wipe())
        let left = try #require(Mirror(url: here.file))
        #expect(try left.photo(Self.one, at: here.place) == nil)
    }
}
}

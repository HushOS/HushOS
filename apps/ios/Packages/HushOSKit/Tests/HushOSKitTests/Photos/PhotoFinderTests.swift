import Foundation
import HushOSCore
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
        var shows = true
        var reads = 0
        var whileReading: () -> Void = {}

        func take(_ id: String, _ text: String, _ mark: String) { (bytes[id], marks[id]) = (text, mark) }
        func whole() async -> Bool { shows }
        func mark(of photo: PhotoRef) async -> String? { marks[photo.id] }
        func holds(_ photo: PhotoRef) async -> Bool { bytes[photo.id] != nil }
        /* The place is the part after the bar; a phone that hides it hands over the rest. */
        func given(_ photo: PhotoRef) throws -> Data {
            guard let whole = bytes[photo.id] else { throw NoSuchPhoto() }
            return Data((shows ? whole : String(whole.prefix { $0 != "|" })).utf8)
        }
        func read(_ photo: PhotoRef, into take: @escaping @Sendable (Data) throws -> Void) async throws {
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
        override func startLoading() {
            let parts = (request.url?.path ?? "").split(separator: "/").map(String.init)
            guard request.httpMethod == "GET", parts.first == "objects", let server = FakeDrive.current else { return super.startLoading() }
            Self.fetched += 1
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
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("mirror-\(UUID().uuidString).sqlite")
        let phone = Phone()
        let accountKey: Data
        var key: Data
        var clock = Date(timeIntervalSince1970: 1_800_000_000)
        var vault: Vault!
        private var seq = 100
        // The server's word: what each file is said to be, where it isn't simply there and nobody else's to open.
        var said: [String: (String, Bool)] = [:]
        var linked: Set<String> = []
        var refuses: Int?
        var sharingDown = false
        var asked: [[String: Any]] = []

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
            if sharingDown { return (503, ["message": "Down."]) }
            let link: [String: Any] = ["id": "l", "keyEpoch": 1, "hasPassword": false, "useCount": 0, "createdAt": "2026-12-01T00:00:00.000Z", "expiresAt": NSNull()]
            return (200, [path[4]: path[4] == "links" && linked.contains(path[3]) ? [link] : []])
        }

        /* The app as its next launch finds this phone: what is on disk. */
        func launch(whole: Bool = true) async throws {
            let configuration = URLSessionConfiguration.ephemeral
            configuration.protocolClasses = [Store.self]
            vault = Vault(api: DriveAPI(session: server.session, configuration: configuration), session: server.session, account: CopyEpoch())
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
            let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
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
        func back(_ step: PhotoStep) async throws -> PhotoCopy {
            let going = try goes(step, try await look())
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

        var files: Int { server.nodes.values.count { $0.parentId == server.a && $0.id != server.f } }
        func row() async throws -> ListedPhoto? { try Mirror(url: file)?.photo(one, at: place) }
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
        #expect(try await here.look() == .settled(Self.one))
        let row = try #require(try await here.row())
        #expect(row.copy.id == old.id && !row.sent.ours, "found there, not sent by this backup")
        for _ in 0 ..< 2 { _ = try here.goes(.send, try await here.look(PhotoRef(id: "2"))) }
        #expect(Store.fetched - before == 2, "each of the two read once")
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
        func month() async throws -> Int {
            here.clock += 31 * 24 * 60 * 60
            _ = try await here.vault.sync()
            return try await here.finder().recheck()
        }
        here.clock += 29 * 24 * 60 * 60
        #expect(try await here.finder().recheck() == 0, "not asked twice in a month")
        here.refuses = 503
        here.said[copy.id] = ("missing", true)
        #expect(try await month() == 0)
        #expect(try await here.look() == .settled(Self.one))
        here.refuses = nil
        #expect(try await month() == 1)
        let again = try here.goes(.send, try await here.look())
        try await here.finder().landed(again, as: copy, asRead: true)
        // The phone has it no longer: it may exist nowhere, and that is said.
        here.phone.bytes = [:]
        _ = try await month()
        #expect(try await here.finder().lost() == [.notBackedUp: 1])
        here.said[copy.id] = ("trashed", true)
        _ = try await month()
        #expect(try await here.finder().lost() == [:], "where nobody else can change anything it was the person")
        // Others could open it when it was last there.
        here.said[copy.id] = ("there", false)
        _ = try await month()
        here.said[copy.id] = ("gone", false)
        _ = try await month()
        #expect(try await here.finder().lost() == [.lostThere: 1])
        here.said = [:]
        _ = try await month()
        #expect(try await here.finder().lost() == [:], "back again")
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

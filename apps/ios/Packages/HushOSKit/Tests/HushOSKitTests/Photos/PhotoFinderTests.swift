import CryptoKit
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
        var source: String { "the phone" }
        var exact = true
        var shows = true
        var reads = 0
        /* Those it can't read now: only in iCloud, and no network. */
        var broken: Set<String> = []
        var whileReading: () -> Void = {}

        func take(_ id: String, _ text: String, _ mark: String) { (bytes[id], marks[id]) = (text, mark) }
        func whole() async -> Bool { shows }
        func mark(of photo: PhotoRef) async -> String? { marks[photo.id] }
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
        func file(of photo: PhotoRef) async throws -> PhotoFile? { nil }
    }

    /* The feed's server, which hands back what the store was given as well. */
    final class Store: FeedServerProtocol {
        nonisolated(unsafe) static var fetched = 0
        /* Every request of the phone, as it comes: the feed's and the store's too. */
        nonisolated(unsafe) static var heard: @Sendable (URLRequest) -> Void = { _ in }
        /* What the store answers instead of the file. */
        nonisolated(unsafe) static var instead: (status: Int, bytes: Int)?
        /* How many bytes short its next answer comes: something on the way cut it. */
        nonisolated(unsafe) static var short = 0
        /* Whether the next piece of this version comes spoiled. */
        nonisolated(unsafe) static var spoils: (String) -> Bool = { _ in false }
        override func startLoading() {
            Self.heard(request)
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
            let whole = server.stored.filter { $0.key.hasPrefix(upload + "/") }.sorted { $0.key.localizedStandardCompare($1.key) == .orderedAscending }.reduce(into: Data()) { $0 += $1.value }
            let range = (request.value(forHTTPHeaderField: "Range") ?? "").dropFirst("bytes=".count).split(separator: "-").compactMap { Int($0) }
            guard range.count == 2, range[0] <= range[1], range[1] < whole.count else { client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse)); return }
            client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: 206, httpVersion: "HTTP/1.1", headerFields: nil)!, cacheStoragePolicy: .notAllowed)
            var piece = whole.subdata(in: range[0] ..< range[1] + 1 - Self.short)
            if Self.spoils(parts[1]) { piece[0] &+= 1 }
            client?.urlProtocol(self, didLoad: piece)
            Self.short = 0
            client?.urlProtocolDidFinishLoading(self)
        }
    }

    /* This phone, its account and the server. */
    private final class Here: @unchecked Sendable {
        let feed: FeedServer
        var file = AppGroup.temporary.appendingPathComponent("mirror-\(UUID().uuidString).sqlite")
        let phone = Phone()
        let accountKey: Data
        var key: Data
        var clock = Date(timeIntervalSince1970: 1_800_000_000)
        var vault: Vault!
        let epoch = CopyEpoch()
        private var seq = 100
        // The server's word: what each file is said to be, where it isn't simply there and nobody else's to open.
        var said: [String: (String, Bool)] = [:]
        var refuses: Int?
        /* What the server answers instead of the address of a version's bytes. */
        var noAddress: (Int, Any)?
        var whileAsked: () -> Void = {}
        /* Whether the network and the battery let the phone read files from HushOS. */
        var may: () -> Bool = { true }
        /* Whether a file is read once more, after that many readings that broke off. */
        var again: (Int) -> Bool = { $0 < 3 }
        var asked: [[String: Any]] = []

        var server: FakeDrive { feed.drive }
        var place: PhotoTarget { PhotoTarget(space: server.workspace, folder: server.a, open: false) }
        /* The same folder, once others can open it. */
        var shared: PhotoTarget { PhotoTarget(space: server.workspace, folder: server.a, open: true) }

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
                whileAsked()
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
                return noAddress ?? (200, ["url": "https://drive.test/objects/\(path[3])", "expiresAt": "2099-01-01T00:00:00Z"] as [String: Any])
            }
            return nil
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
            try await PhotoFinder(vault, phone, at ?? place, key: key, mayRead: { [self] in may() }, again: { [self] in again($0) }) { [self] in clock }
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
        func send(_ bytes: Data, _ name: String = "IMG_1.HEIC") async throws -> PhotoCopy {
            let url = AppGroup.temporary.appendingPathComponent(UUID().uuidString)
            try bytes.write(to: url)
            defer { try? FileManager.default.removeItem(at: url) }
            let up = try await vault.upload(fileURL: url, name: name, mime: "image/heic", in: server.a, replacing: nil)
            changed(up.id)
            return try #require(up.photoCopy)
        }
        func send(_ going: PhotoGoing, _ name: String = "IMG_1.HEIC") async throws -> PhotoCopy { try await send(try phone.given(going.photo), name) }
        func back(_ step: PhotoStep, _ photo: PhotoRef = one) async throws -> PhotoCopy {
            let going = try goes(step, try await look(photo))
            let copy = try await send(going)
            try await finder().landed(going, as: copy)
            return copy
        }
        func changed(_ id: String) { seq += 1; feed.show(id, at: seq) }
        func trash(_ id: String) { seq += 1; feed.trash(id, at: seq) }
        func bury(_ id: String) { seq += 1; feed.bury(id, at: seq) }

        /* `id`'s record as this account's other device leaves it. */
        func says(_ id: String, _ attributes: [String: String]) throws {
            try server.says(id, attributes)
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
        var gate: FamilyCopyGate { vault.copyGate(familyWorkspace: nil) }
        func put(_ photo: PhotoRef, _ row: ListedPhoto, in list: Mirror? = nil) throws {
            try (list ?? self.list()).changePhoto(photo, at: place, era: phone.era, gate: gate) { _ in row }
        }
        /* The month's question finds the photo's copy lost. */
        func lose(_ photo: PhotoRef, _ copy: PhotoCopy) {
            do { try list().photoChecked(photo, at: place, copy, lost: .missing, askedAt: clock, shared: false, gate: gate) } catch { Issue.record(error) }
        }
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

    /*
     * A favourite moves the mark and not the picture; every edit is a photo of its own beside the others. Fails if one goes over
     * a file, or if the same picture goes up a second time: an edit undone, or made again, is what HushOS has already.
     */
    @Test func everyEditGoesUpBesideWhatIsThere() async throws {
        let here = try await Here()
        here.phone.take("1", "a|home", "7")
        let original = try await here.back(.send)
        here.phone.marks["1"] = "8"
        #expect(try await here.look() == .settled(Self.one))
        let reads = here.phone.reads
        _ = try await here.look()
        #expect(here.phone.reads == reads, "read once for each move of the mark")
        here.phone.take("1", "b|home", "9")
        let first = try await here.back(.edited)
        here.phone.take("1", "c|home", "10")
        let sent = [original, first, try await here.back(.edited)]
        for (mark, text, copy) in [("11", "a|home", original), ("12", "b|home", first), ("13", "a|home", original)] {
            here.phone.take("1", text, mark)
            #expect(try await here.look() == .settled(Self.one))
            #expect(try await here.row()?.copy == copy)
        }
        let there = here.server.nodes.values.filter { $0.parentId == here.server.a && $0.id != here.server.f }
        #expect(Set(there.compactMap { node in node.currentVersion.map { PhotoCopy(id: node.id, versionId: $0.id) } }) == Set(sent), "each as it was sent, and nothing else")
        #expect(there.count == 3 && there.allSatisfy { $0.trashedAt == nil })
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
        // As long as both, and neither. Both asked about at once: a photo with many of its length would never get to the last.
        _ = try here.goes(.send, try await here.look(PhotoRef(id: "2")))
        #expect(here.asked.count == 1)
        #expect(try await here.look() == .settled(Self.one))
        let row = try #require(try await here.row())
        #expect(row.copy.id == old.id)
        _ = try here.goes(.send, try await here.look(PhotoRef(id: "2")))
        #expect(Store.fetched - before == 2, "each of the two read once")
        // Thrown away in HushOS, by a person who sent it with an older app: it doesn't come back.
        let (four, thrown) = (PhotoRef(id: "4"), try await here.send(Data("thrown|home".utf8)))
        try here.says(thrown.id, [:])
        here.trash(thrown.id)
        here.phone.take("4", "thrown|home", "7")
        here.asked = []
        #expect(try await here.look(four) == .settled(four))
        #expect(here.asked.count == 1, "one answer, used to the end")
        // One HushOS can't hand over now may be this very photo: it waits. One that isn't in its store any more is no copy.
        let three = PhotoRef(id: "3")
        let big = try await here.send(Data("quite another|home".utf8))
        try here.says(big.id, [:])
        here.phone.take("3", "quite another|home", "7")
        defer { Store.instead = nil }
        // More than was asked for: said once, not a reason to try again for minutes.
        Store.instead = (206, 1 << 20)
        #expect(try await here.look(three) == .waits(three))
        Store.instead = nil
        func says(_ status: Int, _ code: String?) { here.noAddress = (status, code.map { ["message": "No.", "code": $0] } ?? ["message": "No."]) }
        for (status, code) in [(404, nil), (400, "invalid"), (403, "forbidden")] as [(Int, String?)] {
            says(status, code)
            #expect(try await here.look(three) == .waits(three), "not HushOS's word on the file (\(status))")
        }
        // Nothing gets further with this app, and the person has to hear of it.
        says(426, "outdated")
        await #expect { try await here.look(three) } throws: { if case DriveAPIError.server(426, _) = $0 { true } else { false } }
        for (status, code) in [(404, "not-found"), (409, "not-ready")] {
            says(status, code)
            _ = try here.goes(.send, try await here.look(three))
        }
        here.noAddress = nil
        Store.instead = (404, 0)
        _ = try here.goes(.send, try await here.look(three))
        Store.instead = nil
        // Cut short on the way: asked for again, never taken for a file whose bytes are broken.
        Store.short = 1
        #expect(try await here.look(three) == .settled(three))
        // Signed out between two pieces: the rest is nobody's here.
        let item = try #require(await here.vault.item(big.id))
        await here.vault.setBeforeChunk { [epoch = here.epoch] _ in TemporaryCopies.endAccount(epoch) }
        await #expect(throws: CancellationError.self) { try await here.vault.readThrough(item, versionId: big.versionId) { _ in Issue.record("handed over after the sign-out") } }
    }

    /*
     * The account key was replaced, so no file's code counts any more: the phone goes by what it sent itself. Fails if it fetches
     * its own files to compare them with every new photo of their size, if a file another device changed still passes for the
     * photo that was sent, or if one that went up without its place, or changed on its way, passes for what it isn't.
     */
    @Test func whatThisPhoneSentIsntFetchedToBeCompared() async throws {
        let here = try await Here()
        let two = PhotoRef(id: "2"), three = PhotoRef(id: "3"), four = PhotoRef(id: "4"), five = PhotoRef(id: "5"), six = PhotoRef(id: "6")
        /* The record's own word, coded under a key this account has no more. */
        func codedBefore(_ id: String, _ text: String) async throws {
            _ = try await here.vault.sync()
            let content = try await here.vault.openVersion(try #require(await here.vault.item(id))).content
            var says = photoUnread(name: "IMG_1.HEIC", mime: "image/heic")
            says.fingerprint = base64urlEncode(bytes: Data(SHA256.hash(data: Data(text.utf8))))
            try here.says(id, [photoAttribute(): try photoSeal(details: says, contentKey: content.key, ctx: PhotoContext(workspaceId: here.server.workspace, objectId: content.objectId),
                                                               owner: PhotoOwner(userId: here.server.session.userId, accountKey: try randomBytes(length: 32)))])
        }
        here.phone.take("1", "a|home", "7")
        let sent = try await here.back(.send)
        try await codedBefore(sent.id, "a|home")
        let before = Store.fetched
        here.phone.take("2", "b|home", "7")
        _ = try here.goes(.send, try await here.look(two))
        here.phone.take("3", "a|home", "7")
        #expect(try await here.look(three) == .settled(three))
        #expect(Store.fetched == before, "nothing of its own fetched")
        // Uploaded by hand, and found by its code while that still counted.
        let seven = PhotoRef(id: "7"), eight = PhotoRef(id: "8")
        here.phone.take("7", "d|home", "7")
        let hand = try await here.send(try here.goes(.send, try await here.look(seven)))
        #expect(try await here.look(seven) == .settled(seven))
        try await codedBefore(hand.id, "d|home")
        here.phone.take("8", "e|home", "7")
        _ = try here.goes(.send, try await here.look(eight))
        #expect(Store.fetched == before, "nor what it found there")
        // Another device put other bytes of the same length over it.
        let url = AppGroup.temporary.appendingPathComponent(UUID().uuidString)
        try Data("z|home".utf8).write(to: url)
        defer { try? FileManager.default.removeItem(at: url) }
        let over = try #require(await here.vault.item(sent.id))
        let changed = try await here.vault.upload(fileURL: url, name: "IMG_1.HEIC", mime: "image/heic", in: here.server.a, replacing: over)
        #expect(changed.id == sent.id && changed.photoCopy != sent)
        here.changed(sent.id)
        try await codedBefore(sent.id, "z|home")
        here.phone.take("4", "a|home", "7")
        _ = try here.goes(.send, try await here.look(four))
        #expect(Store.fetched == before + 1, "compared again")
        // Sent without its place, which is shown since: the row has the photo as it is, the file hasn't.
        here.phone.shows = false
        here.phone.take("5", "c|home", "7")
        let blanked = try await here.back(.send, five)
        try await codedBefore(blanked.id, "c")
        here.phone.shows = true
        #expect(try await here.look(five) == .settled(five))
        here.phone.take("6", "c|home", "7")
        _ = try here.goes(.send, try await here.look(six))
    }

    /*
     * Reading a file to compare it goes by the rule for uploads. Fails if gigabytes come down over mobile data, before the look
     * began or once the phone left its Wi-Fi, or if a photo whose file wasn't read passes for one that is there or has to go up.
     */
    @Test func nothingIsReadToBeComparedWhereNothingMayGoUp() async throws {
        let here = try await Here()
        let two = PhotoRef(id: "2"), three = PhotoRef(id: "3"), four = PhotoRef(id: "4")
        here.phone.take("1", "a|home", "7")
        let sent = try await here.back(.send)
        try here.says(try await here.send(Data("b|home".utf8)).id, [:])
        here.phone.take("2", "b|home", "7")
        let (before, questions) = (Store.fetched, here.asked.count)
        here.may = { false }
        #expect(try await here.look(two) == .compares(two))
        #expect(Store.fetched == before && here.asked.count == questions, "nor asked about")
        // A favourite, and a photo that is there by its own file's word: neither needs the file nobody has read.
        here.phone.marks["1"] = "8"
        #expect(try await here.look() == .settled(Self.one))
        here.phone.take("4", "a|home", "7")
        #expect(try await here.look(four) == .settled(four))
        #expect(try Mirror(url: here.file)?.photo(four, at: here.place)?.copy == sent)
        // Nor does a favourite the phone sees without its place, whose file no longer tells it that it is there.
        let five = PhotoRef(id: "5")
        here.phone.take("5", "bb|home", "7")
        _ = try await here.back(.send, five)
        try here.says(try await here.send(Data("cc".utf8)).id, [:])
        here.phone.shows = false
        here.phone.marks["5"] = "8"
        #expect(try await here.look(five) == .hidden(five))
        here.phone.shows = true
        // Two pieces, and no Wi-Fi any more after the first.
        let big = String(repeating: "q", count: 9_000_000)
        try here.says(try await here.send(Data(big.utf8)).id, [:])
        here.phone.take("3", big, "7")
        here.may = { Store.fetched == before }
        #expect(try await here.look(three) == .compares(three))
        #expect(Store.fetched == before + 1, "the first piece alone")
        // It broke off, and what came instead isn't to be used.
        defer { Store.instead = nil }
        Store.instead = (500, 0)
        here.may = { Store.fetched == before + 1 }
        #expect(try await here.look(three) == .compares(three))
        #expect(Store.fetched == before + 2, "not tried again")
        Store.instead = nil
        here.may = { true }
        #expect(try await here.look(two) == .settled(two))
        #expect(try await here.look(three) == .settled(three))
    }

    /*
     * A long video on a Wi-Fi that comes and goes. Fails if it is fetched from its beginning for ever, if a restart of the app
     * forgets the count, if one of the same length behind it is never compared, or if a night doesn't finish it.
     */
    @Test func aFileThatBrokeOffThreeTimesIsLeftForTheNight() async throws {
        let here = try await Here()
        let two = PhotoRef(id: "2")
        let (video, other) = (String(repeating: "q", count: 9_000_000), String(repeating: "r", count: 9_000_000))
        let first = try await here.send(Data(video.utf8))
        try here.says(first.id, [:])
        here.phone.take("1", video, "7")
        let before = Store.fetched
        for time in 1 ... 3 {
            // As the phone loses its Wi-Fi after the first piece.
            here.may = { Store.fetched < before + time }
            #expect(try await here.look() == .compares(Self.one))
            #expect(Store.fetched == before + time)
            try await here.launch()
        }
        here.may = { true }
        #expect(try await here.look() == .compares(Self.one))
        #expect(Store.fetched == before + 3)
        let finder = try await here.finder()
        _ = try await finder.find([Self.one])
        let reads = here.phone.reads
        _ = try await finder.find([Self.one])
        #expect(here.phone.reads == reads, "nothing says that it changed")
        _ = try await finder.find([Self.one], compareAll: true)
        #expect(here.phone.reads == reads + 1, "read all the same when every photo is")
        here.phone.take("2", other, "7")
        let second = try await here.send(Data(other.utf8))
        try here.says(second.id, [:])
        #expect(try await here.look(two) == .settled(two))
        #expect(try here.list().photo(two, at: here.place)?.copy.id == second.id)
        here.again = { _ in true }
        #expect(try await here.look() == .settled(Self.one))
        #expect(try here.list().photoBroken(first.versionId) == 0, "and the count is over")
    }

    /*
     * The session ends in the middle of a file. Fails if the look comes back as if the photo only had to wait: nobody would hear
     * that the session is over.
     */
    @Test func aLookEndsWithItsSession() async throws {
        let here = try await Here()
        let big = String(repeating: "q", count: 9_000_000)
        here.phone.take("1", big, "7")
        try here.says(try await here.send(Data(big.utf8)).id, [:])
        let before = Store.fetched
        let vault = try #require(here.vault)
        here.may = { if Store.fetched > before { vault.close() }; return true }
        await #expect(throws: SessionOver.self) { try await here.look() }
        #expect(Store.fetched == before + 1, "the first piece alone")
    }

    /*
     * One look reads a few files and leaves the rest for the next, or new photos would wait behind a whole library. Fails if
     * everything is read at once, if a large one is never read, or if what was read is read again.
     */
    @Test func oneLookReadsAFewFilesAndTheNextGoesOn() async throws {
        let here = try await Here()
        let two = PhotoRef(id: "2")
        for (at, photo) in [Self.one, two].enumerated() {
            let text = String(repeating: "q", count: (33 << 20) + at)
            here.phone.take(photo.id, text, "7")
            try here.says(try await here.send(Data(text.utf8)).id, [:])
        }
        _ = try await here.vault.sync()
        let start = Store.fetched
        #expect(try await here.finder().find([Self.one, two]) == [.settled(Self.one), .compares(two)])
        let first = Store.fetched - start
        #expect(try await here.finder().find([Self.one, two]) == [.settled(Self.one), .settled(two)])
        #expect(first > 0 && Store.fetched - start == first * 2, "the second alone")
    }

    /*
     * A file that is broken at the server uses up what one look may read. Fails if it does so at every look, so that the photo's
     * own file behind it is never read and the photo never settled.
     */
    @Test func aBrokenFileHoldsUpNoOther() async throws {
        let here = try await Here()
        let text = String(repeating: "q", count: 33 << 20)
        here.phone.take("1", text, "7")
        for _ in 0 ..< 2 { try here.says(try await here.send(Data(text.utf8)).id, [:]) }
        // Whichever is read first comes with its last piece spoiled.
        nonisolated(unsafe) var pieces: [String] = []
        defer { Store.spoils = { _ in false } }
        Store.spoils = { version in
            pieces.append(version)
            return version == pieces[0] && pieces.count { $0 == version } % 5 == 0
        }
        #expect(try await here.look() == .compares(Self.one))
        #expect(pieces.count == 5, "the broken one alone")
        #expect(try await here.look() == .settled(Self.one))
        #expect(pieces.count == 10, "and only once")
    }

    /*
     * Of the photo's own file nobody could say anything, so another as long as it wasn't looked at. Fails if a later answer in the
     * same look, that the first is gone, sends the photo though the second has its very bytes.
     */
    @Test func anAnswerThatComesTooLateSendsNothing() async throws {
        let here = try await Here()
        let two = PhotoRef(id: "2")
        here.phone.take("1", "a|home", "7")
        let sent = try await here.back(.send)
        let other = try await here.send(Data("a|home".utf8))
        try here.says(other.id, [:])
        here.said[sent.id] = ("gone", false)
        here.phone.take("2", "a|home", "7")
        _ = try await here.vault.sync()
        here.asked = []
        here.whileAsked = { [unowned here] in here.refuses = here.asked.count == 1 ? 503 : nil }
        #expect(try await here.finder().find([two]) == [.waits(two)])
        #expect(here.asked.count == 1, "one question")
        #expect(try await here.look(two) == .settled(two))
        #expect(try await here.row(two)?.copy.id == other.id)
    }

    /*
     * Hundreds of files as long as one photo, as raw ones are. Fails if all are asked about or read though the first is the photo,
     * or if one that doesn't count anywhere keeps the photo from going up.
     */
    @Test func manyFilesOfOneLengthAreLookedAtAsFarAsNeeded() async throws {
        let here = try await Here()
        var files: Set<String> = []
        for _ in 0 ..< 201 { files.insert(try await here.send(Data("a|home".utf8)).id) }
        for id in files {
            try here.says(id, [:])
            here.said[id] = ("gone", false)
        }
        here.phone.take("1", "a|home", "7")
        _ = try here.goes(.send, try await here.look())
        #expect(Set(here.asked.flatMap { ($0["items"] as? [[String: String]] ?? []).compactMap { $0["id"] } }) == files, "every one of them")
        (here.asked, here.refuses) = ([], 503)
        #expect(try await here.look() == .waits(Self.one))
        #expect(here.asked.count == 1, "a server that is down is asked once")
        (here.asked, here.said, here.refuses) = ([], [:], nil)
        let before = Store.fetched
        #expect(try await here.look() == .settled(Self.one))
        #expect(here.asked.count == 1 && Store.fetched == before + 1, "one question, one file")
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
        let sent = PhotoSent(mark: "7", fingerprint: "x", blanked: false, hidden: false, lost: nil, owed: [])
        let list = try here.list()
        for at in 0 ..< 201 {
            try here.put(PhotoRef(id: "m\(at)"), ListedPhoto(sent: sent, copy: PhotoCopy(id: UUID().uuidString, versionId: UUID().uuidString), askedAt: here.clock, shared: false), in: list)
        }
        here.clock += 31 * 24 * 60 * 60
        #expect(try await here.finder().recheck(most: 300) == 204, "the month's question")
    }

    /*
     * The phone hid the place, then shows it: what was sent stays as it is, and nothing goes up for the place alone, nor for a
     * favourite after that. Fails if a whole library goes up a second time, or if an edit is passed over.
     */
    @Test func aPlaceThatIsShownLaterSendsNothing() async throws {
        let here = try await Here()
        here.phone.shows = false
        here.phone.take("1", "a|home", "7")
        let blanked = try await here.back(.send)
        here.phone.shows = true
        #expect(try await here.look() == .settled(Self.one))
        let reads = here.phone.reads
        _ = try await here.look()
        #expect(here.phone.reads == reads, "read once for it")
        here.phone.marks["1"] = "8"
        #expect(try await here.look() == .settled(Self.one))
        #expect(try await here.row()?.copy == blanked)
        here.phone.take("1", "b|home", "9")
        _ = try await here.back(.edited)
        #expect(here.server.nodes[blanked.id]?.currentVersion?.id == blanked.versionId)
        #expect(here.files == 2)
        // Edited before the phone had read it with its place: it can't tell, so it isn't passed over.
        let two = PhotoRef(id: "2")
        here.phone.shows = false
        here.phone.take("2", "c|home", "7")
        _ = try await here.back(.send, two)
        here.phone.shows = true
        here.phone.take("2", "d|home", "8")
        _ = try here.goes(.edited, try await here.look(two))
        // Nor can it by a mark that an edit may keep.
        let three = PhotoRef(id: "3")
        here.phone.exact = false
        here.phone.shows = false
        here.phone.take("3", "e|home", "size and date")
        _ = try await here.back(.send, three)
        here.phone.shows = true
        here.phone.take("3", "f|home", "size and date")
        _ = try here.goes(.edited, try await here.look(three))
    }

    /* The month's question answers while a look is under way. Fails if the look writes over it what it had read before. */
    @Test func aLossFoundDuringALookStays() async throws {
        let here = try await Here()
        here.phone.take("1", "a|home", "7")
        let copy = try await here.back(.send)
        here.phone.marks["1"] = "8"
        here.phone.whileReading = { here.lose(Self.one, copy) }
        #expect(try await here.look() == .settled(Self.one))
        here.phone.whileReading = {}
        #expect(try await here.finder().lost() == [.notBackedUp: 1])
        // An edit that HushOS already has: the photo stands at that file from now on, and the original is still lost.
        let two = PhotoRef(id: "2"), three = PhotoRef(id: "3")
        here.phone.take("2", "a2|home", "7")
        let original = try await here.back(.send, two)
        here.phone.take("3", "b2|home", "7")
        _ = try await here.back(.send, three)
        here.phone.take("2", "b2|home", "8")
        here.whileAsked = { here.lose(two, original) }
        #expect(try await here.look(two) == .settled(two))
        here.whileAsked = {}
        #expect(try await here.finder().lost() == [.notBackedUp: 2])
        // Without the list's key nobody could ever tell that those bytes are back: it isn't said for good.
        here.key = try randomBytes(length: 32)
        #expect(try await here.finder().lost() == [.notBackedUp: 1])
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
        here.feed.refusal = 503
        #expect(try await here.finder().find([two]) == [.waits(two)])
        here.feed.refusal = nil
        here.phone.whileReading = {}
        here.phone.take("2", "b2|home", "7")
        _ = try here.goes(.edited, try await here.look(two))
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
        try await here.finder().landed(going, as: try await here.send(going))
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
        #expect(throws: Mirror.PhotosUnkept.self) { try list.photosFollow(era: "library-2", gate: here.gate) }
        #expect(throws: Mirror.PhotosUnkept.self) { try here.put(PhotoRef(id: "2"), row, in: list) }
        #expect(throws: Mirror.PhotosUnkept.self) { try list.photoChecked(Self.one, at: here.place, copy, lost: .missing, askedAt: here.clock, shared: false, gate: here.gate) }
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

    /*
     * Photo backup hears that a photo it sent was trashed, deleted or replaced, before the feed says so. Fails if a copy kept of it
     * still opens in Files without a network, or stays shut once the feed was read to its end.
     */
    @Test(arguments: ["trashed", "gone", "replaced", "there"]) func whatIsSaidOfACopyIsKnownOfTheFile(state: String) async throws {
        try await keeping { here in
            here.phone.take("1", "a|home", "7")
            let copy = try await here.send(try here.goes(.send, try await here.look()))
            _ = try await here.vault.sync()
            let mirror = try #require(Mirror(url: here.file))
            try #require(mirror.chain(here.server.workspace, copy.id) != nil)
            here.said[copy.id] = (state, state != "gone")
            _ = try await here.finder().find([Self.one], compareAll: false)
            #expect(!here.asked.isEmpty)
            #expect((mirror.chain(here.server.workspace, copy.id) != nil) == (state == "there"))
            here.changed(copy.id)
            _ = try await here.vault.sync()
            #expect(mirror.chain(here.server.workspace, copy.id) != nil)
        }
    }

    /* The photo was replaced, and the phone has read the new version since. Fails if HushOS's word on the one that was sent shuts that one too. */
    @Test func aWordOnTheVersionThatWasSentIsNotOnTheNext() async throws {
        try await keeping { here in
            here.phone.take("1", "a|home", "7")
            let copy = try await here.back(.send)
            try here.replace(copy.id)
            _ = try await here.vault.sync()
            let mirror = try #require(Mirror(url: here.file))
            #expect(try await here.finder().there([copy]) == [copy: false])
            let row = try #require(mirror.chain(here.server.workspace, copy.id)?.first)
            #expect(row.currentVersion.map { $0.id != copy.versionId } == true)
        }
    }

    /* A phone that keeps files for when there is no network. */
    private func keeping(_ body: (Here) async throws -> Void) async throws {
        let home = AppGroup.temporary.appendingPathComponent("kept-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: home) }
        try await Offline.$home.withValue(home) {
            let here = try await Here()
            _ = try KeptStore(userId: here.server.session.userId).makeKey(accountKey: here.accountKey, served: try settingsKeyCreate(userId: here.server.session.userId, accountKey: here.accountKey).envelope)
            try await body(here)
        }
    }

    /*
     * The same, and it can't be written down for Files: in the month's question, as a photo is found that nobody sent from here, as a Live
     * Photo's halves are looked for, there where HushOS can't say which version the file has by now, and as the video of a Live Photo asks
     * for its picture and the app is closed right after. Fails if backup stops for it, if it asks without end, if the next question isn't
     * about that photo again, or if Files doesn't know it after that.
     */
    @Test(arguments: ["trashed", "gone", "replaced"], ["month", "found", "halves", "undecided", "closed"]) func whatFilesCouldNotBeToldIsAskedAgain(state: String, how: String) async throws {
        // Found again and not in the Trash, it goes up as another file, and nothing here is of the first.
        if how == "found", state != "trashed" { return }
        try await keeping { here in
            here.phone.take("1", "a|home", "7")
            let copy = how == "found" ? try await here.send(try here.goes(.send, try await here.look())) : try await here.back(.send)
            _ = try await here.vault.sync()
            let mirror = try #require(Mirror(url: here.file)), drive = here.server.workspace
            try #require(mirror.chain(drive, copy.id) != nil)
            here.said[copy.id] = (state, state != "gone")
            try #require(mirror.exec("CREATE TRIGGER full BEFORE INSERT ON documents WHEN NEW.key LIKE 'files-shown:%' BEGIN SELECT RAISE(ABORT, 'full'); END"))
            here.asked = []
            // One for all of it, as a run has.
            var finder = try await here.finder()
            switch how {
            case "month":
                here.clock += 31 * 24 * 60 * 60
                _ = try await finder.recheck(most: 1, more: { here.asked.count < 5 })
                #expect(here.asked.count == 1)
            case "found": #expect(try await finder.find([Self.one]) == [.settled(Self.one)])
            case "undecided":
                here.feed.refusal = 503
                _ = try await finder.kept([Self.one])
                here.feed.refusal = nil
            case "closed": #expect(try await finder.there([copy]) == [copy: false])
            default: _ = try await finder.kept([Self.one])
            }
            #expect(mirror.chain(drive, copy.id) != nil, "nothing stood in its way")
            try #require(mirror.exec("DROP TRIGGER full"))
            if how == "closed" {
                here.feed.refusal = 503
                try await here.launch(whole: false)
                finder = try await here.finder()
            }
            here.asked = []
            // The feed, read to its end, would say how the file is by now.
            here.feed.refusal = 503
            _ = try await finder.recheck()
            #expect(here.asked.count == 1)
            #expect(mirror.chain(drive, copy.id) == nil)
            here.asked = []
            if state != "replaced" {
                _ = try await finder.recheck()
                #expect(here.asked.isEmpty, "asked about twice in a month")
            }
        }
    }

    /* Then HushOS is asked about another photo alone. Fails if what it said of the first is lost. */
    @Test func whatFilesCouldNotBeToldGoesWithTheNextAnswer() async throws {
        try await keeping { here in
            here.phone.take("1", "a|home", "7")
            here.phone.take("2", "b|home", "8")
            let (first, second) = (try await here.back(.send), try await here.back(.send, PhotoRef(id: "2")))
            _ = try await here.vault.sync()
            let mirror = try #require(Mirror(url: here.file))
            here.said[first.id] = ("trashed", true)
            try #require(mirror.exec("CREATE TRIGGER full BEFORE INSERT ON documents WHEN NEW.key LIKE 'files-shown:%' BEGIN SELECT RAISE(ABORT, 'full'); END"))
            #expect(try await here.finder().there([first]) == [first: false])
            try #require(mirror.chain(here.server.workspace, first.id) != nil)
            try #require(mirror.exec("DROP TRIGGER full"))
            #expect(try await here.finder().there([second]) == [second: true])
            #expect(mirror.chain(here.server.workspace, first.id) == nil)
        }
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

    /* Without the whole tree as it is now nobody knows what is there: her other phone sent the photo a moment ago. Fails if it is sent twice. */
    @Test func nothingIsDecidedWithoutTheTree() async throws {
        let here = try await Here()
        here.phone.take("1", "a|home", "7")
        let going = try here.goes(.send, try await here.look())
        let this = here.vault
        try await here.launch()
        _ = try await here.send(going)
        here.vault = this
        here.feed.refusal = 503
        #expect(try await here.finder().find([Self.one]) == [.waits(Self.one)])
        here.feed.refusal = nil
        #expect(try await here.finder().find([Self.one]) == [.settled(Self.one)])
        #expect(here.files == 1)
        // Just started, and nothing opened yet.
        try await here.launch(whole: false)
        here.feed.refusal = 503
        here.phone.take("2", "b|home", "7")
        #expect(try await here.finder().find([PhotoRef(id: "2")]) == [.waits(PhotoRef(id: "2"))])
        // A folder nobody told this phone of, in its first fill: what is in it may be the photo.
        here.feed.refusal = nil
        here.file = AppGroup.temporary.appendingPathComponent("mirror-\(UUID().uuidString).sqlite")
        here.feed.hide([here.server.b])
        try await here.launch(whole: false)
        _ = await here.vault.buildCatalogue()
        // The feed was read afresh for it and doesn't name it either: that is how HushOS has it.
        #expect(try await here.finder().find([PhotoRef(id: "2")]) == [.mayBeThere(PhotoRef(id: "2"))])
        here.changed(here.server.b)
        _ = try here.goes(.send, try #require(try await here.finder().find([PhotoRef(id: "2")]).first))
    }

    /* A file that doesn't open here may be the photo, and one whose name opens and whose version doesn't. Fails if it goes up beside it. */
    @Test func aFileThatDoesNotOpenMayBeThePhoto() async throws {
        let here = try await Here()
        here.phone.take("1", "a|home", "7")
        let id = try await here.send(try here.goes(.send, try await here.look())).id
        let sent = try #require(here.server.nodes[id])
        var version = try #require(sent.currentVersion)
        let (signer, signature) = (version.signer, version.signature)
        version = VersionView(id: version.id, objectId: version.objectId, contentKeyEnvelope: String(version.contentKeyEnvelope.reversed()), status: version.status,
                              contentSuite: version.contentSuite, chunkCount: version.chunkCount, contentNonce: version.contentNonce, plaintextSize: nil,
                              ciphertextSize: version.ciphertextSize, readyAt: version.readyAt)
        (version.signer, version.signature) = (signer, signature)
        here.server.nodes[id] = sent.with(version: version)
        try here.says(id, [:])
        #expect(try await here.look() == .mayBeThere(Self.one))
        // One of another length says nothing of the first, nor the first of it.
        let two = PhotoRef(id: "2")
        here.phone.take("2", String(repeating: "another length", count: 20000), "7")
        let other = try await here.send(try here.goes(.send, try await here.look(two))).id
        here.server.damage(other)
        here.changed(other)
        #expect(try await here.finder().find([Self.one, two]) == [.mayBeThere(Self.one), .mayBeThere(two)])
        here.server.nodes[id] = sent
        here.server.damage(id)
        here.changed(id)
        #expect(try await here.look() == .mayBeThere(Self.one))
        #expect(try await here.row() == nil, "nothing is known of it")
        here.bury(id)
        _ = try here.goes(.send, try await here.look())
    }

    /* In a folder of her own that others can open, the same picture from one of them is theirs to delete. Fails if hers counts as backed up by it. */
    @Test func inASharedFolderOnlyHerOwnCopyCounts() async throws {
        let here = try await Here()
        here.phone.take("1", "a|home", "7")
        let copy = try await here.send(try here.goes(.send, try await here.look(at: here.shared)))
        let hers = try #require(here.server.nodes[copy.id])
        var theirs = try #require(hers.currentVersion)
        theirs.signer = Signer(id: UUID().uuidString.lowercased())
        here.server.nodes[copy.id] = hers.with(version: theirs)
        here.changed(copy.id)
        _ = try here.goes(.send, try await here.look(at: here.shared))
        here.server.nodes[copy.id] = hers
        here.changed(copy.id)
        #expect(try await here.look(at: here.shared) == .settled(Self.one))
    }

    /*
     * Sent, the phone stopped before its list had it, and somebody threw it away in a folder others can open. Not argued with, and
     * said now. Fails if it counts as backed up for a month.
     */
    @Test func aMatchInASharedTrashIsLostAtOnce() async throws {
        let here = try await Here()
        here.phone.take("1", "a|home", "7")
        here.trash(try await here.send(try here.goes(.send, try await here.look(at: here.shared))).id)
        #expect(try await here.look(at: here.shared) == .settled(Self.one))
        #expect(try await here.finder(here.shared).lost() == [.lostThere: 1])
        #expect(try await here.look(at: here.shared) == .settled(Self.one), "not sent again")
    }

    /* One photo nobody can say anything of now. Fails if those behind it are never asked about. */
    @Test func aPhotoThatCantBeDecidedHoldsUpNoOther() async throws {
        let here = try await Here()
        here.phone.take("1", "a|home", "7")
        here.phone.take("2", "b|home", "7")
        let first = try await here.back(.send)
        here.clock += 1
        let second = try await here.back(.send, PhotoRef(id: "2"))
        // The phone still knows the version it asked about, so whose the new one is can't be told.
        here.said = [first.id: ("replaced", true), second.id: ("missing", true)]
        here.clock += 31 * 24 * 60 * 60
        #expect(try await here.finder().recheck(most: 1) == 0)
        here.clock += 1
        #expect(try await here.finder().recheck(most: 1) == 1)
        #expect(try await here.finder().lost() == [.notBackedUp: 1])
        here.asked = []
        _ = try await here.finder().recheck()
        let asked: [[String: String]] = here.asked.flatMap { $0["items"] as? [[String: String]] ?? [] }
        #expect(asked.map { $0["id"] } == [first.id], "still due")
    }

    /*
     * More are due than one question takes. Fails if it ends after the first while there is time for more, if it goes on when
     * there is none, or if it asks for ever about one nobody can say anything of.
     */
    @Test func theMonthsQuestionGoesOnWhileThereIsTime() async throws {
        let here = try await Here()
        for (at, id) in ["1", "2", "3", "4"].enumerated() {
            here.phone.take(id, "\(id)|home", "7")
            let copy = try await here.back(.send, PhotoRef(id: id))
            if at == 1 { here.said = [copy.id: ("replaced", true)] }
            here.clock += 1
        }
        here.clock += 31 * 24 * 60 * 60
        here.asked = []
        #expect(try await here.finder().recheck(most: 1, since: here.clock) == 1)
        #expect(try await here.finder().recheck(most: 1, since: here.clock, more: { true }) == 2)
        #expect(here.asked.count == 4)
        // Another month, by a caller that names no beginning.
        here.clock += 31 * 24 * 60 * 60
        #expect(try await here.finder().recheck(most: 1, more: { here.asked.count < 20 }) == 3)
        #expect(here.asked.count == 8)
    }

    /* A lost file goes back where it was, not where somebody has moved it out of since. */
    @Test func aLostFileIsJudgedWhereItIsNow() async throws {
        let here = try await Here()
        here.phone.take("1", "a|home", "7")
        let copy = try await here.back(.send)
        let (row, folder) = (try #require(here.server.nodes[copy.id]), try #require(here.server.nodes[here.server.b]))
        let wrapped = try nodeWrap(ctx: NodeKeyContext(workspaceId: here.server.workspace, nodeId: copy.id, parentId: folder.id, parentKeyEpoch: folder.keyEpoch, keyEpoch: row.keyEpoch),
                                   parentKey: try here.server.serverKeyForTests(folder.id), nodeKey: try here.server.serverKeyForTests(copy.id))
        here.server.nodes[copy.id] = row.placed(folder.id, parentKeyEpoch: folder.keyEpoch, keyEnvelope: base64urlEncode(bytes: wrapped), changeSeq: 0)
        here.changed(copy.id)
        here.said[copy.id] = ("missing", true)
        here.clock += 31 * 24 * 60 * 60
        here.feed.refusal = 503
        #expect(try await here.finder().recheck() == 0, "nobody knows where it is, so it is asked again")
        here.feed.refusal = nil
        #expect(try await here.finder().recheck() == 1)
        #expect(try await here.finder().lost() == [.notBackedUp: 1])
        #expect(try await here.look() == .settled(Self.one), "not put back")
    }

    /* Signed out while a photo is on its way: its landing isn't written into what the next account finds. */
    @Test func nothingIsWrittenAfterTheSignOut() async throws {
        let here = try await Here()
        here.phone.take("1", "a|home", "7")
        let finder = try await here.finder()
        let found = try #require(try await finder.find([Self.one]).first)
        let going = try here.goes(.send, found)
        let copy = try await here.send(going)
        TemporaryCopies.endAccount(here.epoch)
        await #expect(throws: (any Error).self) { try await finder.landed(going, as: copy) }
        #expect(try await here.row() == nil)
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
        try await here.finder().landed(again, as: copy)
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
        try await here.finder().landed(edit, as: try await here.send(edit))
        #expect(try await here.look() == .settled(Self.one))
        #expect(try await here.finder().lost() == [.notBackedUp: 1])
        here.phone.take("1", "c|home", "9")
        _ = try await here.back(.edited)
        #expect(try await here.finder().lost() == [.notBackedUp: 1])
        here.phone.take("1", "a|home", "10")
        let undone = try here.goes(.edited, try await here.look())
        try await here.finder().landed(undone, as: try await here.send(undone))
        #expect(try await here.finder().lost() == [:])
    }

    /*
     * What was lost is an earlier picture of the photo, and it is back without this phone: another one sent it. Fails if it is
     * said to be lost for good, or is taken off by the very file that was lost.
     */
    @Test func aLossIsOverWhenAnotherPhoneSendsThePhoto() async throws {
        let here = try await Here()
        here.phone.take("1", "a|home", "7")
        let original = try await here.back(.send)
        here.said[original.id] = ("missing", true)
        _ = try await here.month()
        here.phone.take("1", "b|home", "8")
        _ = try await here.back(.edited)
        func later(_ id: String) async throws -> [PhotoLoss: Int] {
            here.phone.take(id, id + "|home", "7")
            _ = try await here.look(PhotoRef(id: id))
            return try await here.finder().lost()
        }
        #expect(try await later("2") == [.notBackedUp: 1])
        let another = try await here.send(Data("a|home".utf8))
        here.said[another.id] = ("gone", false)
        #expect(try await later("3") == [.notBackedUp: 1])
        here.said[another.id] = nil
        #expect(try await later("4") == [:])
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
        try await here.finder().landed(going, as: try await here.send(going))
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

extension FakeDrive {
    /* `id`'s record as this account's other device leaves it. */
    func says(_ id: String, _ attributes: [String: String]) throws {
        let old = try #require(nodes[id])
        let version = old.metadataVersion + 1
        let sealed = try metadataSeal(ctx: MetadataContext(workspaceId: workspace, nodeId: id, metadataVersion: version), nodeKey: try serverKeyForTests(id),
                                      metadata: NodeMetadata(name: "IMG_1.HEIC", mime: "image/heic", size: nil, modified: nil, attributes: attributes))
        var node = NodeView(id: old.id, workspaceId: old.workspaceId, parentId: old.parentId, kind: old.kind, keyEpoch: old.keyEpoch, parentKeyEpoch: old.parentKeyEpoch,
                            keyEnvelope: old.keyEnvelope, metadataVersion: version, metadataEnvelope: base64urlEncode(bytes: sealed), currentVersion: old.currentVersion,
                            trashedAt: nil, changeSeq: nil, createdAt: nil, updatedAt: nil)
        node.metadataSigner = writer
        node.metadataSignature = base64urlEncode(bytes: try metadataSign(
            signingSeed: identity.signingSeed, statement: MetadataStatement(workspaceId: workspace, nodeId: id, kind: .file, metadataVersion: version), metadataEnvelope: sealed))
        nodes[id] = node
    }
}

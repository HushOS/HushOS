import CryptoKit
import Foundation
import HushOSCore
import Synchronization
import Testing
@testable import HushOSKit

/*
 * A run of photo backup from end to end (BackupRun.swift), against the fake server and a stand-in for iOS, which sends what it
 * was given also while no run goes on. Going wrong it leaves photos out and says it is done, sends a video over and over, or
 * shows photos to somebody nobody said yes to. What is decided about one photo is held in PhotoFinderTests, and how a batch is
 * sent in BackupUploadsTests; Android's twin is BackupRunTest.kt.
 */
extension OnFakeDrive {
@Suite struct BackupRunTests {
    private final class Phone: BackupPhone, @unchecked Sendable {
        var state = BackupNow(online: true, costly: false, low: false, asked: false)
        var mobileData = false
        var charging = false
        var hour = 12
        var room: UInt64?
        func now() -> BackupNow { state }
    }

    private final class Gallery: PhotoLibrary, @unchecked Sendable {
        var photos: [String: (bytes: Data, day: Int)] = [:]
        /* Of Live Photos; nil where Photos holds none. */
        var videos: [String: Data?] = [:]
        var broken: Set<String> = []
        /* Listed, and gone as they are opened; `unmarked`: also as their marks are asked for. */
        var vanished: Set<String> = []
        var unmarked = false
        var reads = 0
        /* Which were read, in order: their ids, with the role of a video. */
        var asked: [String] = []
        var era: String { "library-1" }
        var source = "the phone"
        var exact = true
        /* The library names each photo twice. */
        var doubled = false
        /* It says how large each picture is. */
        var sizes = true
        /* Those that were edited before backup ever saw them. */
        var edited: Set<String> = []
        /* Those it can't list yet. */
        var unnamed: [String] = []
        /* Whether an original may come down from iCloud. */
        private(set) var loads: @Sendable () -> Bool = { true }
        func loads(_ may: @escaping @Sendable () -> Bool) async { loads = may }
        func unlisted() async -> [PhotoRef] { unnamed.map { PhotoRef(id: $0) } }
        /* What the original of some is called once they are edited. */
        var originals: [String: PhotoRef] = [:]
        /* The names of some; else they are named by their ids. */
        var names: [String: String] = [:]
        /* Whether its so-manieth reading breaks in the middle, the first being 1. */
        var tears: (Int) -> Bool = { _ in false }
        /* How many bytes its so-manieth reading leaves off at the end, the first being 1. */
        var short: (Int) -> Int = { _ in 0 }
        var whileRead: () async throws -> Void = {}
        /* Those that were taken from it. */
        private(set) var pieces = 0
        /* Once each is taken: of which photo, and its so-manieth. */
        var given: (String, Int) -> Void = { _, _ in }
        private var ofEach: [String: Int] = [:]
        func whole() async -> Bool { true }
        var marks: [String: String] = [:]
        var whileMarked: () -> Void = {}
        /* As all of them are gone through. */
        var whileListed: () -> Void = {}
        func mark(of photo: PhotoRef) async -> String? {
            whileMarked()
            return photos[photo.id] == nil || unmarked && vanished.contains(photo.id) ? nil : marks[photo.id + photo.role] ?? "1"
        }
        func read(_ photo: PhotoRef, into take: @escaping @Sendable (Data) throws -> Void) async throws {
            if vanished.contains(photo.id) { throw NoSuchPhoto() }
            if broken.contains(photo.id + photo.role) { throw URLError(.notConnectedToInternet) }
            guard let bytes = photo.role == PhotoRef.video ? videos[photo.id] ?? nil : photos[photo.id]?.bytes else { throw NoSuchPhoto() }
            reads += 1
            asked.append(photo.id + photo.role)
            let end = tears(reads) ? bytes.count / 2 : bytes.count - short(reads)
            try await whileRead()
            for at in stride(from: 0, to: max(end, 1), by: 1_000_003) {
                try take(bytes[at ..< min(at + 1_000_003, end)])
                pieces += 1
                ofEach[photo.id, default: 0] += 1
                given(photo.id, ofEach[photo.id]!)
            }
        }
        /* Whether it gives a file at its so-manieth opening, the first being 1. */
        var opens: (Int) -> Bool = { _ in true }
        var opened = 0
        let folder = AppGroup.temporary.appendingPathComponent("library-\(UUID().uuidString)")
        func file(of photo: PhotoRef) async throws -> PhotoFile? {
            guard !vanished.contains(photo.id), let bytes = photos[photo.id]?.bytes else { throw NoSuchPhoto() }
            opened += 1
            if !opens(opened) { return nil }
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            let url = folder.appendingPathComponent(photo.id)
            try bytes.write(to: url)
            return PhotoFile(url: url)
        }
        deinit { try? FileManager.default.removeItem(at: folder) }
        /* `day`: when it was taken, the newest having the highest. */
        func take(_ id: String, _ bytes: Data, _ day: Int) { photos[id] = (bytes, day) }
        func take(_ id: String, _ text: String, _ day: Int) { take(id, Data(text.utf8), day) }
        func listed() -> [PickedPhoto] {
            (doubled ? Array(photos) + Array(photos) : Array(photos)).map { id, its in
                PickedPhoto(photo: PhotoRef(id: id), name: names[id] ?? "\(id).HEIC", mime: names[id]?.hasSuffix(".MOV") == true ? "video/quicktime" : "image/heic", size: sizes ? UInt64(its.bytes.count) : nil, modified: Date(timeIntervalSince1970: Double(1_700_000_000 + its.day * 86_400)),
                            video: videos[id].map { $0 == nil ? .missing : .beside(mime: "video/quicktime") }, edited: edited.contains(id), original: originals[id])
            }
        }
    }

    /* iOS: it keeps what it was given over starts of the app. */
    private final class System: BackupCarrier, @unchecked Sendable {
        private let lock = NSLock()
        private let root = AppGroup.temporary.appendingPathComponent("system-\(UUID().uuidString)")
        private var given: [(id: String, urls: [Int: String])] = []
        private var states: [String: BackupCarried] = [:]
        let api: DriveAPI
        /* How many uploads it sent, by their files. */
        private(set) var sent = 0
        private(set) var overMobile: Set<Bool> = []
        /* The most uploads it ever had to send at once. */
        private(set) var most = 0
        /* The most parts that ever were on the phone at once, and those that were sent, in order. */
        private(set) var mostParts = 0
        private(set) var puts: [String] = []
        /* It says once more what it said of an upload before it was told to forget it. */
        func says(_ uploadId: String, _ its: BackupCarried) { lock.withLock { states[uploadId] = its } }
        var loses = false
        /* The first sent is 1. */
        var losesOnly: Set<Int> = []
        /* The parts that are at the store all the same of one it loses, by their numbers. */
        var keeps: Set<Int> = []
        /* Those it can't send now. */
        var stuck: Set<String> = []
        private(set) var sessions: Set<String> = []
        var whileAsked: () -> Void = {}
        /* As it is about to take an upload, and once it has said that it does. */
        var whileWaited: () throws -> Void = {}
        var whileGiven: () throws -> Void = {}
        var whileSending: () throws -> Void = {}

        init(_ api: DriveAPI) { self.api = api }
        deinit { try? FileManager.default.removeItem(at: root) }

        func directory(for uploadId: String) -> URL {
            whileAsked()
            return root.appendingPathComponent(uploadId)
        }
        func carry(_ uploadId: String, in space: String, family: Bool, urls: [Int: String], mobileData: Bool, for session: String, asking: () throws -> Void) async throws {
            try whileWaited()
            try asking()
            try whileGiven()
            try Task.checkCancellation()
            let parts = files.reduce(0) { $0 + ((try? FileManager.default.contentsOfDirectory(atPath: root.appendingPathComponent($1).path).count) ?? 0) }
            lock.withLock {
                mostParts = max(mostParts, parts)
                given.append((uploadId, urls))
                states[uploadId] = .going
                overMobile.insert(mobileData)
                sessions.insert(session)
                most = max(most, given.count)
            }
        }
        /* It can't say what it has. */
        var silent = false
        var whileCarried: () -> Void = {}
        func carried() async -> [String: BackupCarried]? {
            defer { whileCarried() }
            return lock.withLock { silent ? nil : states }
        }
        /* The last word on mobile data. */
        var mobileData: Bool?
        func use(mobileData: Bool) async { lock.withLock { self.mobileData = mobileData } }
        /* How many times it was asked what it has, to let go of any. */
        private(set) var forgot = 0
        /* The most parts of one upload that were there and never handed over. */
        private(set) var wasted = 0
        func forget(_ uploadIds: [String]) async {
            for id in uploadIds where lock.withLock({ states[id] == nil }) { wasted = max(wasted, (try? FileManager.default.contentsOfDirectory(atPath: directory(for: id).path).count) ?? 0) }
            lock.withLock {
                forgot += uploadIds.isEmpty ? 0 : 1
                for id in uploadIds { states[id] = nil }
                given.removeAll { uploadIds.contains($0.id) }
            }
            for id in uploadIds { try? FileManager.default.removeItem(at: directory(for: id)) }
        }

        /* Sends up to so many. */
        func goesOn(_ count: Int = 50) async throws {
            for _ in 0 ..< count {
                guard let next = lock.withLock({ given.firstIndex { !stuck.contains($0.id) }.map { given.remove(at: $0) } }) else { return }
                try whileSending()
                var etags: [String] = []
                for part in next.urls.keys.sorted() {
                    let url = try #require(next.urls[part].flatMap(URL.init(string:)))
                    _ = try await api.putPart(url, data: try Data(contentsOf: directory(for: next.id).appendingPathComponent("part-\(part)")))
                    etags.append("etag \(part)")
                    lock.withLock { puts.append("\(next.id)/\(part)") }
                }
                lock.withLock {
                    sent += 1
                    states[next.id] = loses || losesOnly.contains(sent) ? .lost(Dictionary(uniqueKeysWithValues: zip(next.urls.keys.sorted(), etags)).filter { keeps.contains($0.key) }) : .sent(etags)
                }
            }
        }
        var files: [String] { ((try? FileManager.default.contentsOfDirectory(atPath: root.path)) ?? []) }
        /* How long the so-manieth part of anything is that lies here. */
        func size(ofPart part: Int) -> Int? {
            files.compactMap { (try? FileManager.default.attributesOfItem(atPath: root.appendingPathComponent("\($0)/part-\(part)").path))?[.size] as? Int }.max()
        }
    }

    /* This phone, its account and the server. */
    private final class Here: @unchecked Sendable {
        let account: OwedWritesTests.Account
        let served: BackupRecordTests.Served
        let routes: BatchRoutes
        let gallery = Gallery()
        let phone = Phone()
        let system: System
        private let file = AppGroup.temporary.appendingPathComponent("mirror-\(UUID().uuidString).sqlite")
        /* Another one: a phone that knows nothing of what was sent. */
        var key: Data
        private(set) var vault: Vault!
        /* Of the vault that is open now. */
        private(set) var epoch = CopyEpoch()
        private var seq = 100
        /* It gives no answer to what changed, so nobody knows what is there now. */
        var down = false { didSet { account.feed.cap = down ? 0 : 10_000 } }
        /* It says nothing of what became of a file. */
        var unasked = false
        /* What it says of files besides, by their ids. */
        var states: [String: String] = [:]
        /* How many it was asked about, a question at a time. */
        private(set) var asked: [Int] = []
        /* As it is asked for the backup record. */
        var onRecord: () throws -> Void = {}
        /* Its answer to who can open the folder. */
        var away: (Int, [String: Any])?
        private var began = Date(timeIntervalSince1970: 1_800_000_000)
        private lazy var clock = began
        func later(days: Double) { (began, clock) = (clock + days * 86_400, clock + days * 86_400) }

        var server: FakeDrive { account.feed.drive }
        var place: BackupPlace { BackupPlace(space: server.workspace, folder: server.a) }

        /* `chosen`: it backs up already. */
        init(chosen: Bool = true) async throws {
            account = try await OwedWritesTests().account()
            let server = account.feed.drive
            account.feed.cap = 10_000
            // The fake's own files are photos of nobody's.
            for id in [server.f, server.g] { account.feed.bury(id, at: 50) }
            served = BackupRecordTests.Served(server)
            routes = BatchRoutes(folder: { server.nodes[$0] }) { path, body in
                (try? server.answerLater("POST", parts: ["api", "drive"] + path.split(separator: "/").map(String.init), body: JSONSerialization.data(withJSONObject: body))) ?? (500, [:])
            }
            system = System(DriveAPI(session: server.session, configuration: FeedServer.configuration))
            key = try randomBytes(length: 32)
            routes.takesPlace = { second, first in server.uploads[first] = server.uploads.removeValue(forKey: second) }
            let record = server.intercept
            server.intercept = { [unowned self] method, path, body in try answer(method, path, body) ?? record?(method, path, body) }
            try BackupRecordTests.Phone(account: account, served: served).noted([])
            try await launch()
            let place = place
            if chosen { #expect(try await vault.chooseBackup(name: "Phone") { $0 = [place] } == .saved) }
        }
        /* What it has shown while nobody looked, in order. `shows`: notices are allowed, and HushOS isn't on the screen. */
        final class Notices: BackupNotices {
            let said = Mutex<[String]>([]), shows = Mutex(true)
            /* As it is about to. */
            nonisolated(unsafe) var before: () -> Void = {}
            private func says(_ word: String, _ account: FamilyCopyGate) -> Bool {
                before()
                return (try? account.perform { said.withLock { $0.append(word) } }) != nil
            }
            func asks(for account: FamilyCopyGate) async -> Bool { shows.withLock(\.self) && says("asks", account) }
            func wentThrough(for account: FamilyCopyGate) async { _ = says("through", account) }
            func off(for account: FamilyCopyGate) async { _ = says("off", account) }
        }
        let notices = Notices()
        /* What the screens ask, over the same phone. */
        var desk: BackupDesk {
            BackupDesk(vault, gallery, photos: { [gallery] in
                try $0()
                gallery.whileListed()
                try $0()
                return gallery.listed()
            }, carrier: system, phone: { [phone] mobile, _ in Chosen(phone: phone, mobile: mobile) }, notices: notices, name: { "Phone" }, key: key) { [unowned self] vault, _, place, phone, _ in
                made(at: place, by: vault, as: phone)
            }
        }
        private struct Chosen: BackupPhone {
            let phone: Phone
            let mobile: @Sendable () -> Bool
            func now() -> BackupNow { phone.now() }
            var mobileData: Bool { mobile() }
            var charging: Bool { phone.charging }
            var hour: Int { phone.hour }
            var room: UInt64? { phone.room }
        }

        private func answer(_ method: String, _ path: [String], _ body: [String: Any]) throws -> (Int, Any)? {
            if method == "GET", path.suffix(2) == ["documents", "backup"] { try onRecord() }
            if let away, method == "GET", path.suffix(2) == [server.a, "children"] { return away }
            if path.suffix(2) == ["copies", "check"] {
                if unasked { return (503, ["message": "Down."]) }
                asked.append((body["items"] as? [Any])?.count ?? 0)
                return (200, ["results": (body["items"] as? [[String: String]] ?? []).map { ["id": $0["id"]!, "state": states[$0["id"]!] ?? (server.nodes[$0["id"]!] == nil ? "gone" : "there"), "placed": true] as [String: Any] }])
            }
            if method == "GET", path.count == 5, path[2] == "versions", path[4] == "url" {
                return (200, ["url": "https://drive.test/objects/\(path[3])", "expiresAt": "2099-01-01T00:00:00Z"] as [String: Any])
            }
            guard let reply = try routes.answer(method, Array(path.dropFirst(2)), body) else { return nil }
            // What became a file is in the feed, as anybody's is.
            for one in (reply.1 as? [String: Any])?["results"] as? [[String: Any]] ?? [] where one["status"] as? String == "completed" {
                if let id = (one["node"] as? [String: Any])?["id"] as? String { changed(id) }
            }
            return reply
        }
        func bury(_ id: String) {
            server.nodes[id] = nil
            seq += 1
            account.feed.bury(id, at: seq)
        }
        func changed(_ id: String) { seq += 1; account.feed.show(id, at: seq) }

        /* The app as its next launch finds this phone: what is on disk. */
        func launch() async throws {
            let configuration = URLSessionConfiguration.ephemeral
            configuration.protocolClasses = [PhotoFinderTests.Store.self]
            epoch = CopyEpoch()
            vault = Vault(api: DriveAPI(session: server.session, configuration: configuration), session: server.session, account: epoch)
            await vault.adopt(workspace: WorkspaceView(workspaceId: server.workspace, changeSeq: nil, grant: nil, root: server.nodes[server.root]), key: server.workspaceKey)
            await vault.adopt(identity: server.identity)
            await vault.adopt(signers: try server.ownerTrusts())
            await vault.adopt(accountKey: account.root)
            await vault.useMirror(try #require(Mirror(url: file)), page: 100)
            await vault.backUp(as: BackupRecordTests.phone)
            await vault.quick()
            #expect(await vault.buildCatalogue())
        }

        func made(at place: BackupPlace? = nil, by vault: Vault? = nil, as phone: (any BackupPhone)? = nil, thumbnail: @escaping @Sendable (URL, String, String?) async -> Data? = { _, _, _ in nil }, rest: (@Sendable () async throws -> Void)? = nil) -> BackupRun {
            BackupRun(vault ?? self.vault, gallery, to: place ?? self.place, phone: phone ?? self.phone, carrier: system, key: key, waves: { [self] in waves($0, $1) }, now: { [self] in clock }, thumbnail: thumbnail, rest: rest ?? { [self] in
                clock += 5
                // Hours of nothing: a run that never ends is red, and doesn't hold up the others.
                if clock.timeIntervalSince(began) > 50_000 { throw URLError(.timedOut) }
                try await system.goesOn()
            })
        }
        func run(at place: BackupPlace? = nil, newer: @escaping @Sendable () -> Bool = { false }, rest: (@Sendable () async throws -> Void)? = nil) async throws -> BackupRan {
            let ran = try await made(at: place, rest: rest).run({ [self] in gallery.listed() }, newer: newer)
            return try #require(ran)
        }
        /* How many parts of a large video are sealed at once, on a phone with so much free and so many left. */
        var waves: @Sendable (UInt64, UInt64) -> UInt64 = { _, left in min(left, 3) }
        /* Whether that is the one file of its name in HushOS, byte for byte, and was put together of its parts in order. */
        func landed(_ name: String, _ video: Data) async throws -> Bool {
            _ = try await vault.listChildren(of: server.a)
            var ids: [String] = []
            for node in server.nodes.values where node.parentId == server.a && node.currentVersion != nil { if await vault.item(node.id)?.name == name { ids.append(node.id) } }
            guard ids.count == 1 else { return false }
            let url = AppGroup.temporary.appendingPathComponent("landed-\(UUID().uuidString)")
            defer { try? FileManager.default.removeItem(at: url) }
            try await vault.download(ids[0], to: url)
            for one in routes.asked.filter({ $0.step == "complete-batch" }).flatMap({ $0.body["uploads"] as? [[String: Any]] ?? [] }) {
                let etags = (one["parts"] as? [[String: Any]] ?? []).compactMap { $0["etag"] as? String }
                if etags != (1 ... etags.count).map({ "etag \($0)" }) { return false }
            }
            return try Data(contentsOf: url) == video
        }

        /* The folder's photos as another device of the account opens them, in the order they were begun. */
        func there() async throws -> [String] {
            let other = try await RotationTests().readyVault(server)
            FakeDrive.current = server
            _ = try await other.listChildren(of: server.a)
            var names: [String] = []
            for begun in server.begins {
                guard let id = (begun["node"] as? [String: Any])?["id"] as? String, server.nodes[id]?.currentVersion != nil, let item = await other.item(id) else { continue }
                if !names.contains(item.name) { names.append(item.name) }
            }
            return names.map { String($0.prefix { $0 != "." }) }
        }
        struct File: Equatable { let name: String, half: PhotoHalf.Part?, pair: String? }
        /* The same, with what each says of itself as half of a Live Photo. */
        func files(in folder: String? = nil) async throws -> [File] {
            let other = try await RotationTests().readyVault(server)
            await other.adopt(accountKey: account.root)
            FakeDrive.current = server
            var files: [File] = []
            let folder = folder ?? server.a
            // Before the listing: a pass may still be running, and what lands after it isn't in there.
            let landed = server.nodes.values.filter { $0.parentId == folder && $0.currentVersion != nil && ![server.f, server.g].contains($0.id) }
            _ = try await other.listChildren(of: folder)
            for node in landed {
                let item = try #require(await other.item(node.id))
                switch await other.ownPhoto(of: item)?.pair {
                case .liveStill(let id): files.append(File(name: item.name, half: .picture, pair: id))
                case .liveVideo(let id): files.append(File(name: item.name, half: .video, pair: id))
                default: files.append(File(name: item.name, half: nil, pair: nil))
                }
            }
            return files.sorted { ($0.name, $0.pair ?? "") < ($1.name, $1.pair ?? "") }
        }
        func id(of name: String) async throws -> String {
            let other = try await RotationTests().readyVault(server)
            FakeDrive.current = server
            for item in try await other.listChildren(of: server.a).children { if await other.item(item.id)?.name == name { return item.id } }
            throw NoSuchPhoto()
        }
        /* The person wants it sent as `ran` held it back. */
        func anyway(_ id: String, _ ran: BackupRan) async throws {
            let photo = PhotoRef(id: id)
            try await vault.backUpAnyway([photo: try #require(ran.photos[photo]?.held)], to: place, key: key)
        }
        private var target: PhotoTarget { PhotoTarget(space: place.space, folder: place.folder, open: false) }
        /* Taken out and chosen again, in one moment. */
        func chosenAgain(_ gate: FamilyCopyGate) throws {
            let mirror = try mirror(), name = "backup:\(server.session.userId)"
            try mirror.putBackup(name, try #require(mirror.document(name)), leaving: [target], gate: gate)
        }
        /* So many photos that were sent long ago, and are neither on the phone any more nor in HushOS. */
        func old(_ count: Int) async throws {
            let mirror = try mirror(), gate = await vault.copyGate(familyWorkspace: nil)
            for n in 1 ... count {
                try mirror.changePhoto(PhotoRef(id: "old \(n)"), at: target, era: gallery.era, gate: gate) { _ in
                    ListedPhoto(sent: PhotoSent(mark: "1", fingerprint: "old \(n)", blanked: false, hidden: false, lost: nil, owed: []),
                                copy: PhotoCopy(id: UUID().uuidString.lowercased(), versionId: UUID().uuidString.lowercased()), askedAt: Date(timeIntervalSince1970: Double(n)), shared: false)
                }
            }
        }
        /* The parts of how many files each request to make files named. */
        var finished: [Int] { routes.asked.filter { $0.step == "complete-batch" }.map { ($0.body["uploads"] as? [Any])?.count ?? 0 } }
        func share() {
            served.share(server.a, with: account.maya, id: "33333333-0000-4000-8000-000000000001")
            routes.audiences[server.a] = ["person:\(account.maya)"]
        }
        func done() {
            OwedWritesTests().done()
            #expect(system.files.isEmpty, "parts left on the phone")
        }
        /* What is on its way is as large as this. */
        func sizes(_ bytes: UInt64) async throws {
            let list = try await PhotoList.open(for: vault, key: key)
            for one in try list.waiting() { try list.wait(WaitingBackup(upload: one.upload, print: one.print, size: bytes, etags: one.etags)) }
        }
        /* How many photos of the folder it says are lost. */
        func lost() throws -> Int { try mirror().photosLost(at: target).values.reduce(0, +) }
        /* All that is on its way was to be let go of, and is gone from the phone. */
        func leaves() async throws {
            let list = try await PhotoList.open(for: vault, key: key)
            for var one in try list.waiting() {
                one.left = true
                try list.wait(one)
            }
            gallery.photos = [:]
        }
        func forget(_ row: WaitingBackup) async throws { try await PhotoList.open(for: vault, key: key).waited(row.upload.id) }
        func rows() throws -> [WaitingBackup] { try mirror().photosWaiting().map { try JSONDecoder().decode(WaitingBackup.self, from: Data($0.record.utf8)) } }
        func mirror() throws -> Mirror { try #require(Mirror(url: file)) }
    }

    /* A video that names no place, and is no other's by its last bytes. */
    private static func video(_ text: String) throws -> Data { try Data(contentsOf: Checkout.file("e2e/fixtures/media/clip.mp4")) + end(text) }
    private static func end(_ text: String) -> Data {
        let end = Data(text.utf8)
        var size = UInt32(end.count + 8).bigEndian
        return Data(bytes: &size, count: 4) + Data("free".utf8) + end
    }

    /*
     * Fails if a Live Photo is two photos to a screen, if its files don't know each other or have two names, if the video is a
     * file before its picture is, or if either goes up again.
     */
    @Test func aLivePhotoIsOnePhotoAndTwoFiles() async throws {
        let here = try await Here()
        defer { here.done() }
        // More than one request takes: the pair that would be cut goes in the next.
        for day in 1 ... 29 {
            here.gallery.take("\(day)", "photo \(day)", day)
            if day <= 28 { here.gallery.videos["\(day)"] = try Self.video("\(day)") }
        }
        nonisolated(unsafe) var early = 0
        here.routes.instead = { step, body in
            guard step == "complete-batch" else { return nil }
            let ids = Set((body["uploads"] as? [[String: Any]] ?? []).compactMap { $0["id"] as? String })
            let rows = (try? here.rows()) ?? []
            early += rows.count { $0.half == .video && ids.contains($0.upload.id) && ($0.other != nil || rows.contains { [other = $0.upload.id] in $0.other == other }) }
            return nil
        }
        let ran = try await here.run()
        #expect(ran.ends == .through && ran.withoutVideo == 0)
        #expect(ran.standing(.inHushOS) == Set((1 ... 29).map(String.init)) && ran.photos.count == 29)
        #expect(early == 0, "a video becomes a file before its picture")
        let files = try await here.files()
        #expect(files.count == 57 && files.count { $0.half == nil } == 1)
        for day in 1 ... 28 {
            let its = files.filter { $0.name.hasPrefix("\(day).") }
            #expect(its.map(\.name) == ["\(day).HEIC", "\(day).mov"] && its.map(\.half) == [.picture, .video])
            #expect(its.first?.pair == its.last?.pair)
        }
        #expect(Set(files.compactMap(\.pair)).count == 28)
        try await here.launch()
        #expect(try await here.run().standing(.inHushOS).count == 29)
        #expect(here.system.sent == 57 && here.server.begins.count == 57)
    }

    /*
     * One half can't be read, has changed, is refused, or is too large. Fails if the other goes up without it, holds room at the
     * server, or if the photo is said to be backed up; and if both don't go once nothing is in the way.
     */
    @Test(arguments: ["unread picture", "unread video", "gone video", "changed video", "refused picture", "refused video", "ungiven video"])
    func neitherHalfGoesUpAlone(_ why: String) async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.take("1", "a photo", 1)
        here.gallery.videos["1"] = try Self.video("1")
        nonisolated(unsafe) var fails = true
        switch why {
        case "unread picture": here.gallery.broken = ["1"]
        case "unread video": here.gallery.broken = ["1video"]
        case "gone video": here.gallery.whileRead = { if fails { here.gallery.videos["1"] = .some(nil) } }
        // Two readings are of the look, then two of the copies.
        case "changed video": here.gallery.whileRead = { if fails, here.gallery.reads % 4 == 3 { here.gallery.videos["1"] = try Self.video("\(here.gallery.reads)") } }
        case "ungiven video":
            nonisolated(unsafe) var given = 0
            here.system.whileGiven = {
                given += 1
                if fails, given % 2 == 0 { throw CocoaError(.fileWriteOutOfSpace) }
            }
        default:
            nonisolated(unsafe) var asked = 0
            here.routes.refuses = { _ in
                asked += 1
                return fails && asked % 2 == (why == "refused picture" ? 1 : 0) ? "full" : nil
            }
        }
        let gallery = here.gallery.listed()
        let ran = try await here.made().run { gallery }
        #expect(ran?.photos.values.contains(.inHushOS) == false)
        #expect(try await here.files().isEmpty)
        #expect(here.routes.held.isEmpty, "room nobody uses")
        #expect(try here.rows().isEmpty)
        (fails, here.gallery.broken) = (false, [])
        here.gallery.videos["1"] = try Self.video("1")
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        #expect(try await here.files().map(\.name) == ["1.HEIC", "1.mov"])
    }

    /* iOS gives up on one half. Fails if the other becomes a file, or if the photo is left out for good. */
    @Test(arguments: [1, 2]) func whatIOSLosesOfAPairGoesWhole(_ lost: Int) async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.take("1", "a photo", 1)
        here.gallery.videos["1"] = try Self.video("1")
        here.system.losesOnly = [lost]
        nonisolated(unsafe) var before = 0
        #expect(try await here.run(rest: {
            try await here.system.goesOn(1)
            if here.system.sent <= 2 { before += here.finished.count }
        }).standing(.inHushOS) == ["1"])
        #expect(before == 0)
        #expect(here.routes.held.isEmpty && here.system.sent >= 3)
        #expect(Set(try await here.files().map(\.pair)).count == 1)
        #expect(try await here.files().count == 2)
    }

    /* iOS takes no video, or loses each. Fails if a picture holds room at the server that nobody uses, or its parts stay on the phone. */
    @Test(arguments: [false, true]) func aVideoThatNeverGoesHoldsNoRoom(_ loses: Bool) async throws {
        let here = try await Here()
        defer { here.done() }
        for day in 1 ... 4 {
            here.gallery.take("\(day)", "photo \(day)", day)
            here.gallery.videos["\(day)"] = try Self.video("\(day)")
        }
        nonisolated(unsafe) var given = 0
        if loses { here.system.losesOnly = Set((1 ... 20).map { $0 * 2 }) } else {
            here.system.whileGiven = {
                given += 1
                if given % 2 == 0 { throw CocoaError(.fileWriteOutOfSpace) }
            }
        }
        let ran = try await here.run()
        // What it sent of the others says that the store is well: each photo has its two tries.
        #expect(ran.ends == (loses ? .through : .stopped(.later)) && ran.standing(.waits).count == 4)
        #expect(try here.routes.held.isEmpty && here.rows().isEmpty)
        try await here.launch()
        (here.system.losesOnly, here.system.whileGiven) = ([], {})
        #expect(try await here.run().standing(.inHushOS).count == 4)
        #expect(here.routes.held.isEmpty)
    }

    /*
     * The app is closed while it lets go of a pair: one row is gone, the other isn't. Fails if the one that is left goes up alone,
     * or keeps its photo out for good.
     */
    @Test(arguments: [PhotoHalf.Part.picture, .video]) func whatIsLeftOfAPairIsLetGoOf(_ gone: PhotoHalf.Part) async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.take("1", "a photo", 1)
        here.gallery.videos["1"] = try Self.video("1")
        await #expect(throws: CancellationError.self) { try await here.run(rest: { throw CancellationError() }) }
        try await here.system.goesOn()
        try await here.forget(try #require(try here.rows().first { $0.half == gone }))
        try await here.launch()
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        let files = try await here.files()
        #expect(files.map(\.half) == [.picture, .video] && files.first?.pair == files.last?.pair)
        #expect(try here.rows().isEmpty)
    }

    /* Both halves were changed, and the new video can't be read now. Fails if the new picture goes up beside the old video. */
    @Test(arguments: [false, true]) func anEditedPairWaitsForBoth(_ gone: Bool) async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.take("1", "a photo", 1)
        here.gallery.videos["1"] = try Self.video("1")
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        here.gallery.take("1", "an edit", 1)
        here.gallery.marks = ["1": "2", "1video": "2"]
        if gone { here.gallery.videos["1"] = .some(nil) } else { here.gallery.broken = ["1video"] }
        let photo = PickedPhoto(photo: PhotoRef(id: "1"), name: "1.HEIC", mime: "image/heic", size: nil, modified: nil, video: .beside(mime: "video/quicktime"))
        let ran = try await here.made().run { [photo] }
        #expect(ran?.photos == [PhotoRef(id: "1"): .waits] && here.system.sent == 2)
        here.gallery.broken = []
        here.gallery.videos["1"] = try Self.video("2")
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        #expect(try await here.files().count == 4 && here.system.sent == 4)
    }

    /*
     * The app is closed while iOS sends: with only the picture sent, and then with the picture a file and the video not yet one.
     * Fails if the picture shows without its video there, if either is sent twice, or if the video is lost.
     */
    @Test func aPairIsFinishedOverManyStarts() async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.take("1", "a photo", 1)
        here.gallery.videos["1"] = try Self.video("1")
        await #expect(throws: CancellationError.self) { try await here.run(rest: { throw CancellationError() }) }
        try await here.system.goesOn(1)
        try await here.launch()
        await #expect(throws: CancellationError.self) { try await here.run(rest: { throw CancellationError() }) }
        #expect(here.finished.isEmpty)
        try await here.system.goesOn(1)
        try await here.launch()
        here.routes.instead = { step, _ in step == "complete-batch" && here.finished.count > 1 ? (503, ["message": "Down."]) : nil }
        #expect(try await here.run().standing(.inHushOS).isEmpty)
        #expect(try await here.files().map(\.half) == [.picture])
        here.routes.instead = { _, _ in nil }
        try await here.launch()
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        #expect(try await here.files().map(\.half) == [.picture, .video])
        #expect(here.system.sent == 2 && here.server.begins.count == 2)
        #expect(try here.rows().isEmpty)
    }

    /* The app is closed before iOS has the video. Fails if the picture it has goes on alone. */
    @Test func aPairIOSHasHalfOfGoesFromItsBeginning() async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.take("1", "a photo", 1)
        here.gallery.videos["1"] = try Self.video("1")
        let ran = Task { try await here.run() }
        nonisolated(unsafe) var given = 0
        here.system.whileGiven = {
            given += 1
            if given == 2 { ran.cancel() }
        }
        await #expect(throws: CancellationError.self) { try await ran.value }
        here.system.whileGiven = {}
        try await here.system.goesOn()
        try await here.launch()
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        #expect(here.finished == [1, 1] && here.routes.held.isEmpty)
        #expect(try await here.files().map(\.half) == [.picture, .video])
    }

    /* The server refuses the picture as both are finished. Fails if its video becomes a file: a clip nobody knows the photo of. */
    @Test(arguments: ["unavailable", "invalid"]) func aVideoWaitsForItsPicture(_ code: String) async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.take("1", "a photo", 1)
        here.gallery.videos["1"] = try Self.video("1")
        nonisolated(unsafe) var fails = true
        here.routes.refuses = { id in
            guard fails, let row = try? here.rows().first(where: { $0.upload.id == id }) else { return nil }
            return row.half == .picture ? code : nil
        }
        #expect(try await here.run().standing(.inHushOS).isEmpty)
        #expect(try await here.files().isEmpty)
        // One that the store fails for now waits whole at the server, and both with it. One it refuses is let go of, and both with it.
        #expect(here.routes.held.count == (code == "invalid" ? 0 : 2))
        #expect(try here.rows().count == here.routes.held.count)
        fails = false
        try await here.launch()
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        #expect(try await here.files().map(\.half) == [.picture, .video])
        #expect(here.routes.held.isEmpty)
    }

    /* The picture is a file, and the server fails for the video. Fails if the photo counts as backed up without it, or if the video isn't finished next. */
    @Test func aPictureWithoutItsVideoIsNotBackedUp() async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.take("1", "a photo", 1)
        here.gallery.videos["1"] = try Self.video("1")
        nonisolated(unsafe) var fails = true
        here.routes.refuses = { id in fails && (try? here.rows().first { $0.upload.id == id })?.half == .video ? "unavailable" : nil }
        #expect(try await here.run().standing(.waits) == ["1"])
        #expect(try await here.files().map(\.half) == [.picture])
        fails = false
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        #expect(try await here.files().map(\.half) == [.picture, .video] && here.system.sent == 2)
    }

    /* The folder's keys change as the picture is to become a file. Fails if the two lose each other, or if a byte goes twice. */
    @Test func aPairStaysOneUnderNewKeys() async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.take("1", "a photo", 1)
        here.gallery.videos["1"] = try Self.video("1")
        nonisolated(unsafe) var changed = false
        here.routes.instead = { step, _ in
            if step == "complete-batch", !changed {
                changed = true
                #expect(throws: Never.self) { try here.server.rekeyHeld(here.server.a) }
                here.changed(here.server.a)
            }
            return nil
        }
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        let files = try await here.files()
        #expect(files.map(\.half) == [.picture, .video] && files.first?.pair == files.last?.pair)
        #expect(here.system.sent == 2 && here.routes.count("attach-batch") >= 2)
    }

    /*
     * HushOS has one half already: a picture that came from elsewhere, and a video whose picture was edited since. Fails if its
     * bytes go up a second time, if the other half is left out, or if it doesn't take the number of the one that is there.
     */
    @Test func aHalfWhoseOtherIsThereGoesWithItsNumber() async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.take("1", "a photo", 1)
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        here.gallery.videos["1"] = try Self.video("1")
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        #expect(try await here.files().map(\.name) == ["1.HEIC", "1.mov"])
        #expect(here.system.sent == 2)
        let pair = try #require(try await here.files().last?.pair)
        here.gallery.take("1", "an edit", 1)
        here.gallery.marks["1"] = "2"
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        let files = try await here.files()
        #expect(files.count == 3 && here.system.sent == 3)
        #expect(files.filter { $0.pair == pair }.map(\.half) == [.picture, .video])
    }

    /*
     * Only the video of a Live Photo is edited. Fails if it takes the number of the picture that is there: nobody would see it, behind
     * that picture and beside the first video. A later picture goes with the video as it is by then.
     */
    @Test func anEditOfOnlyTheVideoIsAnItemOfItsOwn() async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.take("1", "a photo", 1)
        here.gallery.videos["1"] = try Self.video("1")
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        let pair = try #require(try await here.files().last?.pair)
        (here.gallery.videos["1"], here.gallery.marks["1video"]) = (try Self.video("2"), "2")
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        let files = try await here.files()
        #expect(files.map(\.name) == ["1 (edited).mov", "1.HEIC", "1.mov"] && here.system.sent == 3)
        #expect(files.filter { $0.pair == pair }.map(\.name) == ["1.HEIC", "1.mov"])
        #expect(files[0].half == .video && files[0].pair != nil)
        here.gallery.take("1", "an edit", 1)
        here.gallery.marks["1"] = "2"
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        let now = try await here.files().filter { $0.pair == files[0].pair }
        #expect(now.map(\.half) == [.picture, .video])
    }

    /*
     * The video of a Live Photo waits at the server, whole, and its picture is a file by then: it landed first, or it was in HushOS
     * before the phone had the video. The person deletes that picture, or HushOS loses it. Fails if the video becomes a file by
     * itself, if it does while nobody can say what became of the picture, if it is given up for that, or if neither of a lost
     * picture and its video ever goes again.
     */
    @Test(arguments: [false, true], ["there", "gone", "missing"]) func aVideoThatWaitedAsksForItsPicture(before: Bool, picture: String) async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.take("1", "a photo", 1)
        if before { #expect(try await here.run().standing(.inHushOS) == ["1"]) }
        here.gallery.videos["1"] = try Self.video("1")
        here.routes.refuses = { id in (try? here.rows().first { $0.upload.id == id })?.half == .video ? "unavailable" : nil }
        #expect(try await here.run().standing(.inHushOS).isEmpty)
        here.routes.refuses = { _ in nil }
        #expect(try await here.files().map(\.name) == ["1.HEIC"] && here.routes.held.count == 1)
        here.unasked = true
        #expect(try await here.run().standing(.inHushOS).isEmpty)
        #expect(try await here.files().map(\.name) == ["1.HEIC"] && here.routes.held.count == 1)
        here.unasked = false
        let id = try await here.id(of: "1.HEIC")
        if picture == "gone" { here.bury(id) } else { here.states[id] = picture }
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        #expect(try await here.files().map(\.half) == (picture == "gone" ? [] : picture == "there" ? (before ? [nil, .video] : [.picture, .video]) : [before ? nil : .picture, .picture, .video]))
        #expect(here.routes.held.isEmpty && here.system.sent == (picture == "missing" ? 4 : 2))
    }

    /*
     * The picture became a file and no answer came. The person deletes it before the next run hears so. Fails if its video becomes a
     * file then, with no picture beside it. The phone never knew that the photo was there, so the two go up again together.
     */
    @Test func aVideoWhosePictureIsHeardOfTooLateIsNeverThereAlone() async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.take("1", "a photo", 1)
        here.gallery.videos["1"] = try Self.video("1")
        here.routes.loses = { $0 == "complete-batch" }
        _ = try await here.run()
        here.routes.loses = { _ in false }
        #expect(try await here.files().map(\.name) == ["1.HEIC"])
        #expect(here.routes.held.count == 1)
        here.bury(try await here.id(of: "1.HEIC"))
        let ran = try await here.run(rest: {
            #expect(try await here.files().isEmpty)
            try await here.system.goesOn()
        })
        #expect(ran.standing(.inHushOS) == ["1"])
        #expect(try await here.files().map(\.half) == [.picture, .video])
        #expect(here.routes.held.isEmpty && here.system.sent == 4)
    }

    /* The edited video of a Live Photo waits, whole, as the person deletes the picture. Fails if it becomes a file all the same: deleted a moment before, it would have stayed away. */
    @Test func anEditedVideoStaysAwayWithItsPicture() async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.take("1", "a photo", 1)
        here.gallery.videos["1"] = try Self.video("1")
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        (here.gallery.videos["1"], here.gallery.marks["1video"]) = (try Self.video("2"), "2")
        here.routes.refuses = { id in (try? here.rows().first { $0.upload.id == id })?.half == .video ? "unavailable" : nil }
        _ = try await here.run()
        #expect(here.routes.held.count == 1)
        here.routes.refuses = { _ in nil }
        here.bury(try await here.id(of: "1.HEIC"))
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        #expect(try await here.files().map(\.name) == ["1.mov"])
        #expect(here.routes.held.isEmpty)
    }

    /*
     * The person deletes the picture right as its video is to become a file: while the phone waits to ask once more, for the server
     * was busy (503), or between that request and the one that gives the video new keys. Fails if the video becomes a file.
     */
    @Test(arguments: [false, true]) func aVideoAsksForItsPictureAtEveryRequest(newKeys: Bool) async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.take("1", "a photo", 1)
        here.gallery.videos["1"] = try Self.video("1")
        nonisolated(unsafe) var stopped = false
        @Sendable func deleted() throws {
            for node in here.server.nodes.values where node.parentId == here.server.a && node.currentVersion != nil { here.bury(node.id) }
        }
        here.routes.instead = { step, _ in
            guard step == "complete-batch", here.finished.count == 2, !stopped else { return nil }
            stopped = true
            if !newKeys { return (503, ["message": "Down."]) }
            #expect(throws: Never.self) {
                try deleted()
                try here.server.rekeyHeld(here.server.a)
            }
            here.changed(here.server.a)
            return nil
        }
        await here.vault.pauses { if !newKeys { try deleted() } }
        _ = try await here.run()
        #expect(stopped)
        // Never by itself: the phone looks at the photo anew.
        #expect(try await here.files().allSatisfy { $0.half == nil })
        #expect(here.routes.count("attach-batch") == 0 && here.routes.held.isEmpty)
    }

    /* Both halves were edited, the picture landed, and the server refused the video for good. Fails if the edited picture never gets its video: that would lie beside it as another item. */
    @Test func anEditedVideoThatGoesASecondTimeFindsItsPicture() async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.take("1", "a photo", 1)
        here.gallery.videos["1"] = try Self.video("1")
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        here.gallery.take("1", "an edit", 1)
        here.gallery.videos["1"] = try Self.video("2")
        (here.gallery.marks["1"], here.gallery.marks["1video"]) = ("2", "2")
        here.routes.refuses = { id in (try? here.rows().first { $0.upload.id == id })?.half == .video ? "invalid" : nil }
        _ = try await here.run()
        here.routes.refuses = { _ in nil }
        #expect(try await here.files().map(\.name) == ["1 (edited).HEIC", "1.HEIC", "1.mov"])
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        let files = try await here.files()
        #expect(files.map(\.name) == ["1 (edited).HEIC", "1 (edited).mov", "1.HEIC", "1.mov"])
        #expect(files[0].pair == files[1].pair && files[2].pair == files[3].pair && files[0].pair != files[2].pair)
    }

    /* The same, and the video is edited once more while its second try is on its way. Fails if both videos take the number of the one picture. */
    @Test func aVideoEditedWhileTheOneBeforeIsOnItsWayIsAnItemOfItsOwn() async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.take("1", "a photo", 1)
        here.gallery.videos["1"] = try Self.video("1")
        here.routes.refuses = { id in (try? here.rows().first { $0.upload.id == id })?.half == .video ? "invalid" : nil }
        _ = try await here.run()
        here.routes.refuses = { _ in nil }
        let pair = try #require(try await here.files().first?.pair)
        await #expect(throws: CancellationError.self) { try await here.run(rest: { throw CancellationError() }) }
        (here.gallery.videos["1"], here.gallery.marks["1video"]) = (try Self.video("2"), "2")
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        let files = try await here.files()
        #expect(files.count == 3 && files.count { $0.pair == pair } == 2)
    }

    /* A new phone has the Live Photo with an edited video, which it sends for the first time. Fails if that takes the number of the picture, which has its video: nobody would see it. */
    @Test func aNewPhoneHidesNoEditedVideo() async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.take("1", "a photo", 1)
        here.gallery.videos["1"] = try Self.video("1")
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        let pair = try await here.files()[0].pair
        here.key = try randomBytes(length: 32)
        here.gallery.videos["1"] = try Self.video("2")
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        let files = try await here.files()
        #expect(files.count == 3 && files.count { $0.pair == pair } == 2)
        #expect(files.allSatisfy { $0.pair != nil })
    }

    /* The same runner goes twice, and nobody answered for the picture the first time. Fails if its video is left out the second time, too. */
    @Test func whatNobodyAnsweredForIsAskedAtTheNextRun() async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.take("1", "a photo", 1)
        here.gallery.videos["1"] = try Self.video("1")
        here.routes.refuses = { id in (try? here.rows().first { $0.upload.id == id })?.half == .video ? "unavailable" : nil }
        _ = try await here.run()
        here.routes.refuses = { _ in nil }
        let made = here.made()
        here.unasked = true
        #expect(try await made.run { here.gallery.listed() }?.standing(.waits) == ["1"])
        here.unasked = false
        #expect(try await made.run { here.gallery.listed() }?.standing(.inHushOS) == ["1"])
        #expect(try await here.files().map(\.half) == [.picture, .video])
    }

    /* The other half lies in another folder. Fails if a file takes that one's number, which pairs files of one folder only. */
    @Test func aNumberIsOfOneFolder() async throws {
        let here = try await Here()
        defer { here.done() }
        let other = BackupPlace(space: here.server.workspace, folder: here.server.b), place = here.place
        #expect(try await here.vault.chooseBackup(name: "Phone") { $0 = [place, other] } == .saved)
        here.gallery.take("1", "a photo", 1)
        here.gallery.videos["1"] = try Self.video("1")
        #expect(try await here.run(at: other).standing(.inHushOS) == ["1"])
        here.gallery.take("1", "an edit", 1)
        here.gallery.marks["1"] = "2"
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        let (before, now) = (try await here.files(in: here.server.b), try await here.files())
        #expect(before.count == 2 && now.map(\.half) == [.picture] && here.system.sent == 3)
        #expect(now.first?.pair != before.first?.pair)
    }

    /* The person deleted a Live Photo in HushOS, and then its video changed on the phone. Fails if that video comes up without its picture. */
    @Test func aVideoDoesNotComeBackWithoutItsPicture() async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.take("1", "a photo", 1)
        here.gallery.videos["1"] = try Self.video("1")
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        for id in here.server.nodes.values.filter({ $0.parentId == here.server.a && $0.currentVersion != nil }).map(\.id) { here.bury(id) }
        (here.gallery.videos["1"], here.gallery.marks["1video"]) = (try Self.video("2"), "2")
        // Nobody says yet what became of the picture.
        here.unasked = true
        #expect(try await here.run().standing(.waits) == ["1"])
        here.unasked = false
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        #expect(here.system.sent == 2)
        // A new picture is a new photo. The video she threw away doesn't come with it.
        (here.gallery.videos["1"], here.gallery.marks["1video"]) = (try Self.video("1"), "1")
        here.gallery.take("1", "an edit", 1)
        here.gallery.marks["1"] = "2"
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        #expect(try await here.files().map(\.half) == [nil] && here.system.sent == 3)
    }

    /* Fails if a picture whose place was taken out goes up beside a video that still names it, or if that is called backed up. */
    @Test(arguments: [false, true]) func aVideoNeverBringsBackThePlace(_ thereBefore: Bool) async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.take("1", try Data(contentsOf: Checkout.file("e2e/fixtures/images/plain.jpg")), 1)
        if thereBefore { #expect(try await here.run().standing(.inHushOS) == ["1"]) }
        here.gallery.videos["1"] = try Data(contentsOf: Checkout.file("e2e/fixtures/media/clip.mov"))
        #expect(try await here.run().heldBack() == ["1"])
        #expect(try await here.files().count == (thereBefore ? 1 : 0) && here.routes.held.isEmpty)
        here.gallery.take("1", try Data(contentsOf: Checkout.file("e2e/fixtures/images/edit/details/camera.jpg")), 1)
        here.gallery.marks["1"] = "2"
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        #expect(try await here.files().compactMap(\.half) == [.picture, .video])
    }

    /*
     * The picture is in HushOS and names no place. As its video is looked at the phone gets another picture, which names one. Fails if
     * the video goes beside the old one: nobody was asked. `mark`: whether the library says that the picture changed.
     */
    @Test(arguments: ["1", "2"]) func aVideoGoesOnlyBesideThePictureItWasComparedWith(mark: String) async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.take("1", try Data(contentsOf: Checkout.file("e2e/fixtures/images/plain.jpg")), 1)
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        here.gallery.videos["1"] = try Data(contentsOf: Checkout.file("e2e/fixtures/media/clip.mov"))
        let other = try Data(contentsOf: Checkout.file("e2e/fixtures/images/edit/details/camera.jpg"))
        here.gallery.whileRead = {
            here.gallery.whileRead = {}
            here.gallery.take("1", other, 1)
            here.gallery.marks["1"] = mark
        }
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        let files = try await here.files()
        #expect(files.map(\.name) == ["1 (edited).HEIC", "1 (edited).mov", "1.HEIC"] && files.map(\.half) == [.picture, .video, nil])
    }

    /* Two Live Photos of one picture, and the newer one's video can't be read. Fails if the older one waits for it: it might for ever. */
    @Test func aBrokenPairHoldsUpNoOtherOfItsPicture() async throws {
        let here = try await Here()
        defer { here.done() }
        for (id, day) in [("1", 1), ("2", 2)] {
            here.gallery.take(id, "a picture", day)
            here.gallery.videos[id] = try Self.video(id)
        }
        here.gallery.broken = ["2video"]
        let ran = try await here.run()
        #expect(ran.standing(.inHushOS) == ["1"] && ran.standing(.waits) == ["2"])
        #expect(try await here.files().map(\.name) == ["1.HEIC", "1.mov"])
        here.gallery.broken = []
        #expect(try await here.run().standing(.inHushOS) == ["1", "2"])
        #expect(here.system.sent == 3)
    }

    /* A photo saved twice on the phone. Fails if it goes up twice, or if one of the two is said to wait. */
    @Test func aPhotoTheLibraryHasTwiceGoesOnce() async throws {
        let here = try await Here()
        defer { here.done() }
        for id in ["1", "2"] { here.gallery.take(id, "a photo", 1) }
        #expect(try await here.run().standing(.inHushOS) == ["1", "2"])
        #expect(here.system.sent == 1)
    }

    /* Somebody else threw the picture away, and then its video changed. Fails if the photo isn't said to be lost at once, but a month later. */
    @Test func aPictureThatOthersDeletedIsSaidToBeLost() async throws {
        let here = try await Here()
        defer { here.done() }
        here.share()
        here.gallery.take("1", "a photo", 1)
        guard case .asks(let question?) = try await here.run().ends else { Issue.record("nobody is asked"); return }
        #expect(try await here.vault.answerBackup(question) == .saved)
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        here.gallery.videos["1"] = try Self.video("1")
        here.states[try await here.id(of: "1.HEIC")] = "trashed"
        #expect(try here.lost() == 0)
        _ = try await here.run()
        #expect(try here.lost() == 1 && here.system.sent == 1)
    }

    /* Fails if a photo that was edited before backup began takes its original's name, or if a later edit of it isn't told from the first. */
    @Test func oneThatWasEditedAlreadyIsNamedSo() async throws {
        let here = try await Here()
        defer { here.done() }
        for (id, text) in [("1", "as edited"), ("1 original", "as taken")] {
            here.gallery.take(id, text, 1)
            here.gallery.names[id] = "IMG.HEIC"
        }
        here.gallery.edited = ["1"]
        #expect(try await here.run().ends == .through)
        #expect(try await here.files().map(\.name) == ["IMG (edited).HEIC", "IMG.HEIC"])
        here.gallery.take("1", "edited again", 1)
        here.gallery.marks["1"] = "2"
        #expect(try await here.run().ends == .through)
        #expect(try await here.files().map(\.name) == ["IMG (edited 2).HEIC", "IMG (edited).HEIC", "IMG.HEIC"])
    }

    /* An edit goes before an older photo whose name it would take. Fails if two files get one name. */
    @Test func anEditLeavesTheOthersTheirNames() async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.names["1"] = "IMG.HEIC"
        here.gallery.take("1", "a photo", 2)
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        here.gallery.take("1", "an edit", 2)
        here.gallery.marks["1"] = "2"
        here.gallery.names["2"] = "IMG (edited).HEIC"
        here.gallery.take("2", "another photo", 1)
        #expect(try await here.run().standing(.inHushOS) == ["1", "2"])
        #expect(try await here.files().map(\.name) == ["IMG (edited 2).HEIC", "IMG (edited).HEIC", "IMG.HEIC"])
    }

    /*
     * There is room for a video, and not for the picture beside it that is copied only to be looked at. Fails if that is copied all the
     * same: also where the library doesn't say how large it is.
     */
    @Test(arguments: [true, false]) func aPictureThatIsOnlyLookedAtTakesRoomToo(sized: Bool) async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.take("1", Data(repeating: 7, count: 3 << 20), 1)
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        here.gallery.videos["1"] = try Self.video("1")
        here.gallery.sizes = sized
        here.phone.room = 101 << 20
        here.gallery.asked = []
        #expect(try await here.run().standing(.noRoom) == ["1"])
        #expect(here.system.sent == 1 && here.gallery.asked.contains("1") == !sized)
        here.phone.room = 105 << 20
        #expect(try await here.run().standing(.inHushOS) == ["1"])
    }

    /*
     * Its video says where it was taken, or can't be read for it. Fails if nobody can tell which, if both files are read and
     * copied at every run, if it goes up before the person says so, if it doesn't go then, also after a start of the app and a
     * server that was down, or if she is asked about it again once it is there.
     */
    @Test(arguments: [false, true]) func aHeldBackPhotoGoesOnceThePersonWantsIt(_ unread: Bool) async throws {
        let here = try await Here()
        defer { here.done() }
        for id in ["1", "2"] {
            here.gallery.take(id, try Data(contentsOf: Checkout.file("e2e/fixtures/images/plain.jpg")) + Data(id.utf8), 1)
            here.gallery.videos[id] = try unread ? Data("no video \(id)".utf8) : Data(contentsOf: Checkout.file("e2e/fixtures/media/clip.mov")) + Self.end(id)
        }
        #expect(try await here.run().heldBack(unread) == ["1", "2"])
        let reads = here.gallery.reads
        try await here.launch()
        let asks = try await here.run()
        #expect(asks.heldBack(unread) == ["1", "2"])
        #expect(here.gallery.reads == reads, "read again at every run")
        try await here.anyway("1", asks)
        here.down = true
        _ = try await here.run()
        here.down = false
        try await here.launch()
        let ran = try await here.run()
        #expect(ran.standing(.inHushOS) == ["1"] && ran.heldBack(unread) == ["2"])
        #expect(try await here.files().map(\.half) == [.picture, .video])
        #expect(try await here.run().standing(.inHushOS) == ["1"] && here.system.sent == 2)
        #expect(try here.mirror().photosHeld(at: PhotoTarget(space: here.place.space, folder: here.place.folder, open: false)).map(\.photo) == ["2"])
    }

    /*
     * The person wanted a Live Photo sent though its video says where it was taken, and changed one half before it went. Fails if
     * the new one goes without a word from her, or for her yes to the one before.
     */
    @Test(arguments: ["1", "1video"]) func aYesIsForThePhotoItWasGivenFor(_ half: String) async throws {
        let here = try await Here()
        defer { here.done() }
        let clip = try Data(contentsOf: Checkout.file("e2e/fixtures/media/clip.mov"))
        here.gallery.take("1", try Data(contentsOf: Checkout.file("e2e/fixtures/images/plain.jpg")), 1)
        here.gallery.videos["1"] = clip
        let asks = try await here.run()
        #expect(asks.heldBack() == ["1"])
        try await here.anyway("1", asks)
        if half == "1" { here.gallery.photos["1"]?.bytes.append(1) } else { here.gallery.videos["1"] = clip + Self.end("cut") }
        here.gallery.marks[half] = "2"
        #expect(try await here.run().heldBack() == ["1"] && here.server.begins.isEmpty)
        // A screen that still shows the first one.
        try await here.anyway("1", asks)
        let asksAgain = try await here.run()
        #expect(asksAgain.heldBack() == ["1"] && here.server.begins.isEmpty)
        try await here.anyway("1", asksAgain)
        #expect(try await here.run().standing(.inHushOS) == ["1"])
    }

    /*
     * A file that doesn't open here may be any of these photos, and the person wants them sent all the same. Fails if one goes
     * before she says so, if her yes is for one that was edited or came after she was asked, if a restart loses it, or if it
     * outlives the photo's landing.
     */
    @Test func aYesIsForThePhotosThatWereCounted() async throws {
        let here = try await Here(), place = PhotoTarget(space: here.place.space, folder: here.place.folder, open: false)
        defer { here.done() }
        here.gallery.take("0", "a photo, 0", 1)
        _ = try await here.run()
        let shut = try await here.id(of: "0.HEIC")
        here.server.damage(shut)
        here.changed(shut)
        here.gallery.photos["0"] = nil
        for id in ["1", "2", "3"] { here.gallery.take(id, "a photo, \(id)", 1) }
        #expect(try await here.run().standing(.mayBeThere) == ["1", "2", "3"])
        let asked = try await PhotoList.open(for: here.vault, key: here.key).asked(at: place, of: [here.gallery.source])
        #expect(Set(asked.map(\.photo.id)) == ["1", "2", "3"])
        here.gallery.take("4", "a photo, 4", 2)
        here.gallery.take("2", "a photo. 2", 1)
        here.gallery.marks["2"] = "2"
        here.gallery.photos["3"] = nil
        try await here.vault.backUpAnyway(asked, to: here.place, key: here.key)
        here.down = true
        _ = try await here.run()
        here.down = false
        try await here.launch()
        let ran = try await here.run()
        #expect(ran.standing(.inHushOS) == ["1"] && ran.standing(.mayBeThere) == ["2", "4"])
        #expect(try Set(here.mirror().photosAsked(at: place).keys.map(\.photo.id)) == ["2", "4"], "what a screen counts now")
        // A press on what was shown before says nothing of the edit.
        try await here.vault.backUpAnyway(asked, to: here.place, key: here.key)
        #expect(try await here.run().standing(.mayBeThere) == ["2", "4"])
        // A look that finds nothing it could be leaves a yes to these very bytes, and takes back one that was for others.
        let four = try #require(here.mirror().photosAsked(at: place).keys.first { $0.photo.id == "4" })
        try await here.vault.backUpAnyway([four], to: here.place, key: here.key)
        let list = try await PhotoList.open(for: here.vault, key: here.key), source = here.gallery.source
        _ = try list.mayBeThere([], clear: [four], at: place, of: source)
        #expect(try list.mayBeThere([four], clear: [], at: place, of: source) == [four.photo])
        _ = try list.mayBeThere([], clear: [AskedPhoto(photo: four.photo, print: "edited since")], at: place, of: source)
        #expect(try list.mayBeThere([four], clear: [], at: place, of: source).isEmpty)
    }

    /*
     * Backup is turned on where HushOS has photos already, and these were on the phone before. Fails if one it lacks goes before
     * the person said so, if one that came later waits with them, if one that is there is asked about, or if the answer isn't kept.
     */
    @Test func olderPhotosWaitForAnAnswer() async throws {
        let here = try await Here(), place = PhotoTarget(space: here.place.space, folder: here.place.folder, open: false)
        defer { here.done() }
        func list() async throws -> PhotoList { try await PhotoList.open(for: here.vault, key: here.key) }
        func stands() async throws -> [Set<String>] { let ran = try await here.run(); return [ran.standing(.inHushOS), ran.standing(.older)] }
        here.gallery.take("1", "a photo", 1)
        _ = try await here.run()
        here.gallery.take("again", "a photo", 1)
        for id in ["2", "3"] { here.gallery.take(id, "photo \(id)", 2) }
        try await list().keepOlder(here.gallery.listed().map(\.photo), off: false, at: place)
        here.gallery.take("4", "photo 4", 1)
        #expect(try await stands() == [["1", "again", "4"], ["2", "3"]])
        try await here.launch()
        #expect(try await stands() == [["1", "again", "4"], ["2", "3"]])
        try await list().answerOlder(all: false, at: place)
        #expect(try await Set(list().wanted(here.gallery.listed(), videos: true, at: place).map(\.photo.id)) == ["1", "again", "4"])
        try await list().keepOlder(["2", "3"].map { PhotoRef(id: $0) }, off: false, at: place)
        try await list().answerOlder(all: true, at: place)
        #expect(try await stands() == [["1", "again", "2", "3", "4"], []])
        // Without videos, one that is there already still counts.
        let videos = ["1", "9"].map { PickedPhoto(photo: PhotoRef(id: $0), name: "a.mov", mime: "video/quicktime", size: 1, modified: nil) }
        #expect(try await list().wanted(videos, videos: false, at: place).map(\.photo.id) == ["1"])
    }

    /* Fails if looking or measuring starts anything, if the folder is made twice, or if a first phone's photos wait for a question. */
    @Test func turnedOnForTheFirstTimeAllOfThemGo() async throws {
        let here = try await Here(chosen: false)
        defer { here.done() }
        for day in 1 ... 2 { here.gallery.take("\(day)", "photo \(day)", day) }
        #expect(try await here.desk.look() == nil)
        #expect(try await here.desk.takes(videos: true) == BackupTakes(photos: 2, bytes: 14))
        // Of an unknown length it isn't nothing.
        here.gallery.sizes = false
        #expect(try await here.desk.takes(videos: true) == BackupTakes(photos: 2, bytes: 6 << 20, about: true))
        here.gallery.sizes = true
        #expect(try await here.vault.everBackedUp() == false, "nothing chosen by asking")
        let folder = try await here.desk.photosFolder()
        #expect(try await here.desk.photosFolder() == folder)
        #expect(try await here.desk.choose(BackupChoice(), at: here.place, answering: here.desk.question(here.place), fromToday: false) == .saved)
        #expect(try await here.desk.pass() == false)
        let view = try #require(try await here.desk.look())
        #expect(view.place == here.place && view.audience == .onlyYou && view.asks == nil && view.choice == BackupChoice())
        guard case .done(photos: 2, _) = view.found?.says() else { Issue.record("\(String(describing: view.found?.says()))"); return }
        #expect(try await here.desk.takes(videos: true, at: here.place) == BackupTakes(photos: 0, bytes: 0))
    }

    /*
     * Another folder is chosen, and later one from today on. Fails if a photo from before goes without asking, if one taken since
     * waits as well, if "Only new ones" is forgotten or still counted, or if "Back up all" leaves any behind.
     */
    @Test func elsewhereTheOlderOnesAreAskedAbout() async throws {
        let here = try await Here(), other = BackupPlace(space: here.place.space, folder: here.server.b)
        defer { here.done() }
        func says() async throws -> BackupSays? { try await here.desk.look()?.found?.says() }
        func done(_ photos: Int, _ says: BackupSays?) -> Bool { if case .done(photos, _) = says { true } else { false } }
        for day in 1 ... 2 { here.gallery.take("\(day)", "photo \(day)", day) }
        #expect(try await here.desk.choose(BackupChoice(), at: other, answering: nil, fromToday: false) == .saved)
        here.gallery.take("3", "photo 3", 1)
        _ = try await here.desk.pass()
        #expect(try await says() == .older(photos: 2))
        try await here.desk.older(all: false, at: other)
        #expect(try await done(1, says()), "at once")
        _ = try await here.desk.pass()
        #expect(try await done(1, says()))
        #expect(try await here.desk.choose(BackupChoice(), at: here.place, answering: nil, fromToday: false) == .saved)
        _ = try await here.desk.pass()
        try await here.desk.older(all: true, at: here.place)
        if case .older = try await says() { Issue.record("asked twice") }
        _ = try await here.desk.pass()
        #expect(try await done(3, says()))
        try await here.desk.turnOff {}
        #expect(try await here.desk.choose(BackupChoice(), at: here.place, answering: nil, fromToday: true) == .saved)
        here.gallery.take("4", "photo 4", 1)
        _ = try await here.desk.pass()
        #expect(try await done(4, says()), "those that are there still count")
    }

    /*
     * Another phone of the same person backs up. Fails if this one is offered a folder of its own beside that one's, one that was
     * thrown away, or if asking makes one.
     */
    @Test func theOtherPhonesFolderIsOffered() async throws {
        let here = try await Here(chosen: false), place = here.place
        defer { here.done() }
        #expect(try await here.desk.suggested() == BackupGoal(name: "Photos"))
        #expect(try await here.desk.choose(BackupChoice(), at: place, answering: nil, fromToday: false) == .saved)
        #expect(try await here.desk.others().isEmpty, "its own")
        await here.vault.backUp(as: "99999999-0000-4000-8000-000000000009")
        let offered = try await here.desk.suggested()
        #expect(offered.place?.folder == place.folder.lowercased() && offered.name != "Photos" && !offered.unknown)
        #expect(try await here.desk.others().map(\.key.folder) == [place.folder.lowercased()])
        here.bury(place.folder)
        #expect(try await here.desk.suggested() == BackupGoal(name: "Photos"))
    }

    /*
     * Nothing runs, and the phone waits. Fails if the screen says that it is sending, if it goes on saying what it waited for once
     * that is over, if a phone out of reach says that backup is off, if a run that may not send asks the server, or if the system
     * isn't told whether what it has may go over mobile data.
     */
    @Test func whatThePhoneWaitsForIsAskedNow() async throws {
        let here = try await Here(chosen: false)
        defer { here.done() }
        here.gallery.take("1", "photo 1", 1)
        #expect(try await here.desk.choose(BackupChoice(), at: here.place, answering: nil, fromToday: false) == .saved)
        func says() async throws -> BackupSays? { try await here.desk.look()?.found?.says() }
        here.phone.state = BackupNow(online: true, costly: true, low: false, asked: false)
        #expect(try await says() == .held(.costly, photos: 1, size: 7))
        let before = here.served.reads
        #expect(try await here.desk.pass() == false)
        #expect(here.served.reads == before)
        #expect(here.system.mobileData == false, "what it still has from before")
        try await here.desk.change { $0.mobileData = true }
        #expect(here.system.mobileData == true, "at once")
        #expect(try await says() == .going(done: 0, photos: 1))
        here.phone.state = BackupNow(online: true, costly: false, low: true, asked: false)
        #expect(try await says() == .held(.battery, photos: 1, size: 7))
        here.phone.state = BackupNow(online: true, costly: false, low: false, asked: false)
        here.served.recordDown = 503
        #expect(try await says() == .going(done: 0, photos: 1))
    }

    /*
     * Somebody gets the folder, and then backup is turned off with a photo on its way. Fails if one goes before the person said yes,
     * if she isn't told of whom, if what was on its way is kept, or if the record goes on naming a phone that stopped.
     */
    @Test func whoElseSeesThemIsAskedAndOffIsOff() async throws {
        let here = try await Here()
        defer { here.done() }
        #expect(try await here.desk.choose(BackupChoice(), at: here.place, answering: nil, fromToday: false) == .saved)
        here.share()
        here.gallery.take("1", "photo 1", 1)
        _ = try await here.desk.pass()
        #expect(try await here.there().isEmpty)
        let view = try #require(try await here.desk.look())
        guard case .question(let question) = view.asks, case .others(let who) = view.audience else { Issue.record("not asked: \(view)"); return }
        #expect(question.folders.flatMap(\.who).map(\.email) == ["maya@example.com"] && who.map(\.email) == ["maya@example.com"])
        #expect(try await here.desk.answer(question) == .saved)
        _ = try await here.desk.pass()
        #expect(try await here.there() == ["1"])
        #expect(try await here.desk.look()?.asks == nil)
        here.gallery.take("2", "photo 2", 2)
        let ran = Task { try await here.desk.pass() }
        here.system.whileGiven = { ran.cancel() }
        await #expect(throws: CancellationError.self) { try await ran.value }
        here.system.whileGiven = {}
        #expect(try await PhotoList.open(for: here.vault, key: here.key).waiting().count == 1)
        here.served.recordDown = 503
        try await here.desk.turnOff {}
        #expect((try? await here.desk.pass()) != false, "the record hasn't heard yet")
        here.served.recordDown = nil
        #expect(try await here.desk.pass() == false)
        #expect(try await here.desk.look() == nil)
        #expect(try await PhotoList.open(for: here.vault, key: here.key).waiting().isEmpty)
        #expect(try await here.vault.backupPlaces().isEmpty)
        #expect(try await here.there() == ["1"])
    }

    /*
     * A question is shown once while HushOS is closed, by the first pass that can show it; another person joining makes
     * another question. The week counts from the last pass that got to its end.
     */
    @Test func aQuestionIsShownOnce() async throws {
        let here = try await Here()
        defer { here.done() }
        func said() -> [String] { here.notices.said.withLock { said in defer { said = [] }; return said } }
        #expect(try await here.desk.choose(BackupChoice(), at: here.place, answering: nil, fromToday: false) == .saved)
        #expect(said() == ["through"], "from the moment it is on")
        here.gallery.take("1", "photo 1", 1)
        here.share()
        here.notices.shows.withLock { $0 = false }
        _ = try await here.desk.pass()
        here.notices.shows.withLock { $0 = true }
        _ = try await here.desk.pass()
        #expect(said() == ["asks"])
        _ = try await here.desk.pass()
        #expect(said().isEmpty)
        let erik = "44444444-0000-4000-8000-000000000009"
        here.served.share(here.server.a, with: erik, id: "33333333-0000-4000-8000-000000000002", email: "erik@example.com")
        here.routes.audiences[here.server.a]?.append("person:\(erik)")
        _ = try await here.desk.pass()
        #expect(said() == ["asks"], "somebody else")
        guard case .question(let question) = try await here.desk.look()?.asks else { Issue.record("not asked"); return }
        #expect(try await here.desk.answer(question) == .saved)
        _ = try await here.desk.pass()
        #expect(said() == ["through"])
        here.phone.state = BackupNow(online: true, costly: true, low: false, asked: false)
        _ = try await here.desk.pass()
        #expect(said().isEmpty, "waiting for Wi-Fi is no end")
        try await here.desk.turnOff {}
        #expect(said() == ["off"])
    }

    /*
     * The account leaves the phone as its pass comes to an end. Fails if what that shows, or the week it sets, comes after the
     * sign-out took all of it down.
     */
    @Test(arguments: [false, true]) func nothingIsShownOfAnAccountThatLeft(asks: Bool) async throws {
        let here = try await Here()
        defer { here.done() }
        #expect(try await here.desk.choose(BackupChoice(), at: here.place, answering: nil, fromToday: false) == .saved)
        here.gallery.take("1", "photo 1", 1)
        if asks { here.share() }
        here.notices.said.withLock { $0 = [] }
        here.notices.before = { [epoch = here.epoch] in TemporaryCopies.endAccount(epoch) }
        _ = try? await here.desk.pass()
        #expect(here.notices.said.withLock(\.self).isEmpty && here.system.sent == (asks ? 0 : 1))
    }

    /* How a run comes to its end. */
    enum Over: CaseIterable, Sendable { case through, stopped, threw }
    /* Fails if a run that is over stays in memory, with the library it read, its connection to the database and all it was given to ask by. */
    @Test(arguments: Over.allCases) func nothingOfARunStaysBehind(over: Over) async throws {
        final class Given: Sendable {}
        struct Left { weak var it: Given? }
        let here = try await Here()
        defer { here.done() }
        here.gallery.take("1", "photo 1", 1)
        func run() async throws -> Left {
            let its = Given(), turn = BackupTurn()
            if over == .stopped { here.gallery.whileRead = { turn.stops() } }
            let ran = await Result { [gallery = here.gallery] in
                try await here.made().run({
                    if over == .threw { throw URLError(.cannotOpenFile) }
                    return gallery.listed()
                }, videosToo: { withExtendedLifetime(its) { true } }, turn: turn)
            }
            here.gallery.whileRead = {}
            switch ran {
            case .success(let ran): #expect(over == .through && ran?.ends == .through)
            case .failure: #expect(over != .through)
            }
            return Left(it: its)
        }
        let left = try await run()
        for _ in 0 ..< 100 where left.it != nil { try await Task.sleep(for: .milliseconds(20)) }
        #expect(left.it == nil)
    }

    /*
     * Two connections: a choice lands, or another pass begins, as one is about to write. Fails if that one decides by what it read
     * before: what was left out of the folder photos go to by now would all go up, its work be finished after Turn off, or what
     * waits under this very key be gone.
     */
    @Test(arguments: ["chosen next", "chosen", "off", "begun"]) func whatIsDecidedIsReadAsItIsWritten(_ what: String) async throws {
        let here = try await Here(), one = PhotoRef(id: "1")
        defer { here.done() }
        let list = try await PhotoList.open(for: here.vault, key: here.key)
        func at(_ folder: String) -> PhotoTarget { PhotoTarget(space: here.place.space, folder: folder, open: false) }
        try list.choose(BackupChoice(), at: at("a"))
        try list.keepOlder([one], off: true, at: at("b"))
        let other = try here.mirror(), space = here.place.space
        #expect(other.exec("BEGIN IMMEDIATE") && other.exec("DELETE FROM photos_state WHERE name = 'goes to next'") && other.exec("UPDATE photos_state SET value = '\(space) b' WHERE name = 'goes to'"))
        #expect(other.exec("UPDATE photos_state SET value = 'another' WHERE name = 'key'") && other.exec("INSERT INTO photos_waiting (upload_id, record) VALUES ('theirs', '{}')"))
        // However slow this machine is.
        _ = list.mirror.exec("PRAGMA busy_timeout = 60000")
        let (next, third) = (at("c"), at("b"))
        // The list is this test's alone, and nobody else touches it until that is over.
        struct Late: @unchecked Sendable { let write: () throws -> Void }
        let late = Late {
            switch what {
            case "chosen next": try list.keepOlder([], off: false, at: next)
            case "chosen": try list.choose(BackupChoice(), at: next)
            case "off": try list.choose(nil)
            default: try list.mirror.photosBegin(key: "another", gate: list.gate)
            }
        }
        let writes = Task.detached { try late.write() }
        try await Task.sleep(for: .milliseconds(500))
        #expect(other.exec("COMMIT"))
        try await writes.value
        if what == "off" { #expect(try list.choice(of: third) == 1 && list.choice(of: at("a")) == 0) }
        else if what == "begun" { #expect(try list.mirror.photosWaiting().map(\.upload) == ["theirs"]) }
        else { #expect(try list.older(at: third) == [one: true]) }
    }

    /*
     * A photo the person deleted for good in HushOS, and that is still on the phone, is said beside those that are backed up
     * and stays unsent, until it is gone from the phone too.
     */
    @Test func whatThePersonDeletedIsSaidAndNotSent() async throws {
        let here = try await Here(), place = PhotoTarget(space: here.place.space, folder: here.place.folder, open: false)
        defer { here.done() }
        func found() async throws -> BackupFound {
            _ = try await here.run()
            return try #require(try await here.vault.backupFound(at: here.place, of: [here.gallery.source], key: here.key))
        }
        for day in 1 ... 3 { here.gallery.take("\(day)", "photo \(day)", day) }
        guard case .done(3, _) = try await found().says() else { Issue.record("not done"); return }
        try here.mirror().changePhoto(PhotoRef(id: "1"), at: place, era: here.gallery.era, gate: await here.vault.copyGate(familyWorkspace: nil)) { row in
            var row = row
            row?.sent.lost = .deleted
            return row
        }
        let sent = here.system.sent, its = try await found()
        #expect(its.says() == .partly(done: 2, photos: 3) && its.seen.deleted == 1)
        #expect(its.seen.lostThere + its.seen.unreadable == 0 && its.lost.isEmpty && here.system.sent == sent)
        here.gallery.photos["1"] = nil
        guard case .done(2, _) = try await found().says() else { Issue.record("gone from the phone as well"); return }
    }

    /* "Backed up" is said by a run that listed the photos after the person last took in more, and by no other. */
    @Test func aRunThatBeganBeforeDoesntSpeakForWhatCameSince() async throws {
        let here = try await Here(), place = PhotoTarget(space: here.place.space, folder: here.place.folder, open: false)
        defer { here.done() }
        #expect(try await here.desk.choose(BackupChoice(videos: false), at: here.place, answering: nil, fromToday: false) == .saved)
        nonisolated(unsafe) let list = try await PhotoList.open(for: here.vault, key: here.key)
        let one = PickedPhoto(photo: PhotoRef(id: "1"), name: "1.HEIC", mime: nil, size: 10, modified: nil)
        func seen() throws -> BackupSays? { try list.seen(at: place, of: "src")?.says() }
        func run(_ meanwhile: () async throws -> Void = {}) async throws {
            let watch = BackupWatch(list, at: place, of: "src")
            watch.lists()
            watch.listed([one], marks: [:])
            try await meanwhile()
            watch.told([one.photo: .inHushOS])
            watch.ended(.through, marks: [:])
        }
        try await run()
        #expect(try seen() == .done(photos: 1, last: nil))
        try await here.desk.change { $0.mobileData = true }
        #expect(try seen() == .done(photos: 1, last: nil), "no more than before")
        try await here.desk.change { $0.videos = true }
        #expect(try seen() == .going(done: 1, photos: 1))
        try await run()
        #expect(try seen() == .done(photos: 1, last: nil))
        try await run { try await here.desk.change { $0.videos = false }; try await here.desk.change { $0.videos = true } }
        #expect(try seen() == .going(done: 1, photos: 1))
        try await run()
        #expect(try seen() == .done(photos: 1, last: nil))
    }

    /*
     * The screen follows a run, and is asked about it after the app was closed. Fails if it begins at nothing though all is there,
     * if what is still to come is left out, if a photo others deleted counts as backed up, or if it says when the last one landed
     * by one that was there already.
     */
    @Test func whatARunFoundIsKept() async throws {
        let here = try await Here(), place = PhotoTarget(space: here.place.space, folder: here.place.folder, open: false)
        defer { here.done() }
        nonisolated(unsafe) var steps: [BackupSeen] = []
        func pass(days: Double) async throws -> BackupFound {
            here.later(days: days)
            nonisolated(unsafe) let mirror = try here.mirror(), source = here.gallery.source
            @Sendable func note() { if let its = try? mirror.photosSeen(at: place, of: source), let seen = try? JSONDecoder().decode(BackupSeen.self, from: Data(its.utf8)) { steps.append(seen) } }
            // As an app calls it: nobody else follows the run.
            let run = try await here.made(), ran = try await run.run({ [gallery = here.gallery] in gallery.listed() }, told: { _ in note() })
            #expect(ran != nil)
            try await here.launch()
            return try #require(try await here.vault.backupFound(at: here.place, of: [here.gallery.source], key: here.key))
        }
        #expect(try await here.vault.backupFound(at: here.place, of: [here.gallery.source], key: here.key) == nil)
        for day in 1 ... 60 { here.gallery.take("\(day)", "photo \(day)", day) }
        let done = try await pass(days: 0).says()
        guard case .done(60, let first?) = done else { Issue.record("\(done)"); return }
        #expect(steps.first?.photos == 60 && steps[0].size > 0)
        #expect(steps.contains { $0.inHushOS > 0 && $0.waits > 0 })
        steps = []
        #expect(try await pass(days: 1).says() == done)
        #expect(steps.allSatisfy { $0.inHushOS == 60 })
        // One that others deleted, and one that is there no more on the phone either.
        for id in ["1", "2"] {
            try here.mirror().changePhoto(PhotoRef(id: id), at: place, era: here.gallery.era, gate: await here.vault.copyGate(familyWorkspace: nil)) { row in
                var row = row
                row?.sent.lost = .lostThere
                return row
            }
        }
        here.gallery.photos["2"] = nil
        let found = try await pass(days: 1)
        #expect(found.says() == .partly(done: 58, photos: 59))
        #expect(found.seen.lostThere == 1 && found.lost == [.lostThere: 2] && found.seen.last == first)
        // Found only once the photos were listed, as the month's question finds it.
        nonisolated(unsafe) let row = try here.mirror(), era = here.gallery.era
        let gate = await here.vault.copyGate(familyWorkspace: nil)
        here.later(days: 1)
        _ = try await here.made().run({ [gallery = here.gallery] in gallery.listed() }, told: { _ in
            try? row.changePhoto(PhotoRef(id: "3"), at: place, era: era, gate: gate) { its in
                var its = its
                its?.sent.lost = .lostThere
                return its
            }
        })
        #expect(try await here.vault.backupFound(at: here.place, of: [here.gallery.source], key: here.key)?.seen.lostThere == 2)
        // The phone has another picture by now, and can't read it: what was lost is there no more.
        here.gallery.take("1", "an edit", 1)
        here.gallery.marks["1"] = "2"
        here.gallery.broken = ["1"]
        #expect(try await pass(days: 1).seen.lostThere == 1)
    }

    /*
     * All are there, and the next look ends early. Fails if the screen says anything less than before, if one that needs the person
     * is hidden behind it, or if a photo nobody looked at yet is called backed up though the phone knows better.
     */
    @Test func aLookThatEndsEarlyTakesNothingBack() async throws {
        let here = try await Here(), place = PhotoTarget(space: here.place.space, folder: here.place.folder, open: false)
        defer { here.done() }
        nonisolated(unsafe) let list = try await PhotoList.open(for: here.vault, key: here.key)
        func seen() throws -> BackupSeen { try #require(try list.seen(at: place, of: "src")) }
        func watch() -> BackupWatch { BackupWatch(list, at: place, of: "src") }
        func photo(_ id: String, live: Bool = false) -> PickedPhoto { PickedPhoto(photo: PhotoRef(id: id), name: "\(id).HEIC", mime: nil, size: 10, modified: nil, video: live ? .beside(mime: nil) : nil) }
        func sent(_ id: String, role: String = "", hidden: Bool = false, mark: String? = "1", lost: PhotoLoss? = nil) throws {
            try list.mirror.changePhoto(PhotoRef(id: id, role: role), at: place, era: "", gate: list.gate) { _ in
                ListedPhoto(sent: PhotoSent(mark: mark, fingerprint: "print \(id)", blanked: false, hidden: hidden, lost: lost, owed: []), copy: PhotoCopy(id: id, versionId: "v"), askedAt: Date(), shared: false)
            }
        }
        // The library has them as they were read last.
        try list.mirror.photosFollow(era: "", gate: list.gate)
        let same = Dictionary(uniqueKeysWithValues: ["1", "2", "3"].flatMap { [(PhotoRef(id: $0), "1"), (PhotoRef(id: $0, role: PhotoRef.video), "1")] })
        let all = ["1", "2", "3"].map { photo($0) }
        for one in all { try sent(one.photo.id) }
        var one = watch()
        one.listed(all, marks: same)
        one.told([PhotoRef(id: "1"): .inHushOS])
        #expect(try seen().says() == .going(done: 3, photos: 3), "two nobody looked at")
        one.ended(.through, marks: [:])
        let done = try seen().says()
        #expect(done == .done(photos: 3, last: nil))
        for end in [.held(.offline), .stopped(.later)] as [BackupEnds] {
            watch().ended(end, marks: [:])
            #expect(try seen().says() == done, "before anything was listed")
            one = watch()
            one.listed(all, marks: same)
            #expect(try seen().says() == done)
            one.told([PhotoRef(id: "1"): .inHushOS])
            one.ended(end, marks: [:])
            #expect(try seen().says() == done)
        }
        watch().ended(.stopped(.trash), marks: [:])
        #expect(try seen().says() == .stuck(.trash) && seen().photos == 3)
        // What the phone knows of the others counts before they are looked at, a Live Photo as one.
        try sent("1", hidden: true)
        try sent("2", lost: .missing)
        try sent("3", role: PhotoRef.video, lost: .lostThere)
        try sent("3", lost: .lostThere)
        #expect(try list.mirror.photosLost(at: place) == [.notBackedUp: 1, .lostThere: 1])
        _ = try list.mayBeThere([AskedPhoto(photo: PhotoRef(id: "4"), print: "a"), AskedPhoto(photo: PhotoRef(id: "5"), print: "b")], clear: [], at: place, of: "src")
        try list.anyway([AskedPhoto(photo: PhotoRef(id: "5"), print: "b")], at: place)
        watch().listed([photo("1"), photo("2"), photo("3", live: true), photo("4"), photo("5"), photo("6")], marks: same)
        let now = try seen()
        #expect(now.hidden == 1 && now.waits == 3 && now.mayBeThere == 1 && now.inHushOS == 1)
        #expect(now.lostThere == 1 && now.unreadable == 1 && now.unsound == 1)
        // Which of them HushOS lost can't be read as a look ends: nothing is said of it then, and never that all is well.
        one = watch()
        one.listed([photo("3", live: true)], marks: same)
        let kept = try seen()
        #expect(list.mirror.exec("ALTER TABLE photos_sent RENAME COLUMN lost TO away"))
        one.ended(.through, marks: [:])
        #expect(list.mirror.exec("ALTER TABLE photos_sent RENAME COLUMN away TO lost"))
        #expect(try seen() == kept)
        // One that is gone from the phone by the time it is read isn't said to be on it, nor is what an edit took the place of,
        // which can't go: of a Live Photo, that of either half.
        for edited in [false, true] {
            one = watch()
            one.listed([photo("2"), photo("3", live: true)], marks: same)
            #expect(try seen().lostThere == 1 && seen().unreadable == 1)
            one.told([PhotoRef(id: "2"): edited ? .tooLarge : nil, PhotoRef(id: "3"): edited ? .mayBeThere : nil])
            #expect(try seen().lostThere == 0 && seen().unreadable == 0)
        }
        // Nor where only one half of it is the same.
        watch().listed([photo("2"), photo("3", live: true)], marks: [PhotoRef(id: "2"): "1", PhotoRef(id: "3"): "1", PhotoRef(id: "3", role: PhotoRef.video): "2"])
        #expect(try seen().lostThere == 0 && seen().unreadable == 1)
        // A look that can't tell takes the mark off the row, and answers as before.
        one = watch()
        one.listed([photo("2")], marks: same)
        #expect(try seen().unreadable == 1)
        try sent("2", mark: nil, lost: .missing)
        one.told([PhotoRef(id: "2"): .waits])
        #expect(try seen().unreadable == 0)
        // Nobody can say whether it is still here, and it isn't called backed up either.
        for (lost, unsound) in [(nil, 0), (.lostThere, 1)] as [(PhotoLoss?, Int)] {
            try sent("2", lost: lost)
            one = watch()
            one.listed([photo("2")], marks: [:])
            one.ended(lost == nil ? .through : .held(.offline), marks: [:])
            #expect(try seen().unsound == unsound && seen().lostThere == 0)
        }
        // A large library that is gone all at once: each takes itself off, and no other is looked at for it.
        let many = (0 ..< 20_000).map { photo("many \($0)", live: true) }
        one = watch()
        one.listed(many, marks: Dictionary(uniqueKeysWithValues: many.map { ($0.photo, "1") }))
        let took = ContinuousClock().measure { one.told(Dictionary(uniqueKeysWithValues: many.map { ($0.photo, nil) })) }
        #expect(try took < .seconds(10) && one.files.isEmpty && seen().photos == 0)
        // What they are is known by the words for it: a Live Photo is a photo.
        let clips = ["7", "8"].map { PickedPhoto(photo: PhotoRef(id: $0), name: "\($0).mov", mime: "video/quicktime", size: 5, modified: nil) }
        one = watch()
        one.listed(clips + [photo("9"), photo("3", live: true)], marks: same)
        one.told([PhotoRef(id: "7"): .tooLarge, PhotoRef(id: "3"): .tooLarge, PhotoRef(id: "8"): .noRoom, PhotoRef(id: "9"): .noRoom])
        #expect(try seen().tooLarge == 2 && seen().videosTooLarge == 1 && seen().noRoom == 2 && seen().videosNoRoom == 1)
        // Of a Live Photo that is a plain one by now, only the picture counts.
        try sent("3")
        watch().listed([photo("3")], marks: same)
        #expect(try seen().inHushOS == 1 && seen().unsound == 0 && seen().lostThere == 0)
        // Its video is gone from the phone, and what was asked of that with it.
        _ = try list.mayBeThere([AskedPhoto(photo: PhotoRef(id: "3", role: PhotoRef.video), print: "v")], clear: [], at: place, of: "src")
        // Nor is anything asked of another library's any less, or held back.
        for source in ["src", "other"] {
            try list.holdBack("held \(source)", at: place, HeldPhoto(era: "", source: source, files: [], unread: false))
            _ = try list.mayBeThere([AskedPhoto(photo: PhotoRef(id: "asked \(source)"), print: "c")], clear: [], at: place, of: source)
        }
        try list.only([PhotoRef(id: "3"), PhotoRef(id: "4")], at: place, of: "src")
        #expect(try list.asked(at: place, of: ["src"]).map(\.photo) == [PhotoRef(id: "4")])
        #expect(try list.asked(at: place, of: ["other"]).map(\.photo.id) == ["asked other"])
        #expect(try list.heldBack(at: place, of: ["src", "other"], unread: false).map(\.key.id) == ["held other"])
    }

    /*
     * HushOS had the picture, and the person said yes to it with its video. Then she edits it into another picture HushOS has too,
     * so that only the video would go. Fails if it goes beside a picture she wasn't asked about.
     */
    @Test func aYesIsForThePictureThatIsThereToo() async throws {
        let here = try await Here()
        defer { here.done() }
        let plain = try Data(contentsOf: Checkout.file("e2e/fixtures/images/plain.jpg"))
        here.gallery.take("1", plain, 1)
        here.gallery.take("2", plain + Data([1]), 2)
        #expect(try await here.run().standing(.inHushOS) == ["1", "2"])
        here.gallery.videos["1"] = try Data(contentsOf: Checkout.file("e2e/fixtures/media/clip.mov"))
        let asks = try await here.run()
        #expect(asks.heldBack() == ["1"])
        try await here.anyway("1", asks)
        here.gallery.take("1", plain + Data([1]), 1)
        here.gallery.marks["1"] = "2"
        let asksAgain = try await here.run()
        #expect(asksAgain.heldBack() == ["1"] && here.system.sent == 2)
        try await here.anyway("1", asksAgain)
        #expect(try await here.run().standing(.inHushOS) == ["1", "2"] && here.system.sent == 3)
    }

    /* The picture was there as its video was held back, and HushOS lost it since. Fails if nobody is asked about the two any more, or if one goes without the other. */
    @Test func aHeldBackPhotoWhosePictureIsLostIsStillAskedAbout() async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.take("1", try Data(contentsOf: Checkout.file("e2e/fixtures/images/plain.jpg")), 1)
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        here.gallery.videos["1"] = try Data(contentsOf: Checkout.file("e2e/fixtures/media/clip.mov"))
        #expect(try await here.run().heldBack() == ["1"])
        here.states[try await here.id(of: "1.HEIC")] = "missing"
        here.later(days: 31)
        let asks = try await here.run()
        #expect(asks.heldBack() == ["1"] && here.system.sent == 1)
        try await here.anyway("1", asks)
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        #expect(try await here.files().map(\.half) == [nil, .picture, .video])
    }

    /* Another of the person's phones had no such doubt. Fails if this one says for ever that a photo waits which is in HushOS. */
    @Test func whatIsHeldBackIsFoundInHushOS() async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.take("1", try Data(contentsOf: Checkout.file("e2e/fixtures/images/plain.jpg")), 1)
        here.gallery.videos["1"] = try Data(contentsOf: Checkout.file("e2e/fixtures/media/clip.mov"))
        #expect(try await here.run().heldBack() == ["1"])
        // The same two files, not as one photo.
        here.gallery.photos["a"] = here.gallery.photos["1"]
        here.gallery.photos["b"] = (try Data(contentsOf: Checkout.file("e2e/fixtures/media/clip.mov")), 1)
        #expect(try await here.run().standing(.inHushOS).isSuperset(of: ["a", "b"]))
        #expect(try await here.run().standing(.inHushOS) == ["1", "a", "b"])
        #expect(here.system.sent == 2)
        #expect(try here.mirror().photosHeld(at: PhotoTarget(space: here.place.space, folder: here.place.folder, open: false)).isEmpty)
        // What the phone noted of them says that it is these bytes, or a third photo of them would go up beside them.
        let list = try await PhotoList.open(for: here.vault, key: here.key)
        for (name, bytes) in [("a.HEIC", here.gallery.photos["a"]?.bytes), ("b.HEIC", here.gallery.photos["b"]?.bytes)] {
            let id = try await here.id(of: name)
            let version = try #require(here.server.nodes[id]?.currentVersion?.id)
            #expect(try here.mirror().photoRead(version) == list.keyed(base64urlEncode(bytes: Data(SHA256.hash(data: try #require(bytes))))))
        }
    }

    /* Its video is changed to one that names no place. Fails if the photo is held back for what the old one said. */
    @Test func aChangedVideoIsLookedAtAnew() async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.take("1", try Data(contentsOf: Checkout.file("e2e/fixtures/images/plain.jpg")), 1)
        here.gallery.videos["1"] = try Data(contentsOf: Checkout.file("e2e/fixtures/media/clip.mov"))
        #expect(try await here.run().heldBack() == ["1"])
        (here.gallery.videos["1"], here.gallery.marks["1video"]) = (try Self.video("1"), "2")
        #expect(try await here.run().standing(.inHushOS) == ["1"] && here.system.sent == 2)
    }

    /* Fails if the copies of photos that don't go stay on the phone while others are copied: with many of them it is full. */
    @Test func whatDoesNotGoLeavesNoCopy() async throws {
        let here = try await Here()
        defer { here.done() }
        for day in 1 ... 4 {
            here.gallery.take("\(day)", try Data(contentsOf: Checkout.file("e2e/fixtures/images/plain.jpg")) + Data("\(day)".utf8), day)
            here.gallery.videos["\(day)"] = try day == 2 ? Data("no video".utf8) : Data(contentsOf: Checkout.file("e2e/fixtures/media/clip.mov")) + Self.end("\(day)")
        }
        // Read by the look, and torn as it is copied.
        here.gallery.tears = { $0 == 14 }
        nonisolated(unsafe) var most = 0
        here.gallery.whileRead = {
            for name in (try? FileManager.default.contentsOfDirectory(atPath: AppGroup.temporary.path)) ?? [] where name.hasPrefix("copy-") {
                most = max(most, (try? FileManager.default.contentsOfDirectory(atPath: AppGroup.temporary.appendingPathComponent(name).path))?.count ?? 0)
            }
        }
        #expect(try await here.run().standing(.inHushOS).isEmpty)
        #expect(most == 2, "a picture and its video")
    }

    /* The phone has too little free for a long video. Fails if that is tried all the same, if nobody can say so, if newer or older photos wait for it, or if it never goes. */
    @Test func aPhotoThereIsNoRoomForHoldsUpNoOther() async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.take("1", "a photo", 1)
        here.gallery.take("2", Data(repeating: 7, count: 3 << 20), 2)
        here.gallery.take("3", "another", 3)
        // As much as stays free, and room for the video or for its parts, but not for both.
        here.phone.room = 105 << 20
        let ran = try await here.run()
        #expect(ran.ends == .through && ran.standing(.noRoom) == ["2"] && ran.standing(.inHushOS) == ["1", "3"])
        // It grows while the run goes on, as what was sealed for others is sent.
        #expect(try await here.run(rest: { here.phone.room = 107 << 20; try await here.system.goesOn() }).standing(.inHushOS) == ["1", "3"], "nothing to wait for")
        here.phone.room = 105 << 20
        here.gallery.take("4", "one more", 0)
        #expect(try await here.run(rest: { here.phone.room = 107 << 20; try await here.system.goesOn() }).standing(.inHushOS) == ["1", "2", "3", "4"])
    }

    /*
     * Its parts take more than its bytes, and what is copied before them takes room as well. Fails if a photo is begun that leaves
     * less free than stays free, or if a video is copied after a picture that took the last of it only to be looked at.
     */
    @Test func whatStaysFreeStaysFree() async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.take("1", Data(repeating: 7, count: 3 << 20), 1)
        here.phone.room = 106 << 20 + 50_000
        #expect(try await here.run().standing(.noRoom) == ["1"])
        here.phone.room = 107 << 20
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        here.phone.room = nil
        here.gallery.videos["1"] = try Self.video("1")
        let before = here.gallery.reads
        // The look reads the video, and then the picture is copied.
        here.gallery.whileRead = { if here.gallery.reads == before + 2 { here.phone.room = 100 << 20 } }
        #expect(try await here.run().standing(.noRoom) == ["1"])
        here.phone.room = nil
        #expect(try await here.run().standing(.inHushOS) == ["1"])
    }

    /*
     * One turn sends in two goes what the phone has no room for at once, and the first is a file by the second. Fails if an edit
     * then gets that one's name.
     */
    @Test(arguments: [false, true]) func namesAreKeptForAWholeTurn(_ ordinary: Bool) async throws {
        let here = try await Here()
        defer { here.done() }
        for (id, day) in [("1", 1), ("2", 2)] where !ordinary || id == "1" {
            here.gallery.names[id] = "IMG.HEIC"
            here.gallery.take(id, "photo \(id)", day)
        }
        _ = try await here.run()
        for (id, day) in [("1", 1), ("2", 2)] {
            here.gallery.take(id, "now \(id)", day)
            here.gallery.marks[id] = "2"
        }
        if ordinary { here.gallery.names["2"] = "IMG (edited).HEIC" }
        let copies = here.gallery.reads + 3, gate = here.vault.copyGate(familyWorkspace: nil)
        // The newer one is copied, and then there is no room for the other's copy beside it.
        here.gallery.whileRead = { if here.gallery.reads == copies { here.phone.room = 0 } }
        here.system.whileGiven = {
            here.system.whileGiven = {}
            here.phone.room = nil
            // Nothing else is begun before it is sent.
            for row in try here.rows() {
                let large = WaitingBackup(upload: row.upload, print: row.print, size: 500 << 20)
                try here.mirror().putPhotoWaiting(row.upload.id, String(decoding: JSONEncoder().encode(large), as: UTF8.self), gate: gate)
            }
        }
        #expect(try await here.run().standing(.inHushOS) == ["1", "2"])
        #expect(try await here.files().map(\.name).filter { $0.hasPrefix("IMG (") } == ["IMG (edited 2).HEIC", "IMG (edited).HEIC"])
        #expect(here.finished.suffix(2) == [1, 1], "in two goes")
    }

    /*
     * A photo is edited over and over, a Live Photo too, once before the last edit is there. Fails if two files of the folder
     * can't be told apart by name, or if the video of an edit isn't named as its picture.
     */
    @Test func eachEditHasANameOfItsOwn() async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.take("1", "a photo", 1)
        here.gallery.take("2", "a live one", 2)
        here.gallery.videos["2"] = try Self.video("2")
        #expect(try await here.run().standing(.inHushOS) == ["1", "2"])
        func edits(_ time: Int) throws {
            here.gallery.take("1", "edit \(time)", 1)
            here.gallery.take("2", "live edit \(time)", 2)
            here.gallery.videos["2"] = try Self.video("2 \(time)")
            for file in ["1", "2", "2video"] { here.gallery.marks[file] = "\(time + 1)" }
        }
        try edits(1)
        await #expect(throws: CancellationError.self) { try await here.run(rest: { throw CancellationError() }) }
        try edits(2)
        #expect(try await here.run().standing(.inHushOS) == ["1", "2"])
        let files = try await here.files()
        #expect(files.map(\.name) == ["1 (edited 2).HEIC", "1 (edited).HEIC", "1.HEIC", "2 (edited 2).HEIC", "2 (edited 2).mov", "2 (edited).HEIC", "2 (edited).mov", "2.HEIC", "2.mov"])
        // Two of one name, as cameras give them, both edited.
        for id in ["3", "4"] {
            here.gallery.names[id] = "IMG.HEIC"
            here.gallery.take(id, "photo \(id)", 3)
        }
        _ = try await here.run()
        for id in ["3", "4"] {
            here.gallery.take(id, "edited \(id)", 3)
            here.gallery.marks[id] = "2"
        }
        #expect(try await here.run().standing(.inHushOS) == ["1", "2", "3", "4"])
        #expect(try await here.files().map(\.name).filter { $0.hasPrefix("IMG (") } == ["IMG (edited 2).HEIC", "IMG (edited).HEIC"])
        for stem in ["2.", "2 (edited).", "2 (edited 2)."] { #expect(Set(files.filter { $0.name.hasPrefix(stem) }.map(\.pair)).count == 1) }
    }

    /*
     * Only the video changed, and the server doesn't say that the picture is there. Fails if the video goes up without it and the
     * photo is called backed up, or if a picture HushOS lost doesn't come back with it.
     */
    @Test(arguments: ["missing", "set-aside", "replaced", "a word of tomorrow"]) func aHalfThatMayBeLostIsNoHalf(_ state: String) async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.take("1", "a photo", 1)
        here.gallery.videos["1"] = try Self.video("1")
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        here.states[try await here.id(of: "1.HEIC")] = state
        (here.gallery.videos["1"], here.gallery.marks["1video"]) = (try Self.video("2"), "2")
        let ran = try await here.run()
        if state == "missing" {
            #expect(ran.standing(.inHushOS) == ["1"])
            #expect(try await here.files().map(\.half).sorted { ($0 == .picture ? 0 : 1) < ($1 == .picture ? 0 : 1) } == [.picture, .picture, .video, .video])
        } else {
            #expect(ran.standing(.waits) == ["1"] && here.system.sent == 2)
        }
    }

    /* The library names every photo twice. Fails if one goes up twice, and is counted twice against the storage. */
    @Test func whatTheLibraryNamesTwiceGoesOnce() async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.doubled = true
        here.gallery.take("1", "a photo", 1)
        here.gallery.take("2", "a live one", 2)
        here.gallery.videos["2"] = try Self.video("2")
        #expect(try await here.run().standing(.inHushOS) == ["1", "2"])
        #expect(here.server.begins.count == 3)
    }

    /*
     * A photo is on its way when a newer look finds it gone from the phone, or edited. Fails if its landing says that a photo is
     * backed up which isn't on the phone, or an edit that isn't in HushOS.
     */
    @Test(arguments: [false, true]) func aLandingSaysNothingOfANewerPicture(_ edited: Bool) async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.take("1", "a photo", 1)
        nonisolated(unsafe) var news = false, said: [BackupStands?] = []
        let run = here.made(rest: {
            if !news {
                news = true
                if edited {
                    here.gallery.take("1", "an edit", 1)
                    here.gallery.marks["1"] = "2"
                    here.gallery.broken = ["1"]
                } else { here.gallery.photos["1"] = nil }
                return
            }
            try await here.system.goesOn()
        })
        nonisolated(unsafe) var again = false
        let ran = try await run.run({ here.gallery.listed() }, newer: { defer { again = again || news }; return news && !again }, told: { said += $0.filter { $0.key.id == "1" }.values })
        #expect(here.system.sent == 1)
        #expect(ran?.photos[PhotoRef(id: "1")] == (edited ? BackupStands.waits : nil))
        #expect(!said.contains(.inHushOS))
    }

    /*
     * The backup folder was deleted for good, or lies in the Trash. Fails if the run only says that something couldn't be checked,
     * for it would try for ever and the person never hear that another folder is needed; or if somebody else's 404 says it is gone.
     */
    @Test func aFolderThatIsGoneIsSaidToBe() async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.take("1", "a photo", 1)
        here.away = (404, ["code": "not-found", "message": "This item no longer exists."])
        #expect(try await here.run().ends == .stopped(.folderGone))
        here.away = (409, ["code": "trashed", "message": "This item is in the trash."])
        #expect(try await here.run().ends == .stopped(.trash))
        for other in [(404, ["message": "Sign in to the Wi-Fi."]), (503, ["message": "Down."])] {
            here.away = other
            #expect(try await here.run().ends == .unchecked)
        }
        here.away = nil
        #expect(try await here.run().standing(.inHushOS) == ["1"])
    }

    /*
     * The person takes the folder out while photos wait for it, and chooses it again before a run has seen that. Fails if a photo
     * goes up that waited then and that she has deleted from the phone since, or if iOS still sends it.
     */
    @Test func aFolderChosenAgainGetsNothingFromBefore() async throws {
        let here = try await Here()
        defer { here.done() }
        for day in 1 ... 2 { here.gallery.take("\(day)", "photo \(day)", day) }
        await #expect(throws: CancellationError.self) { try await here.run(rest: { throw CancellationError() }) }
        try await here.system.goesOn(1)
        let place = here.place
        #expect(try await here.vault.chooseBackup(name: "Phone") { $0 = [] } == .saved)
        // What another vault wrote down of one meanwhile brings none back.
        for row in try here.rows() { try here.mirror().putPhotoWaiting(row.upload.id, String(decoding: JSONEncoder().encode({ var row = row; row.left = nil; return row }() as WaitingBackup), as: UTF8.self), gate: here.vault.copyGate(familyWorkspace: nil)) }
        #expect(try await here.vault.chooseBackup(name: "Phone") { $0 = [place] } == .saved)
        here.gallery.photos["2"] = nil
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        #expect(try await here.there() == ["1"] && here.routes.held.isEmpty)
        #expect(here.server.begins.count == 3)
    }

    /*
     * The same while a run goes on: as photos are read, as they are on their way, or just before they become files. Fails if one
     * lands, for she may have deleted it from the phone, or if the next run doesn't begin what is still there.
     */
    @Test(arguments: ["read", "sent", "finished"]) func aRunIsForTheChoiceItBeganWith(_ then: String) async throws {
        let here = try await Here()
        defer { here.done() }
        for day in 1 ... 2 { here.gallery.take("\(day)", "photo \(day)", day) }
        let gate = here.vault.copyGate(familyWorkspace: nil)
        @Sendable func again() throws {
            (here.gallery.whileRead, here.onRecord) = ({}, {})
            try here.chosenAgain(gate)
            here.gallery.photos["2"] = nil
        }
        if then == "read" { here.gallery.whileRead = { try again() } }
        nonisolated(unsafe) var rests = 0
        let ran = try await here.run(rest: {
            rests += 1
            try await here.system.goesOn()
            if rests == 1, then == "sent" { try again() }
            if rests == 1, then == "finished" { here.onRecord = { try again() } }
        })
        #expect(ran.ends == .stopped(.later))
        #expect(try await here.there().isEmpty && here.routes.held.isEmpty)
        #expect(await here.system.carried() == [:])
        #expect(try here.mirror().photosWaiting().isEmpty)
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        #expect(try await here.there() == ["1"])
    }

    /*
     * The person takes it back in the middle of reading a video, to compare it or to copy it. Fails if it is read to its end, or if a
     * picture beside it stays behind because videos are off.
     */
    @Test(arguments: [2, 9], [No.off, .mobile, .videos]) func nothingIsReadOnOnceItMayNotBe(at piece: Int, no: No) async throws {
        let here = try await Here(), on = Mutex(true), read = Mutex(0)
        defer { here.done() }
        (here.phone.state.costly, here.phone.mobileData) = (true, true)
        here.gallery.names["1"] = "1.MOV"
        // Seven pieces to compare it, and seven more to copy it.
        here.gallery.take("1", Data((0 ..< 6 << 20).map { UInt8(truncatingIfNeeded: $0 * 7 + $0 >> 9) }), 2)
        here.gallery.take("2", "a photo", 1)
        let gate = here.vault.copyGate(familyWorkspace: nil)
        here.gallery.given = { id, count in
            if id == "1" { read.withLock { $0 = count } }
            guard id == "1", count == piece else { return }
            switch no {
            case .off: #expect(throws: Never.self) { try here.chosenAgain(gate) }
            case .mobile: here.phone.mobileData = false
            default: on.withLock { $0 = false }
            }
        }
        let run = try await here.made().run({ [gallery = here.gallery] in gallery.listed() }, videosToo: { on.withLock { $0 } })
        let ran = try #require(run)
        #expect(read.withLock { $0 } == piece)
        #expect(ran.photos[PhotoRef(id: "1")] != .inHushOS)
        switch no {
        case .off: #expect(ran.ends == .stopped(.later) && here.server.begins.isEmpty)
        case .mobile: #expect(ran.ends == .held(.costly) && here.server.begins.isEmpty)
        default: #expect(ran.ends == .through && ran.photos == [PhotoRef(id: "2"): .inHushOS])
        }
    }

    enum Step: CaseIterable { case read, begun, waited }
    enum No: CaseIterable { case off, mobile, locked, signedOut, videos }
    /*
     * The person takes it back in the middle of a photo: it was read, it has its room at the server, or its address was waited
     * for. Fails if the next step is taken all the same, whichever it is: the server hears of it, it is sealed, or iOS has it.
     */
    @Test(arguments: Step.allCases, No.allCases) func eachStepOfAPhotoIsAskedAbout(step: Step, no: No) async throws {
        let here = try await Here(), said = Mutex(false)
        defer { here.done() }
        (here.phone.state.costly, here.phone.mobileData) = (true, true)
        here.gallery.names["1"] = "1.MOV"
        here.gallery.take("1", "a video", 1)
        let gate = here.vault.copyGate(familyWorkspace: nil), vault = here.vault!
        @Sendable func takenBack() {
            if said.withLock({ defer { $0 = true }; return $0 }) { return }
            switch no {
            case .off: #expect(throws: Never.self) { try here.chosenAgain(gate) }
            case .mobile: here.phone.mobileData = false
            case .signedOut: vault.close()
            case .locked, .videos: break
            }
        }
        switch step {
        case .read: here.gallery.whileRead = takenBack
        case .begun: here.system.whileAsked = takenBack
        case .waited: here.system.whileWaited = takenBack
        }
        let turn = BackupTurn { if no == .locked, said.withLock({ $0 }) { throw SessionOver(locked: true) } }
        let run = Task { try await here.made(rest: { throw CancellationError() }).run({ [gallery = here.gallery] in gallery.listed() }, videosToo: { no != .videos || !said.withLock { $0 } }, turn: turn) }
        _ = await run.result
        #expect(said.withLock { $0 })
        if step == .read { #expect(here.server.begins.isEmpty) }
        #expect(here.system.wasted == (step == .waited ? 1 : 0), "sealed")
        #expect(await here.system.carried()?.isEmpty == true, "handed over")
        try await here.system.goesOn()
        #expect(here.system.sent == 0)
        // What it left is for the next one.
        (here.system.whileAsked, here.system.whileWaited, here.gallery.whileRead) = ({}, {}, {})
        here.phone.state.costly = false
        if no == .signedOut { try await here.launch() }
        #expect(try await here.run().standing(.inHushOS) == ["1"] && here.routes.held.isEmpty)
    }

    /* Videos are turned off with the last parts of a large one on their way. Fails if it becomes a file, or keeps its room: a small one that is whole lands, and this was none yet. */
    @Test func aLargeVideoEndsWithVideosOff() async throws {
        let here = try await Here(), on = Mutex(true)
        defer { here.done() }
        here.gallery.names["1"] = "1.MOV"
        here.gallery.take("1", Self.film(1), 1)
        here.waves = { _, left in left }
        func run(rest: (@Sendable () async throws -> Void)? = nil) async throws -> BackupRan? {
            try await here.made(rest: rest).run({ [gallery = here.gallery] in gallery.listed() }, videosToo: { on.withLock { $0 } })
        }
        await #expect(throws: CancellationError.self) { try await run(rest: { throw CancellationError() }) }
        try await here.system.goesOn()
        #expect(here.system.puts.count == 9)
        on.withLock { $0 = false }
        #expect(try await run()?.photos.isEmpty == true)
        #expect(try await here.files().isEmpty && here.routes.held.isEmpty && here.rows().isEmpty)
    }

    /* A run was still sealing a photo as the folder was taken out and chosen again, and wrote it down only then. Fails if a later one finishes it. */
    @Test func whatIsWrittenDownTooLateIsLetGoOf() async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.take("1", "a photo", 1)
        await #expect(throws: CancellationError.self) { try await here.run(rest: { throw CancellationError() }) }
        try await here.system.goesOn()
        let row = try #require(try here.rows().first)
        let gate = here.vault.copyGate(familyWorkspace: nil)
        // Nor is one that was let go of for another reason, whatever is still written down of it.
        var left = row
        left.left = true
        for its in [left, row] { try here.mirror().putPhotoWaiting(row.upload.id, String(decoding: JSONEncoder().encode(its), as: UTF8.self), gate: gate) }
        #expect(try here.rows().map(\.left) == [true])
        try await here.forget(row)
        try here.chosenAgain(gate)
        try here.mirror().putPhotoWaiting(row.upload.id, String(decoding: JSONEncoder().encode(row), as: UTF8.self), gate: gate)
        here.gallery.photos["1"] = nil
        #expect(try await here.run().ends == .through)
        #expect(try await here.there().isEmpty && here.routes.held.isEmpty)
    }

    /*
     * Another folder's photos wait as one is taken out. Fails if those are let go of too.
     */
    @Test func onlyTheFolderThatIsTakenOutLosesWhatWaits() async throws {
        let here = try await Here()
        defer { here.done() }
        let other = BackupPlace(space: here.server.workspace, folder: here.server.b), place = here.place
        #expect(try await here.vault.chooseBackup(name: "Phone") { $0 = [place, other] } == .saved)
        here.gallery.take("1", "a photo", 1)
        await #expect(throws: CancellationError.self) { try await here.run(rest: { throw CancellationError() }) }
        #expect(try await here.vault.chooseBackup(name: "Phone") { $0 = [place] } == .saved)
        #expect(try here.rows().map(\.left) == [nil])
        #expect(try await here.run().standing(.inHushOS) == ["1"] && here.server.begins.count == 1)
    }

    /*
     * A month later more photos are due than one question takes. Fails if the rest waits for other days while the phone charges,
     * if the run goes on with it on the battery, or if it asks for ever about those it can't decide.
     */
    @Test func theMonthsQuestionGoesOnWhileThePhoneCharges() async throws {
        let here = try await Here()
        defer { here.done() }
        for n in 1 ... 230 { here.gallery.take("\(n)", "photo \(n)", n) }
        #expect(try await here.run().standing(.inHushOS).count == 230)
        nonisolated(unsafe) var waits = false
        func asks() async throws -> [Int] {
            let before = here.asked.count, turn = BackupTurn()
            #expect(try await here.made().run({ here.gallery.listed() }, turn: turn)?.ends == .through)
            waits = turn.waitsForPower
            return Array(here.asked[before...])
        }
        here.later(days: 31)
        #expect(try await asks() == [200] && waits, "the charger starts the rest")
        here.phone.charging = true
        #expect(try await asks() == [30] && !waits)
        here.phone.charging = false
        #expect(try await asks() == [] && !waits)
        here.phone.charging = true
        here.later(days: 31)
        // Nobody can say whose the new version is, so none is decided.
        for node in here.server.nodes.values where node.parentId == here.server.a { here.states[node.id] = "replaced" }
        #expect(try await asks() == [200, 30])
        here.states = [:]
        here.later(days: 31)
        // Taken while the last of them are asked about.
        nonisolated(unsafe) var came = false
        let before = here.asked.count
        let ran = try await here.run(newer: {
            if came || here.asked.count < before + 2 { return false }
            here.gallery.take("new", "just taken", 300)
            came = true
            return true
        })
        #expect(came && ran.standing(.inHushOS).contains("new"))
    }

    /* The last of the month's questions finds that HushOS lost a photo. Fails if the run says it is backed up all the same, and leaves it for another day. */
    @Test func whatTheLastQuestionFindsLostGoesUpAgain() async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.take("1", "a photo", 1)
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        try await here.old(200)
        here.states[try await here.id(of: "1.HEIC")] = "missing"
        here.later(days: 31)
        here.phone.charging = true
        let ran = try await here.run()
        #expect(here.asked.prefix(2) == [200, 1])
        #expect(ran.standing(.inHushOS) == ["1"] && here.system.sent == 2)
    }

    /* A photo is taken while the month's question goes on, and the phone says so once. Fails if it isn't sent. */
    @Test func aPhotoTakenDuringTheLastQuestionGoesToo() async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.take("1", "a photo", 1)
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        try await here.old(401)
        here.phone.charging = true
        nonisolated(unsafe) var came = false
        let ran = try await here.run(newer: {
            if came || here.asked.count < 2 { return false }
            here.gallery.take("new", "just taken", 300)
            came = true
            return true
        })
        #expect(here.asked.prefix(2) == [200, 200])
        #expect(ran.standing(.inHushOS) == ["1", "new"])
    }

    /* Where Photos itself has no video of a Live Photo, its picture goes, and is counted once as one that went so. */
    @Test func aLivePhotoWithoutAVideoGoesAsAPictureAndIsCounted() async throws {
        let here = try await Here()
        defer { here.done() }
        for day in 1 ... 3 { here.gallery.take("\(day)", "photo \(day)", day) }
        here.gallery.videos["1"] = .some(nil)
        // Sent by a run that the app's end cut off: the next one counts it.
        here.gallery.videos["2"] = .some(nil)
        await #expect(throws: CancellationError.self) { try await here.run(rest: { throw CancellationError() }) }
        try await here.launch()
        let ran = try await here.run()
        #expect(ran.standing(.inHushOS) == ["1", "2", "3"] && ran.withoutVideo == 2)
        #expect(try await here.files().map(\.half) == [nil, nil, nil])
        #expect(try await here.run().withoutVideo == 0)
        #expect(try await here.vault.backupFound(at: here.place, of: [here.gallery.source], key: here.key)?.withoutVideo == 2)
    }

    /* Fails if a photo is left out, if the oldest go first, or if the next run reads or sends what is there already. */
    @Test func aLibraryGoesUpNewestFirstAndOnce() async throws {
        let here = try await Here()
        defer { here.done() }
        for day in 1 ... 60 { here.gallery.take("\(day)", "photo \(day)", day) }
        let ran = try await here.run()
        #expect(ran.ends == .through)
        #expect(ran.standing(.inHushOS) == Set((1 ... 60).map(String.init)))
        #expect(try await here.there() == (1 ... 60).reversed().map(String.init))
        #expect(here.system.overMobile == [false] && here.system.sessions == [here.vault.api.session.tag])
        let (reads, sent) = (here.gallery.reads, here.system.sent)
        try await here.launch()
        #expect(try await here.run().standing(.inHushOS).count == 60)
        #expect(here.gallery.reads == reads && here.system.sent == sent)
        #expect(here.routes.held.isEmpty && here.routes.alone == 0)
        #expect(try here.mirror().photosWaiting().isEmpty)
    }

    /*
     * A photo is on its way when somebody is let into the folder. Fails if it shows to them before the person said yes, or if
     * its bytes go a second time after that.
     */
    @Test func nobodySeesWhatIsOnItsWayBeforeAYes() async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.take("1", "a photo", 1)
        here.system.whileSending = { here.share() }
        guard case .asks = try await here.run().ends else { Issue.record("nobody is asked"); return }
        #expect(await here.system.carried() == [:], "what is sent takes up room on the phone")
        #expect(try await here.there().isEmpty)
        here.system.whileSending = {}
        try await here.launch()
        guard case .asks(let question?) = try await here.run().ends else { Issue.record("nor on another day"); return }
        #expect(try await here.vault.answerBackup(question) == .saved)
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        #expect(try await here.there() == ["1"])
        #expect(here.system.sent == 1)
    }

    /*
     * All of a photo is sent, and iOS closes the app before it becomes a file. Somebody is let into the folder while it is closed.
     * Fails if the next start makes the file without asking: they would see a photo that the person never agreed to show them.
     * And if the yes costs its bytes again.
     */
    @Test func aShareWhileTheAppIsClosedIsAskedAboutFirst() async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.take("1", "a photo", 1)
        await #expect(throws: CancellationError.self) {
            try await here.run(rest: {
                try await here.system.goesOn()
                throw CancellationError()
            })
        }
        #expect(here.system.sent == 1 && here.routes.held.count == 1)
        here.share()
        try await here.launch()
        guard case .asks(let question?) = try await here.run().ends else { Issue.record("nobody is asked"); return }
        #expect(try await here.there().isEmpty)
        #expect(try await here.vault.answerBackup(question) == .saved)
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        #expect(try await here.there() == ["1"])
        #expect(here.system.sent == 1)
    }

    /* iOS closes the app while it sends. Fails if the next run doesn't take what was sent meanwhile, or sends any of it twice. */
    @Test func whatIOSSendsWhileTheAppIsClosedIsFinishedByTheNextRun() async throws {
        let here = try await Here()
        defer { here.done() }
        for day in 1 ... 3 { here.gallery.take("\(day)", "photo \(day)", day) }
        await #expect(throws: CancellationError.self) { try await here.run(rest: { throw CancellationError() }) }
        #expect(here.routes.held.count == 3 && here.system.sent == 0)
        try await here.system.goesOn(2)
        try await here.launch()
        #expect(try await here.run().standing(.inHushOS) == ["1", "2", "3"])
        #expect(here.system.sent == 3 && here.server.begins.count == 3)
        #expect(try await here.there().count == 3)
    }

    /*
     * The person signs out while photos are given to the system, and in again. Fails if the run takes that for a photo's trouble
     * and goes on, or if the next one loses a photo or has it twice.
     */
    @Test func aRunEndsWithItsSession() async throws {
        let here = try await Here()
        defer { here.done() }
        for day in 1 ... 3 { here.gallery.take("\(day)", "photo \(day)", day) }
        nonisolated(unsafe) var given = 0
        here.system.whileGiven = {
            given += 1
            if given == 2 { here.vault.close() }
        }
        await #expect(throws: SessionOver.self) { try await here.run() }
        #expect(given == 2, "goes on after the end")
        here.system.whileGiven = {}
        try await here.launch()
        #expect(try await here.run().standing(.inHushOS) == ["1", "2", "3"])
        #expect(try await here.there().count == 3)
        #expect(try here.mirror().photosWaiting().isEmpty)
    }

    /* iOS closes the app before it has a photo's parts. Fails if that photo is left out for good, or holds room nobody uses. */
    @Test func whatIOSNeverGotGoesFromItsBeginning() async throws {
        let here = try await Here()
        defer { here.done() }
        for day in 1 ... 3 { here.gallery.take("\(day)", "photo \(day)", day) }
        let ran = Task { try await here.run() }
        here.system.whileGiven = { ran.cancel() }
        await #expect(throws: CancellationError.self) { try await ran.value }
        #expect(here.routes.held.count == 3)
        here.system.whileGiven = {}
        try await here.launch()
        #expect(try await here.run().standing(.inHushOS) == ["1", "2", "3"])
        #expect(here.routes.held.isEmpty && here.system.sent == 3)
        #expect(try await here.there().count == 3)
    }

    /* The folder's keys change as a photo is finished, which this phone hasn't heard of. Fails if its bytes go a second time, in this run or in another. */
    @Test func keysThatChangeOnTheWayCostNoByte() async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.take("1", "a photo", 1)
        nonisolated(unsafe) var changed = false
        here.routes.instead = { step, _ in
            if step == "complete-batch", !changed {
                changed = true
                #expect(throws: Never.self) { try here.server.rekeyHeld(here.server.a) }
                here.changed(here.server.a)
            }
            return nil
        }
        let ran = try await here.run()
        #expect(ran.ends == .through)
        #expect(ran.standing(.inHushOS) == ["1"])
        #expect(here.routes.count("attach-batch") > 0 && here.system.sent == 1)
        #expect(try await here.there().count == 1)
        try await here.launch()
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        #expect(here.system.sent == 1, "the list holds the file it became")
    }

    /*
     * The photo became a file under new keys, and the app was closed before it heard. Fails if the phone's list holds the file it
     * was to be before: it would wait there for ever.
     */
    @Test func theListHoldsTheFileItBecame() async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.take("1", "a photo", 1)
        here.system.whileSending = {
            try here.server.rekeyHeld(here.server.a)
            here.changed(here.server.a)
        }
        here.routes.loses = { $0 == "attach-batch" }
        _ = try await here.run()
        #expect(here.routes.count("attach-batch") > 0)
        #expect(try here.mirror().photosWaiting().count == 1)
        here.system.whileSending = {}
        here.routes.loses = { _ in false }
        try await here.launch()
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        #expect(try here.mirror().photosWaiting().isEmpty)
        #expect(try await here.there().count == 1)
        #expect(here.system.sent == 1)
    }

    /* The server fails for one photo as it is finished. Fails if that one goes up a second time beside itself, or is left behind. */
    @Test func aPhotoThatWaitsIsNotSentAgain() async throws {
        let here = try await Here()
        defer { here.done() }
        for day in 1 ... 2 { here.gallery.take("\(day)", "photo \(day)", day) }
        nonisolated(unsafe) var fails: String?
        here.routes.refuses = { id in
            guard here.routes.held[id] != nil else { return nil }
            fails = fails ?? id
            return id == fails ? "unavailable" : nil
        }
        let ran = try await here.run()
        #expect(ran.standing(.inHushOS) == ["1"] && ran.standing(.waits) == ["2"])
        #expect(here.system.sent == 2 && here.server.begins.count == 2)
        here.routes.refuses = { _ in nil }
        #expect(try await here.run().standing(.inHushOS) == ["1", "2"])
        #expect(here.system.sent == 2 && here.server.begins.count == 2)
    }

    /* Fails if the phone goes on over mobile data, if it calls that the end, or if what iOS has is taken from it. */
    @Test func aRunEndsWithTheWifi() async throws {
        let here = try await Here()
        defer { here.done() }
        for day in 1 ... 3 { here.gallery.take("\(day)", "photo \(day)", day) }
        here.system.whileSending = { here.phone.state.costly = true }
        let ran = try await here.run(rest: { try await here.system.goesOn(1) })
        #expect(ran.ends == .held(.costly))
        #expect(ran.standing(.waits) == ["1", "2", "3"])
        #expect(here.routes.held.count == 3 && here.system.sent == 1)
        let reads = here.gallery.reads
        #expect(try await here.run().ends == .held(.costly))
        #expect(here.gallery.reads == reads, "nothing is read for nothing")
        here.phone.mobileData = true
        #expect(try await here.run().standing(.inHushOS).count == 3)
        #expect(here.system.sent == 3 && here.server.begins.count == 3)
    }

    /*
     * Files an older app sent say nothing of their contents. A look reads only so much of them, and there may be more. Fails if
     * the run ends after the first few, or if it sends the photos instead.
     */
    @Test func olderPhotosAreComparedAfterTheNewOnes() async throws {
        let here = try await Here()
        defer { here.done() }
        for (day, letter) in ["c", "b", "a"].enumerated() {
            let bytes = Data(repeating: letter.utf8.first!, count: 33 << 20)
            here.gallery.take(letter, bytes, day)
            let url = AppGroup.temporary.appendingPathComponent(UUID().uuidString)
            try bytes.write(to: url)
            defer { try? FileManager.default.removeItem(at: url) }
            let up = try await here.vault.upload(fileURL: url, name: "\(letter).HEIC", mime: "image/heic", in: here.server.a, replacing: nil)
            // As an app from before records said it left it.
            try here.server.says(up.id, [:])
            here.changed(up.id)
        }
        let begun = here.server.begins.count
        here.gallery.take("new", "a new one", 4)
        let steps = Steps()
        let made = try await here.made().run({ here.gallery.listed() }, told: { steps.add($0) })
        let ran = try #require(made)
        #expect(ran.standing(.inHushOS) == ["a", "b", "c", "new"])
        #expect(here.server.begins.count == begun + 1)
        #expect(steps.whileComparing.last == .inHushOS, "the new one is there while an older one is still compared")
        #expect(here.gallery.reads == 5, "a photo is read again for its upload alone")
    }
    private final class Steps: @unchecked Sendable {
        private(set) var whileComparing: [BackupStands?] = []
        private(set) var stands: [PhotoRef: BackupStands] = [:]
        private(set) var told: [Int] = []
        func add(_ changed: [PhotoRef: BackupStands?]) {
            for (photo, now) in changed { stands[photo] = now }
            told.append(changed.count)
            if stands.values.contains(.compares) { whileComparing.append(stands[PhotoRef(id: "new")]) }
        }
    }

    /* Fails if a photo taken while the older ones go up has to wait for them all. */
    @Test func aPhotoTakenMeanwhileGoesNext() async throws {
        let here = try await Here()
        defer { here.done() }
        for day in 1 ... 120 { here.gallery.take("\(day)", "photo \(day)", day) }
        nonisolated(unsafe) var came = false
        _ = try await here.run(newer: {
            if came { return false }
            came = true
            here.gallery.take("new", "just taken", 200)
            return true
        })
        let there = try await here.there()
        #expect(there.firstIndex(of: "new") == 50 && there.count == 121)
    }

    /* Fails if a whole library is sealed onto a phone that has no room for it, or if it stops where that is full. */
    @Test func onlySoManyAreSealedAhead() async throws {
        let here = try await Here()
        defer { here.done() }
        for day in 1 ... 230 { here.gallery.take("\(day)", "photo \(day)", day) }
        #expect(try await here.run().standing(.inHushOS).count == 230)
        #expect(here.system.most == 200)
    }

    /* Fails if one bad photo stops the others, or if one the server won't take is said to be backed up. */
    @Test func onePhotoHoldsUpNoOther() async throws {
        let here = try await Here()
        defer { here.done() }
        for day in 1 ... 4 { here.gallery.take("\(day)", "photo \(day)", day) }
        here.gallery.broken = ["4"]
        nonisolated(unsafe) var refused: String?
        here.routes.refuses = { id in refused = refused ?? id; return id == refused ? "too-large" : nil }
        let ran = try await here.run()
        #expect(ran.ends == .through)
        #expect(ran.standing(.waits) == ["4"] && ran.standing(.tooLarge) == ["3"])
        #expect(try await here.there() == ["2", "1"])
    }

    /* Fails if a photo iOS gives up on is called backed up, or if the phone seals the library over and over for it. */
    @Test func whatIOSGivesUpOnEndsTheRun() async throws {
        let here = try await Here()
        defer { here.done() }
        for day in 1 ... 120 { here.gallery.take("\(day)", "photo \(day)", day) }
        here.system.loses = true
        let ran = try await here.run(rest: { try await here.system.goesOn(1) })
        #expect(ran.ends == .stopped(.later) && ran.standing(.inHushOS).isEmpty)
        #expect(here.system.sent == 3)
        here.system.loses = false
        #expect(try await here.run().standing(.inHushOS).count == 120)
    }

    /*
     * iOS gives up on every fourth, over a long night. Fails if that adds up until the run ends with photos left behind, or if a
     * photo is tried a third time and the run finds no end.
     */
    @Test func aFewItGivesUpOnEndNoRun() async throws {
        let here = try await Here()
        defer { here.done() }
        for day in 1 ... 10 { here.gallery.take("\(day)", "photo \(day)", day) }
        here.system.losesOnly = Set(stride(from: 4, to: 1000, by: 4))
        let ran = try await here.run(rest: { try await here.system.goesOn(1) })
        #expect(ran.ends == .through && ran.standing(.inHushOS).count == 9 && ran.standing(.waits).count == 1)
        #expect(here.system.sent == 12, "two went twice")
        #expect(try await here.there().count == 9)
    }

    /* Fails if the rest of the library is begun, one batch after another, where there is no room for any of it. */
    @Test func aFullDriveEndsTheRun() async throws {
        let here = try await Here()
        defer { here.done() }
        for day in 1 ... 120 { here.gallery.take("\(day)", "photo \(day)", day) }
        here.routes.refuses = { _ in "over-quota" }
        #expect(try await here.run().ends == .stopped(.full))
        #expect(here.routes.count("begin-batch") == 1)
    }

    /* Fails if the whole library is read while HushOS doesn't answer, at every run anew. */
    @Test func aServerThatIsDownCostsOneLook() async throws {
        let here = try await Here()
        defer { here.done() }
        for day in 1 ... 120 { here.gallery.take("\(day)", "photo \(day)", day) }
        here.account.feed.refusal = 503
        #expect(try await here.run().ends == .stopped(.later))
        #expect(here.gallery.reads <= 50)
        here.account.feed.refusal = nil
    }

    /* The person chose another folder while photos waited. Fails if they still turn up in the old one, or hold room there. */
    @Test func whatWaitsForAFolderNoLongerChosenIsLetGoOf() async throws {
        let here = try await Here()
        defer { here.done() }
        for day in 1 ... 2 { here.gallery.take("\(day)", "photo \(day)", day) }
        await #expect(throws: CancellationError.self) { try await here.run(rest: { throw CancellationError() }) }
        try await here.system.goesOn(1)
        #expect(here.routes.held.count == 2)
        let other = BackupPlace(space: here.server.workspace, folder: here.server.b)
        #expect(try await here.vault.chooseBackup(name: "Phone") { $0 = [other] } == .saved)
        // One was written down as the choice was made, and the app closed right after.
        let mirror = try here.mirror(), gate = here.vault.copyGate(familyWorkspace: nil)
        var late = try #require(try here.rows().first)
        late.left = nil
        try mirror.photoWaited(late.upload.id, gate: gate)
        try mirror.putPhotoWaiting(late.upload.id, String(decoding: JSONEncoder().encode(late), as: UTF8.self), gate: gate)
        // No answer yet as they are let go of: they are asked about again.
        here.routes.instead = { step, _ in step == "abort" ? (503, ["message": "Down."]) : nil }
        _ = try await here.run(at: other)
        #expect(try here.mirror().photosWaiting().count == 2)
        here.routes.instead = { _, _ in nil }
        #expect(try await here.run(at: other).standing(.inHushOS) == ["1", "2"])
        #expect(try await here.there().isEmpty && here.routes.held.isEmpty)
    }

    /*
     * The person turns backup off, or chooses another folder, while photos are read or sent. Fails if one still turns up in the
     * folder, is begun, or holds room there.
     */
    @Test(arguments: [false, true]) func aRunEndsWithTheChoiceOfItsFolder(another: Bool) async throws {
        let here = try await Here()
        defer { here.done() }
        let place = here.place, now = another ? [BackupPlace(space: place.space, folder: here.server.b)] : []
        for day in 1 ... 3 { here.gallery.take("\(day)", "photo \(day)", day) }
        let ran = try await here.run(rest: {
            try await here.system.goesOn()
            let saved = try await here.vault.chooseBackup(name: "Phone") { $0 = now }
            #expect(saved == .saved)
        })
        #expect(ran.ends == .notChosen)
        #expect(try await here.there().isEmpty && here.routes.held.isEmpty)
        #expect(await here.system.carried() == [:])
        #expect(try here.mirror().photosWaiting().isEmpty)
        #expect(try await here.vault.chooseBackup(name: "Phone") { $0 = [place] } == .saved)
        let begun = here.server.begins.count
        here.gallery.whileRead = {
            here.gallery.whileRead = {}
            let saved = try await here.vault.chooseBackup(name: "Phone") { $0 = now }
            #expect(saved == .saved)
        }
        #expect(try await here.run().ends == .notChosen)
        #expect(here.server.begins.count == begun, "begun for a folder nobody chose")
    }

    /* A sign-out while a long video is sealed. Fails if the system is still given it, and sends it for an account that isn't there. */
    @Test func whatIsSealedAsTheSessionEndsIsNotGivenAway() async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.take("1", "a photo", 1)
        here.system.whileAsked = { here.vault.close() }
        await #expect(throws: SessionOver.self) { try await here.run() }
        #expect(here.system.sessions.isEmpty)
    }

    /*
     * A photo changes as it is copied to be sent, or its last bytes don't come. Fails if half of it counts as backed up, or if
     * the whole one never goes.
     */
    @Test func onlyTheBytesThatWereComparedGoUp() async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.take("1", "a photo", 1)
        here.gallery.tears = { $0.isMultiple(of: 2) }
        let ran = try await here.run()
        #expect(ran.ends == .through && ran.standing(.waits) == ["1"])
        #expect(here.server.begins.isEmpty)
        here.gallery.tears = { _ in false }
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        #expect(try await here.there() == ["1"])
    }

    /* The photo turns out to be another once it was begun. Fails if what was begun for it holds room for days, or if the photo is given up. */
    @Test func aCopyThatChangedIsBegunAnew() async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.take("1", "a photo", 1)
        here.system.whileWaited = {
            here.system.whileWaited = {}
            throw SourceChanged()
        }
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        #expect(here.server.begins.count == 2 && here.routes.held.isEmpty)
        #expect(try await here.there() == ["1"])
    }

    /* Fails if one line of what waits that can't be read keeps every photo from HushOS for good. */
    @Test func aLineThatCantBeReadStopsNothing() async throws {
        let here = try await Here()
        defer { here.done() }
        // The list's own key comes with its first photo.
        here.gallery.take("1", "a photo", 1)
        _ = try await here.run()
        #expect(try here.mirror().exec("INSERT INTO photos_waiting VALUES ('44444444-0000-4000-8000-000000000001', '{')"))
        here.gallery.take("2", "another", 2)
        #expect(try await here.run().standing(.inHushOS) == ["1", "2"])
        #expect(try here.mirror().photosWaiting().isEmpty)
    }

    /*
     * A photo may be one of two files: reading the first broke off three times, so it waits for a night on power, and of the
     * second HushOS has no bytes. Fails if the second counts as progress at every look, for the run then never ends.
     */
    @Test func aFileWithoutBytesIsAskedForOnce() async throws {
        let here = try await Here()
        defer { here.done() }
        defer { PhotoFinderTests.Store.instead = nil }
        var versions: [String] = []
        for name in ["a", "b"] {
            let url = AppGroup.temporary.appendingPathComponent(UUID().uuidString)
            try Data("photo \(name)".utf8).write(to: url)
            defer { try? FileManager.default.removeItem(at: url) }
            let up = try await here.vault.upload(fileURL: url, name: "\(name).HEIC", mime: "image/heic", in: here.server.a, replacing: nil)
            try here.server.says(up.id, [:])
            here.changed(up.id)
            versions.append(try #require(here.server.nodes[up.id]?.currentVersion?.id))
        }
        // The list begins with its first run.
        _ = try await here.run()
        try here.mirror().setPhotoBroken(versions[0], 3, gate: here.vault.copyGate(familyWorkspace: nil))
        PhotoFinderTests.Store.instead = (404, 0)
        here.gallery.take("1", "photo 1", 1)
        // It is read once more at night, while the phone charges: by day the charger changes nothing.
        for hour in [12, 23] {
            let turn = BackupTurn()
            here.phone.hour = hour
            _ = try await here.made().run({ here.gallery.listed() }, turn: turn)
            #expect(turn.waitsForPower == (hour == 23))
        }
        nonisolated(unsafe) var looks = 0
        // Of its own, since a test that is cancelled counts as passed.
        let ran = Task {
            try await here.run(newer: {
                looks += 1
                if looks > 20 { withUnsafeCurrentTask { $0?.cancel() } }
                return false
            })
        }
        #expect(try await ran.value.standing(.compares) == ["1"])
    }

    /* The phone refuses to write down the second of three that were begun. Fails if the third holds room that nobody knows of. */
    @Test func aBatchThatCantBeWrittenDownHoldsNoRoom() async throws {
        let here = try await Here()
        defer { here.done() }
        for day in 1 ... 3 { here.gallery.take("\(day)", "photo \(day)", day) }
        #expect(try here.mirror().exec("CREATE TRIGGER refuses BEFORE INSERT ON photos_waiting WHEN (SELECT count(*) FROM photos_waiting) > 0 BEGIN SELECT RAISE(FAIL, 'full'); END"))
        await #expect(throws: (any Error).self) { try await here.run() }
        #expect(here.server.begins.count == 3 && here.routes.held.isEmpty)
        #expect(try here.mirror().exec("DROP TRIGGER refuses"))
        #expect(try await here.run().standing(.inHushOS).count == 3)
    }

    /* The Wi-Fi goes, and nobody answers any more. Fails if each of fifty photos is asked about and waits out its time, or if one holds room for good. */
    @Test func oneQuestionWithoutAnAnswerIsEnough() async throws {
        let here = try await Here()
        defer { here.done() }
        for day in 1 ... 5 { here.gallery.take("\(day)", "photo \(day)", day) }
        here.system.whileGiven = { here.phone.state.costly = true }
        nonisolated(unsafe) var asked = 0
        here.routes.instead = { step, _ in
            guard step == "abort" else { return nil }
            asked += 1
            return (503, ["message": "Down."])
        }
        #expect(try await here.run().ends == .held(.costly))
        #expect(asked == 1)
        here.routes.instead = { _, _ in nil }
        (here.system.whileGiven, here.phone.state.costly) = ({}, false)
        #expect(try await here.run().standing(.inHushOS).count == 5)
        #expect(here.routes.held.isEmpty)
    }

    /* The system lost one, and nobody answers as it is let go of. Fails if the run waits for it without end, or gives its photo up. */
    @Test func oneThatNobodyLetsGoOfIsNotWaitedFor() async throws {
        let here = try await Here()
        defer { here.done() }
        for day in 1 ... 3 { here.gallery.take("\(day)", "photo \(day)", day) }
        here.system.losesOnly = [1]
        here.routes.instead = { step, _ in step == "abort" ? (503, ["message": "Down."]) : nil }
        let ran = try await here.run()
        #expect(ran.ends == .through && ran.standing(.inHushOS) == ["1", "2", "3"])
        #expect(try await here.there().count == 3)
        here.routes.instead = { _, _ in nil }
        _ = try await here.run()
        #expect(here.routes.held.isEmpty)
    }

    /* The phone backs up to two folders, and what is on its way to the other one is stuck. Fails if this folder's run waits for it. */
    @Test func aRunWaitsOnlyForItsOwnFolder() async throws {
        let here = try await Here()
        let (place, other) = (here.place, BackupPlace(space: here.server.workspace, folder: here.server.b))
        #expect(try await here.vault.chooseBackup(name: "Phone") { $0 = [place, other] } == .saved)
        here.gallery.take("1", "a photo", 1)
        await #expect(throws: CancellationError.self) { try await here.run(at: other, rest: { throw CancellationError() }) }
        here.system.stuck = Set(await here.system.carried()!.keys)
        #expect(here.system.stuck.count == 1)
        let ran = try await here.run()
        #expect(ran.ends == .through && ran.standing(.inHushOS) == ["1"])
        here.system.stuck = []
        #expect(try await here.run(at: other).standing(.inHushOS) == ["1"])
        here.done()
    }

    /* Copies left behind when the app is stopped are cleared by their name at its next start. Fails if a run's have another. */
    @Test func copiesHaveANameThatIsCleared() async throws {
        let here = try await Here()
        defer { here.done() }
        // Other tests have their own beside them: these bytes are nobody else's.
        let its = Data("photo \(UUID().uuidString)".utf8)
        here.gallery.take("1", its, 1)
        nonisolated(unsafe) var seen: Set<String> = []
        here.gallery.given = { _, _ in
            let files = FileManager.default, root = AppGroup.temporary
            for name in (try? files.contentsOfDirectory(atPath: root.path)) ?? [] {
                let inside = (try? files.contentsOfDirectory(at: root.appendingPathComponent(name), includingPropertiesForKeys: nil)) ?? []
                if inside.contains(where: { (try? Data(contentsOf: $0)) == its }) { seen.insert(name) }
            }
        }
        _ = try await here.run()
        #expect(!seen.isEmpty && seen.allSatisfy { name in TemporaryCopies.alwaysPrefixes.contains { name.hasPrefix($0) } })
    }

    /*
     * A picked folder's photo is edited and keeps its size and date. Fails if that is never found out, if the phone reads every
     * photo of the folder at each run or on its battery, if it begins anew each time the charger is pulled, or if an edit that
     * was found and couldn't be sent waits for another month.
     */
    @Test func onceAMonthEveryPhotoIsReadAgain() async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.exact = false
        func files() -> Int { here.server.nodes.values.count { $0.parentId == here.server.a && $0.currentVersion != nil } }
        nonisolated(unsafe) var waits = false
        func reads() async throws -> Int {
            let before = here.gallery.reads, turn = BackupTurn()
            _ = try await here.made().run({ here.gallery.listed() }, turn: turn)
            waits = turn.waitsForPower
            return here.gallery.reads - before
        }
        for day in 1 ... 60 { here.gallery.take(day < 10 ? "0\(day)" : "\(day)", "photo \(day)", day) }
        #expect(try await here.run().standing(.inHushOS).count == 60)
        let sent = files()
        here.gallery.take("55", "EDITED55", 55)
        here.phone.charging = true
        #expect(try await reads() == 0)
        here.later(days: 31)
        here.phone.charging = false
        #expect(try await reads() == 0 && waits, "the charger starts it")
        here.phone.charging = true
        here.gallery.whileRead = { here.phone.charging = false }
        #expect(try await reads() == 50 && waits, "the charger is pulled")
        here.gallery.whileRead = {}
        here.phone.charging = true
        here.system.loses = true
        #expect(try await reads() < 20, "goes on where it was")
        #expect(files() == sent)
        here.system.loses = false
        _ = try await here.run()
        #expect(files() == sent + 1, "the edit is a file of its own")
        #expect(try await reads() == 0)
        here.phone.charging = false
        #expect(try await reads() == 0 && !waits, "nothing waits for the charger")
        here.phone.charging = true
        here.gallery.take("55", "ANOTHER1", 55)
        here.gallery.broken = ["55"]
        here.later(days: 31)
        _ = try await here.run()
        here.gallery.broken = []
        here.phone.charging = false
        _ = try await here.run()
        #expect(files() == sent + 2, "one that couldn't be read then")
    }

    /* The person picked two folders, both for one in HushOS. Fails if one's month counts for the other, whose edits are never found then. */
    @Test func eachPickedFolderHasItsMonth() async throws {
        let here = try await Here()
        defer { here.done() }
        (here.gallery.exact, here.phone.charging) = (false, true)
        for day in 1 ... 3 { here.gallery.take("\(day)", "photo \(day)", day) }
        func reads(_ from: String) async throws -> Int {
            here.gallery.source = from
            let before = here.gallery.reads
            _ = try await here.run()
            return here.gallery.reads - before
        }
        for name in ["one", "two"] { _ = try await reads(name) }
        here.later(days: 31)
        for (name, count) in [("one", 3), ("two", 3), ("one", 0), ("two", 0)] { #expect(try await reads(name) == count) }
    }

    /*
     * The person turns backup off on another screen while this run finishes what waits, and no answer comes. Fails if the request
     * goes out once more for the old folder, or if this run, whose vault knew the old choice, turns backup on again.
     */
    @Test func nothingBecomesAFileOnceBackupIsOff() async throws {
        let here = try await Here()
        defer { here.done() }
        for day in 1 ... 2 { here.gallery.take("\(day)", "photo \(day)", day) }
        await #expect(throws: CancellationError.self) { try await here.run(rest: { throw CancellationError() }) }
        try await here.system.goesOn()
        let old = try #require(here.vault)
        #expect(try await old.backupPlaces() == [here.place])
        try await here.launch()
        let other = try #require(here.vault)
        here.routes.instead = { step, _ in step == "complete-batch" ? (503, ["message": "Down."]) : nil }
        await old.pauses {
            let saved = try await other.chooseBackup(name: "Phone") { $0 = [] }
            #expect(saved == .saved)
        }
        #expect(try await here.made(by: old).run({ here.gallery.listed() })?.ends == .notChosen)
        #expect(here.routes.count("complete-batch") == 1)
        #expect(try await here.there().isEmpty && here.routes.held.isEmpty)
        #expect(try here.mirror().photosWaiting().isEmpty)
        #expect(try here.served.reading().devices().isEmpty, "turned on again by nobody")
        #expect(try await old.backupPlaces().isEmpty)
    }

    /*
     * The person chose another folder and nobody answered as the photos were let go of. Then the first folder again. Fails if they
     * turn up there all the same: they may be deleted from the phone by now.
     */
    @Test func whatWasLetGoOfIsNeverFinished() async throws {
        let here = try await Here()
        defer { here.done() }
        let place = here.place, other = BackupPlace(space: place.space, folder: here.server.b)
        for day in 1 ... 2 { here.gallery.take("\(day)", "photo \(day)", day) }
        await #expect(throws: CancellationError.self) { try await here.run(rest: { throw CancellationError() }) }
        try await here.system.goesOn()
        here.gallery.photos = [:]
        #expect(try await here.vault.chooseBackup(name: "Phone") { $0 = [other] } == .saved)
        here.routes.instead = { step, _ in step == "abort" ? (503, ["message": "Down."]) : nil }
        _ = try await here.run(at: other)
        try await here.launch()
        #expect(try await here.vault.chooseBackup(name: "Phone") { $0 = [place] } == .saved)
        #expect(try await here.run().ends == .through)
        #expect(try await here.there().isEmpty && here.routes.held.count == 2)
        here.routes.instead = { _, _ in nil }
        _ = try await here.run()
        #expect(here.routes.held.isEmpty)
        #expect(try here.mirror().photosWaiting().isEmpty)
    }

    /* The copy is changed after it was compared and before it is begun. Fails if those bytes go up, and the photo counts as backed up. */
    @Test func aCopyThatChangedBeforeItIsBegunIsNotSent() async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.take("1", "a photo", 1)
        let ran = try await here.made(thumbnail: { url, _, _ in
            try? Data("b photo".utf8).write(to: url)
            return nil
        }).run({ here.gallery.listed() })
        #expect(try #require(ran).standing(.waits) == ["1"])
        #expect(here.server.begins.isEmpty)
        #expect(try await here.run().standing(.inHushOS) == ["1"])
    }

    /* What is on its way to the other folder is stuck and leaves no room for this one's. Fails if the run waits for it: no other could begin meanwhile. */
    @Test func aRunDoesNotWaitForAnothersRoom() async throws {
        let here = try await Here()
        let (place, other) = (here.place, BackupPlace(space: here.server.workspace, folder: here.server.b))
        #expect(try await here.vault.chooseBackup(name: "Phone") { $0 = [place, other] } == .saved)
        here.gallery.take("1", "a photo", 1)
        await #expect(throws: CancellationError.self) { try await here.run(at: other, rest: { throw CancellationError() }) }
        here.system.stuck = Set(await here.system.carried()!.keys)
        try await here.sizes(500 << 20)
        #expect(try await here.run().ends == .stopped(.later))
        here.system.stuck = []
        #expect(try await here.run(at: other).standing(.inHushOS) == ["1"])
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        here.done()
    }

    /*
     * Fails if a screen that follows what it is told ends up with another picture than the run, a photo deleted meanwhile among
     * it, or if it is told of the whole library again and again.
     */
    @Test func aScreenIsToldWhatChanged() async throws {
        let here = try await Here()
        defer { here.done() }
        for day in 1 ... 60 { here.gallery.take("\(day)", "photo \(day)", day) }
        let steps = Steps()
        let made = try await here.made().run({ here.gallery.listed() }, newer: { here.gallery.photos.removeValue(forKey: "1") != nil }, told: { steps.add($0) })
        let ran = try #require(made)
        #expect(steps.stands == ran.photos && ran.photos.count == 59)
        #expect(steps.told.reduce(0, +) <= 120)
    }

    /*
     * "Only new ones" is said while a run asks about them, or videos are turned off while it sends some. Fails if one of those
     * goes up all the same, if it is counted still, or if what is there of a large one stays.
     */
    @Test func whatIsLeftOutMeanwhileStaysOut() async throws {
        let here = try await Here(), place = PhotoTarget(space: here.place.space, folder: here.place.folder, open: false)
        defer { here.done() }
        func list() async throws -> PhotoList { try await PhotoList.open(for: here.vault, key: here.key) }
        for id in ["1", "2"] { here.gallery.take(id, "photo \(id)", 1) }
        try await list().keepOlder(["1", "2"].map { PhotoRef(id: $0) }, off: false, at: place)
        here.gallery.whileRead = { try await list().answerOlder(all: false, at: place) }
        #expect(try await here.run().photos.isEmpty)
        here.gallery.whileRead = {}
        #expect(here.system.sent == 0)
        here.gallery.photos = [:]
        func film(_ id: String, _ bytes: Data, _ day: Int) { here.gallery.names[id] = "\(id).MOV"; here.gallery.take(id, bytes, day) }
        film("a", Data("a video, edited later".utf8), 9)
        _ = try await here.run()
        film("a", Data("a video, edited".utf8), 9)
        here.gallery.marks["a"] = "2"
        film("large", Self.film(41), 0)
        here.gallery.take("3", "photo 3", 1)
        let on = Mutex(false)
        func ran() async throws -> BackupRan {
            let run = try await here.made().run({ [gallery = here.gallery] in gallery.listed() }, videosToo: { on.withLock { $0 } })
            return try #require(run)
        }
        #expect(try await ran().photos == [PhotoRef(id: "3"): .inHushOS])
        on.withLock { $0 = true }
        here.gallery.photos["a"] = nil
        here.system.whileSending = { on.withLock { $0 = false } }
        #expect(try await ran().photos == [PhotoRef(id: "3"): .inHushOS])
        #expect(!here.system.puts.isEmpty)
        #expect(try await list().waiting().isEmpty)
        #expect(try await here.files().count == 2)
    }

    /*
     * Another device moved the folder to another drive, and the record says so. Fails if what the person left out is forgotten
     * with the old place, or if a folder she chose here herself takes over what she said of another.
     */
    @Test func whatWasLeftOutGoesWithTheFolder() async throws {
        let here = try await Here(), list = try await PhotoList.open(for: here.vault, key: here.key), one = PhotoRef(id: "1")
        defer { here.done() }
        func at(_ folder: String) -> PhotoTarget { PhotoTarget(space: here.place.space, folder: folder, open: false) }
        try list.keepOlder([one], off: true, at: at("one"))
        func follows(_ folder: String) throws { #expect(try list.follows(at(folder), was: list.goesTo())) }
        try follows("one")
        try follows("two")
        #expect(try list.older(at: at("one")).isEmpty && list.older(at: at("two")) == [one: true])
        try list.keepOlder([], off: false, at: at("three"))
        try follows("three")
        #expect(try list.older(at: at("three")).isEmpty)
        // And a pass follows it by itself.
        let place = PhotoTarget(space: here.place.space, folder: here.place.folder, open: false)
        try list.choose(BackupChoice())
        try list.keepOlder([one], off: true, at: at("four"))
        try follows("four")
        here.gallery.take("1", "a photo", 1)
        _ = try await here.desk.pass()
        #expect(try list.older(at: place) == [one: true] && here.system.sent == 0)
    }

    /*
     * The person chooses another folder from today, and no answer comes to that. Fails if what she said goes to the folder photos
     * still go to, or if it is forgotten by the time the record names the new one: the server had taken it, or takes it late.
     */
    @Test(arguments: ["taken", "late"]) func aChoiceWithoutAnAnswerKeepsWhatItWasAbout(_ it: String) async throws {
        let here = try await Here(), other = BackupPlace(space: here.place.space, folder: here.server.b), list = try await PhotoList.open(for: here.vault, key: here.key)
        defer { here.done() }
        func at(_ place: BackupPlace) -> PhotoTarget { PhotoTarget(space: place.space, folder: place.folder, open: false) }
        try list.choose(BackupChoice())
        #expect(try list.follows(at(here.place), was: nil))
        here.gallery.take("1", "a photo", 1)
        let served = here.server.intercept
        here.server.intercept = { method, path, body in
            let write = method == "PUT" && path.suffix(2) == ["documents", "backup"]
            if !write || it == "taken" { let answer = try served?(method, path, body); if !write { return answer } }
            return (503, ["message": "Down."])
        }
        #expect((try? await here.desk.choose(BackupChoice(), at: other, answering: nil, fromToday: true)) != .saved)
        here.server.intercept = served
        if it == "late" {
            // Photos go on to the folder they go to, by its own list.
            _ = try await here.desk.pass()
            #expect(try await here.files().map(\.name) == ["1.HEIC"] && list.older(at: at(here.place)).isEmpty)
            #expect(try await here.vault.chooseBackup(name: "Phone") { $0 = [other] } == .saved)
        }
        let sent = here.system.sent
        _ = try await here.desk.pass()
        #expect(try await here.files(in: here.server.b).isEmpty && here.system.sent == sent)
        #expect(try list.older(at: at(other)) == [PhotoRef(id: "1"): true])
        here.gallery.take("2", "photo 2", 2)
        _ = try await here.desk.pass()
        #expect(try await here.files(in: here.server.b).map(\.name) == ["2.HEIC"])
    }

    /*
     * One choice got no answer, and another device moved the folder to a third place. Fails if anything that was left out in
     * either goes up there, if "ask me" takes the place of "leave it out", or if one the first choice was about stays once the
     * person has chosen again.
     */
    @Test func whatWasLeftOutInEitherStaysOut() async throws {
        let here = try await Here(), list = try await PhotoList.open(for: here.vault, key: here.key)
        defer { here.done() }
        func at(_ folder: String) -> PhotoTarget { PhotoTarget(space: here.place.space, folder: folder, open: false) }
        let (one, two, three) = (PhotoRef(id: "1"), PhotoRef(id: "2"), PhotoRef(id: "3"))
        try list.keepOlder([one, two], off: true, at: at("a"))
        try list.choose(BackupChoice(), at: at("a"))
        try list.keepOlder([two, three], off: false, at: at("b"))
        // The record says "a" yet: nothing is touched.
        #expect(try list.follows(at("a"), was: list.goesTo()))
        #expect(try list.older(at: at("a")) == [one: true, two: true] && list.older(at: at("b")) == [two: false, three: false])
        #expect(try list.follows(at("c"), was: list.goesTo()))
        #expect(try list.older(at: at("c")) == [one: true, two: true, three: false])
        #expect(try list.older(at: at("a")).isEmpty)
        // Another choice takes the place of one that never came to be.
        try list.keepOlder([one], off: false, at: at("b"))
        try list.keepOlder([two], off: false, at: at("d"))
        #expect(try list.older(at: at("b")).isEmpty)
        try list.choose(BackupChoice(), at: at("c"))
        #expect(try list.older(at: at("d")).isEmpty && list.older(at: at("c")).count == 3)
    }

    /*
     * The person chooses another folder, and before the answer comes another device moves the first one twice, or backup is turned
     * off. Fails if the choice comes to be without what it was about, or if one that she said yes to since is asked about again.
     */
    @Test(arguments: [true, false]) func aChoiceOnItsWayKeepsItsList(off: Bool) async throws {
        let here = try await Here(), list = try await PhotoList.open(for: here.vault, key: here.key)
        defer { here.done() }
        func at(_ folder: String) -> PhotoTarget { PhotoTarget(space: here.place.space, folder: folder, open: false) }
        let (one, two) = (PhotoRef(id: "1"), PhotoRef(id: "2"))
        try list.keepOlder([one], off: true, at: at("a"))
        try list.choose(BackupChoice(), at: at("a"))
        try list.keepOlder([one, two], off: false, at: at("b"))
        if off { try list.choose(nil) } else {
            #expect(try list.follows(at("c"), was: list.goesTo()))
            #expect(try list.older(at: at("c")) == [one: true, two: false])
            try list.notOlder([two], at: at("c"))
            #expect(try list.follows(at("e"), was: list.goesTo()))
            #expect(try list.older(at: at("e")) == [one: true])
        }
        try list.choose(BackupChoice(), at: at("b"))
        #expect(try list.older(at: at("b")) == [one: false, two: false] && list.goesTo() == "\(here.place.space) b")
    }

    /*
     * The folder is moved to one that was chosen here before. Fails if a photo that was switched off in either is only asked about
     * there, for "Back up all" would take it; or if one that list doesn't name, and may have had a yes, is left out without a word.
     */
    @Test func whatIsSwitchedOffStaysOffWhereItIsMovedTo() async throws {
        let here = try await Here(), list = try await PhotoList.open(for: here.vault, key: here.key)
        defer { here.done() }
        func at(_ folder: String) -> PhotoTarget { PhotoTarget(space: here.place.space, folder: folder, open: false) }
        let (one, two) = (PhotoRef(id: "1"), PhotoRef(id: "2"))
        try list.keepOlder([one], off: false, at: at("c"))
        try list.choose(BackupChoice(), at: at("c"))
        try list.keepOlder([one, two], off: true, at: at("a"))
        try list.choose(BackupChoice(), at: at("a"))
        #expect(try list.follows(at("c"), was: list.goesTo()))
        #expect(try list.older(at: at("c")) == [one: true, two: false])
        try list.answerOlder(all: true, at: at("c"))
        #expect(try list.older(at: at("c")) == [one: true])
        // And the other way round: asked about where it came from, off where it goes.
        try list.keepOlder([one], off: true, at: at("d"))
        try list.choose(BackupChoice(), at: at("d"))
        try list.keepOlder([one], off: false, at: at("e"))
        try list.choose(BackupChoice(), at: at("e"))
        #expect(try list.follows(at("d"), was: list.goesTo()))
        #expect(try list.older(at: at("d")) == [one: true])
    }

    /*
     * Two choices at once, as where the page is left and opened again while the first waits for its answer. Fails if the later one
     * comes to be without its list: what was left out would go up.
     */
    @Test func oneChoiceWaitsForTheOther() async throws {
        let here = try await Here(), other = BackupPlace(space: here.place.space, folder: here.server.b), list = try await PhotoList.open(for: here.vault, key: here.key)
        defer { here.done() }
        here.gallery.take("1", "a photo", 1)
        let second = Mutex<Task<BackupSaved, any Error>?>(nil), desk = here.desk, place = here.place
        here.onRecord = {
            let first = second.withLock {
                if $0 != nil { return false }
                $0 = Task { try await desk.choose(BackupChoice(), at: other, answering: nil, fromToday: true) }
                return true
            }
            // Long enough for it to write its list down, if it didn't wait.
            if first { Thread.sleep(forTimeInterval: 0.5) }
        }
        #expect(try await desk.choose(BackupChoice(), at: place, answering: nil, fromToday: true) == .saved)
        #expect(try await second.withLock { $0 }?.value == .saved)
        #expect(try list.older(at: PhotoTarget(space: other.space, folder: other.folder, open: false)) == [PhotoRef(id: "1"): true])
    }

    /*
     * Backup is turned off while another folder waits for its answer: before the record was written, and as it is. Fails if the
     * answer turns it on again, or if the record goes on naming this phone. Or the session ends then: nothing is on.
     */
    @Test(arguments: ["GET", "PUT"], [true, false]) func aLateAnswerTurnsNothingOn(at method: String, off: Bool) async throws {
        let here = try await Here(chosen: false), other = BackupPlace(space: here.place.space, folder: here.server.b), desk = here.desk, vault = here.vault!
        defer { here.done() }
        nonisolated(unsafe) let list = try await PhotoList.open(for: vault, key: here.key)
        here.gallery.take("1", "a photo", 1)
        if off { #expect(try await desk.choose(BackupChoice(), at: here.place, answering: nil, fromToday: false) == .saved) }
        let first = Mutex(true), turnedOff = Mutex<Task<Void, any Error>?>(nil), record = here.server.intercept
        here.server.intercept = { how, path, body in
            let answer = try record?(how, path, body)
            guard how == method, path.suffix(2) == ["documents", "backup"], first.withLock({ defer { $0 = false }; return $0 }) else { return answer }
            if !off { vault.close(); return answer }
            turnedOff.withLock { $0 = Task { try await desk.turnOff {} } }
            for _ in 0 ..< 500 where (try? list.chosen()) != nil { Thread.sleep(forTimeInterval: 0.01) }
            return answer
        }
        if off { #expect(try await desk.choose(BackupChoice(), at: other, answering: nil, fromToday: false) == .off) } else {
            await #expect(throws: (any Error).self) { try await desk.choose(BackupChoice(), at: other, answering: nil, fromToday: false) }
            try await here.launch()
        }
        try await turnedOff.withLock { $0 }?.value
        #expect(!first.withLock { $0 })
        #expect(try await here.desk.look() == nil)
        #expect(try await !here.desk.pass())
        #expect(here.server.begins.isEmpty)
        guard off else { return }
        #expect(try await here.vault.backupPlaces().isEmpty)
        #expect(try await here.desk.choose(BackupChoice(), at: other, answering: nil, fromToday: false) == .saved)
        #expect(try await here.desk.look()?.place == other)
    }

    /*
     * A pass has read where photos go, and the person chooses another folder before it follows. Fails if the pass moves what she
     * said of the new one back to the old, or sends anything by what it read. One that is always too late leaves it to the next.
     */
    @Test func aPassThatReadTheRecordTooEarlyReadsItAgain() async throws {
        let here = try await Here(), list = try await PhotoList.open(for: here.vault, key: here.key)
        defer { here.done() }
        func at(_ folder: String) -> PhotoTarget { PhotoTarget(space: here.place.space, folder: folder, open: false) }
        let one = PhotoRef(id: "1")
        try list.choose(BackupChoice(), at: at("a"))
        let was = try list.goesTo()
        try list.keepOlder([one], off: true, at: at("b"))
        try list.choose(BackupChoice(), at: at("b"))
        #expect(try !list.follows(at("a"), was: was))
        #expect(try list.older(at: at("b")) == [one: true] && list.goesTo() == "\(here.place.space) b")
        here.gallery.take("2", "photo 2", 2)
        nonisolated(unsafe) var reads = 0
        here.onRecord = {
            reads += 1
            try list.choose(BackupChoice(), at: at("\(reads)"))
        }
        #expect(try await !here.desk.pass())
        #expect(reads == 3 && here.server.begins.isEmpty)
        here.onRecord = {}
        _ = try await here.desk.pass()
        #expect(here.system.sent == 1)
    }

    /* Fails if what goes on hears that backup is off only once the server has: until then photos would go on. */
    @Test func whatGoesOnHearsOfItAtOnce() async throws {
        let here = try await Here(chosen: false)
        defer { here.done() }
        nonisolated(unsafe) let list = try await PhotoList.open(for: here.vault, key: here.key)
        #expect(try await here.desk.choose(BackupChoice(), at: here.place, answering: nil, fromToday: false) == .saved)
        let puts = here.served.puts, heard = Mutex<Bool?>(nil)
        try await here.desk.turnOff {
            #expect(throws: Never.self) { try heard.withLock { $0 = try list.chosen() == nil && here.served.puts == puts } }
        }
        #expect(heard.withLock { $0 } == true && here.served.puts > puts)
    }

    /* The app is locked while the phone's photos are gone through for Turn on. Fails if they are gone through to the end: names, sizes and dates, behind the lock. */
    @Test func whatItWouldTakeIsNotCountedBehindTheLock() async throws {
        let here = try await Here(), vault = here.vault!, marks = Mutex(0)
        defer { here.done() }
        for day in 1 ... 3 { here.gallery.take("\(day)", "photo \(day)", day) }
        _ = try await here.run()
        here.gallery.whileMarked = { if marks.withLock({ $0 += 1; return $0 }) == 1 { vault.close(locked: true) } }
        await #expect(throws: SessionOver.self) { try await here.desk.takes(videos: true, at: here.place) }
        #expect(marks.withLock { $0 } == 1)
        try await here.launch()
        let next = here.vault!
        here.gallery.whileListed = { next.close(locked: true) }
        await #expect(throws: SessionOver.self) { try await here.desk.takes(videos: true) }
        here.gallery.whileListed = {}
        try await here.launch()
    }

    /* Turned on from today, and an older photo is edited later. Fails if its original, listed beside it only from then on, goes up. */
    @Test func theOriginalOfOneLeftOutStaysOut() async throws {
        let here = try await Here(chosen: false)
        defer { here.done() }
        here.gallery.originals = ["1": PhotoRef(id: "1 original")]
        here.gallery.take("1", "as taken", 1)
        #expect(try await here.desk.choose(BackupChoice(), at: here.place, answering: nil, fromToday: true) == .saved)
        here.gallery.take("1", "as edited", 1)
        here.gallery.take("1 original", "as taken", 1)
        _ = try await here.desk.pass()
        #expect(here.system.sent == 0)
    }

    /* Photos hadn't named the files of one as backup was turned on. Fails if it goes up later as if it were new, or if one that is there already is counted as older. */
    @Test func whatCantBeListedYetIsOlderToo() async throws {
        let here = try await Here(chosen: false)
        defer { here.done() }
        here.gallery.take("1", "a photo", 1)
        #expect(try await here.desk.choose(BackupChoice(), at: here.place, answering: nil, fromToday: false) == .saved)
        _ = try await here.desk.pass()
        #expect(here.system.sent == 1)
        try await here.desk.turnOff {}
        here.gallery.unnamed = ["1", "2"]
        #expect(try await here.desk.choose(BackupChoice(), at: here.place, answering: nil, fromToday: true) == .saved)
        here.gallery.unnamed = []
        here.gallery.take("2", "photo 2", 2)
        here.gallery.take("3", "photo 3", 3)
        _ = try await here.desk.pass()
        #expect(here.system.sent == 2)
        #expect(try await here.desk.look()?.found?.seen.photos == 2)
    }

    /* A record nobody can read, met before Turn on. Fails if that passes for something that helps itself, or if a new record doesn't get past it. */
    @Test func aRecordNobodyCanReadIsBegunAnewAtTurnOn() async throws {
        let here = try await Here(chosen: false)
        defer { here.done() }
        #expect(try await here.desk.choose(BackupChoice(), at: here.place, answering: nil, fromToday: false) == .saved)
        try await here.desk.turnOff {}
        here.served.stored?.envelope = base64urlEncode(bytes: Data(repeating: 1, count: 64))
        let met = try await here.desk.choose(BackupChoice(), at: here.place, answering: nil, fromToday: false)
        #expect(met.wantsNewRecord, "\(met)")
        #expect(try await here.desk.look() == nil)
        #expect(try await here.desk.startAgain() == .saved)
        #expect(try await here.desk.choose(BackupChoice(), at: here.place, answering: nil, fromToday: false) == .saved)
        #expect(!BackupSaved.wait(.later).wantsNewRecord && !BackupSaved.wait(.noAnswer).wantsNewRecord)
    }

    /* Fails if the next setup begins with what the last one chose. */
    @Test func aSetupIsForgottenOnceBackupIsOff() {
        var draft = BackupDraft()
        (draft.goal, draft.fromToday, draft.choice.videos) = (BackupGoal(name: "Summer"), true, false)
        #expect(draft.after(was: false, on: false).goal != nil && draft.after(was: true, on: true).goal != nil, "it goes on")
        let next = draft.after(was: true, on: false)
        #expect(next.goal == nil && !next.fromToday && next.choice.videos)
    }

    /*
     * Turned on from today. Fails if a photo from before goes up because another device moved the folder before the first pass
     * could begin, or because it was edited while backup was off.
     */
    @Test func whatIsOlderThanTodayStays() async throws {
        let here = try await Here(chosen: false), other = BackupPlace(space: here.place.space, folder: here.server.b)
        defer { here.done() }
        here.gallery.take("1", "a photo", 1)
        #expect(try await here.desk.choose(BackupChoice(), at: here.place, answering: nil, fromToday: true) == .saved)
        #expect(try await here.vault.chooseBackup(name: "Phone") { $0 = [other] } == .saved)
        _ = try await here.desk.pass()
        #expect(here.system.sent == 0)
        here.gallery.take("2", "photo 2", 2)
        _ = try await here.desk.pass()
        #expect(here.system.sent == 1)
        try await here.desk.turnOff {}
        here.gallery.take("2", "photo 2, edited", 2)
        here.gallery.marks["2"] = "2"
        #expect(try await here.desk.choose(BackupChoice(), at: other, answering: nil, fromToday: true) == .saved)
        here.gallery.take("3", "photo 3", 3)
        _ = try await here.desk.pass()
        #expect(here.system.sent == 2)
        // Not from today: it is asked about, and its size counts.
        try await here.desk.turnOff {}
        here.gallery.take("3", "photo 3, edited", 3)
        here.gallery.marks["3"] = "2"
        #expect(try await here.desk.takes(videos: true, at: other).photos == 3)
        #expect(try await here.desk.choose(BackupChoice(), at: other, answering: nil, fromToday: false) == .saved)
        _ = try await here.desk.pass()
        #expect(here.system.sent == 2)
        #expect(try await here.desk.look()?.found?.seen.older == 3)
    }

    /*
     * Turned off without a connection while a photo is on its way, the app is closed, and backup is turned on from today. Fails if
     * that photo becomes a file all the same.
     */
    @Test func whatWasOnItsWayEndsWithTheChoice() async throws {
        let here = try await Here(chosen: false)
        defer { here.done() }
        #expect(try await here.desk.choose(BackupChoice(), at: here.place, answering: nil, fromToday: false) == .saved)
        here.gallery.take("1", "a photo", 1)
        await #expect(throws: CancellationError.self) { try await here.run(rest: { throw CancellationError() }) }
        try await here.system.goesOn()
        here.served.recordDown = 503
        try await here.desk.turnOff {}
        here.served.recordDown = nil
        try await here.launch()
        #expect(try await here.desk.choose(BackupChoice(), at: here.place, answering: nil, fromToday: true) == .saved)
        _ = try await here.desk.pass()
        #expect(try await here.there().isEmpty && here.routes.held.isEmpty)
    }

    /* Two videos go in one batch. Fails if the second goes although videos were turned off, or if it keeps its room at the server. */
    @Test func videosOffHoldsForTheNextOne() async throws {
        let here = try await Here()
        defer { here.done() }
        for id in ["a", "b"] { here.gallery.names[id] = "\(id).MOV"; here.gallery.take(id, "video \(id)", 1) }
        let on = Mutex(true)
        here.system.whileGiven = { on.withLock { $0 = false } }
        let ran = try await here.made().run({ [gallery = here.gallery] in gallery.listed() }, videosToo: { on.withLock { $0 } })
        #expect(ran?.ends == .through && ran?.photos.count == 1)
        #expect(here.system.sent == 1 && here.routes.held.isEmpty)
    }

    /* The phone can't read what was chosen just now. Fails if that counts as "videos off": what is there of a large one would be let go of. */
    @Test func aChoiceThatCantBeReadLetsGoOfNothing() async throws {
        let here = try await Here(), list = try await PhotoList.open(for: here.vault, key: here.key)
        defer { here.done() }
        here.gallery.names["large"] = "large.MOV"
        here.gallery.take("large", Self.film(41), 0)
        await #expect(throws: CancellationError.self) { try await here.run(rest: { throw CancellationError() }) }
        #expect(try list.waiting().count == 1)
        await #expect(throws: URLError.self) { _ = try await here.made().run({ [gallery = here.gallery] in gallery.listed() }, videosToo: { throw URLError(.unknown) }) }
        #expect(try list.waiting().filter { $0.left != true }.count == 1)
        for one in try list.waiting() { await here.system.forget(one.upload.id) }
    }

    /*
     * Turned off while two photos are on their way, and the server answers nothing. Fails if the system goes on sending either, or
     * if the record keeps naming this phone after all: its own word is gone by the time the server hears of it.
     */
    @Test func turnedOffWithoutTheServer() async throws {
        let here = try await Here(chosen: false), list = try await PhotoList.open(for: here.vault, key: here.key)
        defer { here.done() }
        #expect(try await here.desk.choose(BackupChoice(), at: here.place, answering: nil, fromToday: false) == .saved)
        for id in ["1", "2"] { here.gallery.take(id, "photo \(id)", 1) }
        await #expect(throws: CancellationError.self) { try await here.run(rest: { throw CancellationError() }) }
        #expect(await here.system.carried()?.count == 2)
        here.routes.instead = { step, _ in step == "abort" ? (503, ["message": "Down."]) : nil }
        let served = here.server.intercept
        here.server.intercept = { method, path, body in method == "PUT" && path.suffix(2) == ["documents", "backup"] ? (503, ["message": "Down."]) : try served?(method, path, body) }
        try await here.desk.turnOff {}
        #expect(try await here.desk.pass())
        #expect(await here.system.carried()?.isEmpty == true)
        here.routes.instead = { _, _ in nil }
        here.served.recordDown = 503
        #expect((try? await here.desk.pass()) != false)
        here.server.intercept = served
        here.served.recordDown = nil
        #expect(try await here.desk.pass() == false)
        #expect(try await here.vault.backupPlaces().isEmpty && list.waiting().isEmpty)
        // On again, as an older pass is about to take it out of the record.
        try list.owes(true)
        here.onRecord = { try list.choose(BackupChoice()) }
        let place = here.place
        #expect(try await here.vault.chooseBackup(name: "Phone") { $0 = [place] } == .saved)
        try list.choose(nil)
        _ = try await here.desk.pass()
        #expect(try await here.vault.backupPlaces().count == 1)
    }

    // MARK: Begun by itself

    private final class OnScreen: BackupTime {
        let away = false, left = Duration.seconds(3600)
        func hold(_: @escaping @MainActor () -> Void) -> (@MainActor () -> Void)? { {} }
    }
    @MainActor private func passes(_ here: Here) -> BackupPasses<Vault> {
        BackupPasses(open: true, stands: { _ in }, time: OnScreen()) { vault, turn in
            FakeDrive.current = here.server
            return try await here.desk.pass(turn)
        }
    }
    private func until(_ what: String, _ holds: () async throws -> Bool) async throws {
        for _ in 0 ..< 400 {
            if try await holds() { return }
            try await Task.sleep(for: .milliseconds(25))
        }
        Issue.record("it never came to: \(what)")
    }

    /* Another folder is chosen while a pass goes to the last one. Fails if photos go on to the old one, or if none ever come to the new one. */
    @Test func theNextPassGoesToTheNewFolder() async throws {
        let here = try await Here(chosen: false)
        defer { here.done() }
        #expect(try await here.desk.choose(BackupChoice(), at: here.place, answering: nil, fromToday: false) == .saved)
        for day in 1 ... 2 { here.gallery.take("\(day)", "photo \(day)", day) }
        let passes = await passes(here), vault = here.vault, other = BackupPlace(space: here.server.workspace, folder: here.server.b)
        here.gallery.whileRead = {
            here.gallery.whileRead = {}
            #expect(try await here.desk.choose(BackupChoice(), at: other, answering: nil, fromToday: false) == .saved)
            try await here.desk.older(all: true, at: other)
            await passes.changed()
        }
        await passes.use(vault)
        try await until("both there") { try await here.files(in: here.server.b).count == 2 }
        try await until("over") { await !passes.busy }
        #expect(try await here.files().isEmpty)
        await passes.use(nil)
    }

    /* Turned off without a connection, and the app was closed. Fails if the record goes on naming this phone once the app is started again. */
    @Test func whatIsOwedToTheRecordIsToldAtTheNextStart() async throws {
        let here = try await Here(chosen: false)
        defer { here.done() }
        #expect(try await here.desk.choose(BackupChoice(), at: here.place, answering: nil, fromToday: false) == .saved)
        here.served.recordDown = 503
        try await here.desk.turnOff {}
        here.served.recordDown = nil
        #expect(try here.served.reading().devices().count == 1)
        try await here.launch()
        let passes = await passes(here), vault = here.vault
        await passes.use(vault)
        try await until("told") { try here.served.reading().devices().isEmpty }
        try await until("over") { await !passes.busy }
        await passes.use(nil)
    }

    /* A photo comes while the first backup goes on. Fails if it waits until that is through. */
    @Test func aPassHearsOfNewPhotos() async throws {
        let here = try await Here(chosen: false), turn = BackupTurn()
        defer { here.done() }
        #expect(try await here.desk.choose(BackupChoice(), at: here.place, answering: nil, fromToday: false) == .saved)
        for day in 1 ... 120 { here.gallery.take("\(day)", "photo \(day)", day) }
        here.gallery.whileRead = {
            here.gallery.whileRead = {}
            here.gallery.take("new", "a new photo", 500)
            turn.comes()
        }
        #expect(try await here.desk.pass(turn) == false)
        let there = try await here.there()
        #expect(there.count == 121 && (there.firstIndex(of: "new") ?? 121) < 100)
    }

    /* iOS sends what it has while a run waits for it, and wakes the app. Fails if the run sleeps on until its own next look: the time iOS gives may be over by then. */
    @Test func whatWakesTheAppEndsTheRunsOwnWait() async throws {
        let here = try await Here(), turn = BackupTurn(), start = ContinuousClock.now
        defer { here.done() }
        for day in 1 ... 3 { here.gallery.take("\(day)", "photo \(day)", day) }
        let ran = try await here.made(rest: {
            try await here.system.goesOn()
            _ = turn.wakes()
            try await Task.sleep(for: .seconds(60))
        }).run({ here.gallery.listed() }, turn: turn)
        #expect(ran?.standing(.inHushOS).count == 3 && ContinuousClock.now - start < .seconds(40))
    }

    /*
     * iOS stopped the app as a run waited, and wakes it once its lock's time is over; or it is locked, or not served any more, as
     * photos are read. Fails if anything more is read, sealed or made a file, or if what iOS has is taken from it.
     */
    @Test(arguments: ["waits", "reads", "copies", "asks"]) func behindTheLockNothingMoreIsSealed(as it: String) async throws {
        let here = try await Here(), locked = Mutex(false)
        defer { here.done() }
        for day in 1 ... 60 { here.gallery.take("\(day)", "photo \(day)", day) }
        let turn = BackupTurn { if locked.withLock({ $0 }) { throw it == "copies" ? DriveAPIError.server(426, "Update.") : SessionOver(locked: true) } }
        // Each is read to be compared and once more to be copied: the first fifty went, and the next are begun with.
        if it == "reads" { here.gallery.whileRead = { if here.gallery.reads == 105 { locked.withLock { $0 = true } } } }
        if it == "copies" { here.gallery.whileRead = { if here.gallery.reads == 60 { locked.withLock { $0 = true } } } }
        // Before a photo is asked for: it may have to come down from iCloud.
        if it == "asks" { here.gallery.whileMarked = { if here.gallery.reads == 105 { locked.withLock { $0 = true } } } }
        nonisolated(unsafe) var reads = 0, waits: [Bool] = []
        await #expect { () async throws in
            _ = try await here.made(rest: {
                waits.append(turn.resting)
                locked.withLock { $0 = true }
                reads = here.gallery.reads
                try await here.system.goesOn(1)
            }).run({ here.gallery.listed() }, turn: turn)
        } throws: { Vault.endsPhotoLook($0) }
        #expect(waits == (it == "waits" ? [true] : []) && !turn.resting)
        if it == "waits" { #expect(here.gallery.reads == reads) }
        if it != "waits" { #expect(here.gallery.reads == (it == "copies" ? 60 : 105)) }
        #expect(try await here.there().isEmpty)
        #expect(await here.system.carried()?.count == ["waits": 60, "copies": 0][it, default: 50])
        locked.withLock { $0 = false }
        #expect(try await here.run().standing(.inHushOS).count == 60)
    }

    /*
     * It is locked between two steps: as the last small picture is made, as the server says yes to the uploads, or as iOS says
     * that all are sent. Fails if the next step is taken: if they are begun, handed over or made files, or if the server is asked
     * to let go of them. The next run does all of it.
     */
    @Test(arguments: ["pictured", "begun", "half begun", "sent"]) func behindTheLockNobodyIsAsked(as it: String) async throws {
        let here = try await Here(), locked = Mutex(false), made = Mutex(0), late = Mutex<[String]>([])
        defer { here.done() }
        // More files than one request takes: the second isn't made either.
        let many = it == "half begun", photos = many ? 29 : 3, files = many ? 58 : 3
        for day in 1 ... photos {
            here.gallery.take("\(day)", "photo \(day)", day)
            if many { here.gallery.videos["\(day)"] = try Self.video("\(day)") }
        }
        @Sendable func locks() { locked.withLock { $0 = true } }
        here.routes.instead = { step, _ in
            if locked.withLock({ $0 }) { late.withLock { $0.append(step) } }
            return nil
        }
        if it.hasSuffix("begun") { here.routes.loses = { _ in locks(); return false } }
        if it == "sent" { here.system.whileCarried = { if here.system.sent == 3 { locks() } } }
        let turn = BackupTurn { if locked.withLock({ $0 }) { throw SessionOver(locked: true) } }
        await #expect(throws: SessionOver.self) {
            _ = try await here.made(thumbnail: { _, _, _ in
                if made.withLock({ $0 += 1; return $0 }) == 3, it == "pictured" { locks() }
                return nil
            }).run({ here.gallery.listed() }, turn: turn)
        }
        #expect(late.withLock { $0 } == [])
        #expect(await here.system.carried()?.isEmpty == true)
        #expect(try await here.there().isEmpty)
        (here.routes.loses, here.system.whileCarried) = ({ _ in false }, {})
        locked.withLock { $0 = false }
        #expect(try await here.run().standing(.inHushOS).count == photos)
        #expect(try await here.there().count == files && here.routes.held.isEmpty)
        // Of many that are through at once iOS is asked once.
        if it == "sent" { #expect(here.system.forgot == 1) }
    }

    /*
     * It is locked, or stopped, just as it asks something, whatever that is, in one run after another. Fails if anything more is
     * asked: of the server, the account, the feed or the store, by the run or by whoever works for it. And if the next run leaves any of it.
     */
    @Test(arguments: [true, false]) func nobodyIsAskedAnyMore(locked how: Bool) async throws {
        var kinds: Set<String> = [], at = 0, whole = false
        defer { PhotoFinderTests.Store.heard = { _ in } }
        while !whole, at < 80 {
            at += 1
            let here = try await Here(), end = at, locked = Mutex(false), asked = Mutex<[String]>([]), run = Mutex<Task<BackupRan?, any Error>?>(nil)
            defer { here.done() }
            // Two that an earlier run began, to be let go of.
            for day in 1 ... 2 { here.gallery.take("old \(day)", "an old photo \(day)", day) }
            await #expect(throws: CancellationError.self) { try await here.run(rest: { throw CancellationError() }) }
            try await here.leaves()
            // One HushOS has, whose record doesn't say what it holds: its bytes are read there.
            let url = AppGroup.temporary.appendingPathComponent(UUID().uuidString)
            try Data("photo there".utf8).write(to: url)
            defer { try? FileManager.default.removeItem(at: url) }
            let up = try await here.vault.upload(fileURL: url, name: "there.HEIC", mime: "image/heic", in: here.server.a, replacing: nil)
            try here.server.says(up.id, [:])
            here.changed(up.id)
            here.gallery.take("there", "photo there", 3)
            here.gallery.take("live", "a live photo", 4)
            here.gallery.videos["live"] = try Self.video("live")
            @Sendable func hears(_ it: String) {
                let count = asked.withLock { $0.append(it); return $0.count }
                if count == end { if how { locked.withLock { $0 = true } } else { run.withLock { $0?.cancel() } } }
            }
            PhotoFinderTests.Store.heard = { hears("\($0.httpMethod ?? "") \($0.url?.path ?? "")") }
            here.account.contacts.meanwhile = { hears($0) }
            let turn = BackupTurn { if locked.withLock({ $0 }) { throw SessionOver(locked: true) } }
            run.withLock { $0 = Task { try await here.made().run({ here.gallery.listed() }, turn: turn) } }
            let ran = await run.withLock { $0 }!.result, all = asked.withLock { $0 }
            #expect(all.count <= at, "after \(all.prefix(at).last ?? ""): \(all.dropFirst(at))")
            whole = all.count < at
            if whole { #expect(try ran.get()?.standing(.inHushOS).count == 2) }
            kinds.formUnion(all.compactMap { $0.split(separator: "/").last.map(String.init) })
            (PhotoFinderTests.Store.heard, here.account.contacts.meanwhile) = ({ _ in }, nil)
            locked.withLock { $0 = false }
            #expect(try await here.run().standing(.inHushOS).count == 2, "\(at)")
            #expect(try here.rows().isEmpty)
            // Only an upload whose answer was cut off is held where nobody knows of it.
            if how { #expect(here.routes.held.isEmpty, "\(at)") }
        }
        #expect(whole && kinds.isSuperset(of: ["abort", "settings", "backup", "begin-batch", "complete-batch", "check", "url"]), "\(kinds)")
    }

    /*
     * Each video of two Live Photos is refused as they are begun, and the app is stopped as the first picture is let go of, before
     * that is answered or right after. Fails if the other holds room that nobody knows of.
     */
    @Test(arguments: [false, true]) func whatWasBegunForNothingIsWrittenDown(answered: Bool) async throws {
        let here = try await Here(), begun = Mutex(0), aborts = Mutex(0), run = Mutex<Task<BackupRan, any Error>?>(nil)
        defer { here.done() }
        for day in 1 ... 2 {
            here.gallery.take("\(day)", "photo \(day)", day)
            here.gallery.videos["\(day)"] = try Self.video("\(day)")
        }
        here.routes.refuses = { _ in begun.withLock { $0 += 1; return $0 } % 2 == 0 ? "too-large" : nil }
        // Either there is no answer at all, or the stop waits until it is through.
        here.routes.instead = { step, _ in
            guard step == "abort" else { return nil }
            aborts.withLock { $0 += 1 }
            if answered { return nil }
            run.withLock { $0?.cancel() }
            return (503, ["message": "Down."])
        }
        let turn = BackupTurn { if answered, aborts.withLock({ $0 }) == 1 { run.withLock { $0?.cancel() }; throw CancellationError() } }
        run.withLock {
            $0 = Task {
                let ran = try await here.made().run({ here.gallery.listed() }, turn: turn)
                return try #require(ran)
            }
        }
        _ = await run.withLock { $0 }!.result
        #expect(aborts.withLock { $0 } == 1)
        let rows = try here.rows()
        #expect(rows.allSatisfy { $0.left == true } && Set(rows.map(\.upload.id)) == Set(here.routes.held.keys) && rows.count == (answered ? 1 : 2))
        (here.routes.refuses, here.routes.instead) = ({ _ in nil }, { _, _ in nil })
        #expect(try await here.run().standing(.inHushOS).count == 2 && here.routes.held.isEmpty)
    }

    /* The app is locked as the first part of a photo is sealed. Fails if the rest of it is sealed, or if that part, its only one, is handed over. */
    @Test(arguments: [17 << 20, 1 << 10]) func aPhotoIsSealedNoFurtherBehindTheLock(size: Int) async throws {
        let here = try await Here(), open = Mutex(false)
        defer { here.done() }
        here.gallery.take("1", Data((0 ..< size).map { UInt8(truncatingIfNeeded: $0) }), 1)
        // Once its only part is written, or the second of two is begun.
        let turn = BackupTurn { if !open.withLock({ $0 }), size == 1 << 10 ? here.system.size(ofPart: 1) ?? 0 > 0 : here.system.size(ofPart: 2) != nil { throw SessionOver(locked: true) } }
        await #expect(throws: SessionOver.self) { _ = try await here.made().run({ here.gallery.listed() }, turn: turn) }
        #expect(here.system.wasted == 1 && here.system.sent == 0)
        #expect(await here.system.carried()?.isEmpty == true)
        open.withLock { $0 = true }
        #expect(try await here.run().standing(.inHushOS) == ["1"])
    }

    /* The server serves this version no more while a photo is read from the library. Fails if that counts as a photo the phone can't read, and the next ones are looked at. */
    @Test func anUpdateOwedIsNoPhotosDoing() async throws {
        let here = try await Here(), owed = Mutex(false), marks = Mutex(0)
        defer { here.done() }
        for day in 1 ... 20 { here.gallery.take("\(day)", "photo \(day)", day) }
        let turn = BackupTurn { if owed.withLock({ $0 }) { throw DriveAPIError.server(426, "Update.") } }
        here.gallery.whileRead = { if here.gallery.reads == 3 { owed.withLock { $0 = true } } }
        here.gallery.whileMarked = { if owed.withLock({ $0 }) { marks.withLock { $0 += 1 } } }
        await #expect { _ = try await here.made().run({ here.gallery.listed() }, turn: turn) } throws: { Vault.endsPhotoLook($0) }
        #expect(here.gallery.reads == 3 && marks.withLock { $0 } == 0)
    }

    /*
     * Backup was turned off without a connection, and the app is locked as a pass tidies up after it. Fails if it goes on to ask
     * the server for each upload, or to write the account's record, or if the next pass leaves any of it.
     */
    @Test func whatIsLeftOfItWaitsForTheUnlock() async throws {
        let here = try await Here(chosen: false), locked = Mutex(false), aborts = Mutex(0)
        defer { here.done() }
        #expect(try await here.desk.choose(BackupChoice(), at: here.place, answering: nil, fromToday: false) == .saved)
        for day in 1 ... 3 { here.gallery.take("\(day)", "photo \(day)", day) }
        await #expect(throws: CancellationError.self) { try await here.run(rest: { throw CancellationError() }) }
        #expect(try here.rows().count == 3)
        here.served.recordDown = 503
        try await here.desk.turnOff {}
        here.served.recordDown = nil
        here.routes.instead = { step, _ in
            if step == "abort", aborts.withLock({ $0 += 1; return $0 }) == 1 { locked.withLock { $0 = true } }
            return nil
        }
        let turn = BackupTurn { if locked.withLock({ $0 }) { throw SessionOver(locked: true) } }, before = here.system.forgot
        await #expect(throws: SessionOver.self) { _ = try await here.desk.pass(turn) }
        #expect(aborts.withLock { $0 } == 1 && here.system.forgot == before + 1)
        #expect(await here.system.carried()?.isEmpty == true)
        locked.withLock { $0 = false }
        here.routes.instead = { step, _ in
            if step == "abort", here.routes.held.count == 1 { locked.withLock { $0 = true } }
            return nil
        }
        await #expect(throws: SessionOver.self) { _ = try await here.desk.pass(turn) }
        #expect(try here.rows().isEmpty && here.served.reading().devices().count == 1)
        locked.withLock { $0 = false }
        #expect(try await here.desk.pass(turn) == false)
        #expect(try here.served.reading().devices().isEmpty && here.routes.held.isEmpty)
    }

    /*
     * It is locked in the middle of a large video: as it is read to be compared, as its file comes, as its small picture is
     * made, before the addresses of its first parts are asked for, or as those are sealed. Fails if the rest of it is read, if it is
     * begun or opened behind the lock, if what was sealed of it goes out, or if it doesn't go once the app is open again.
     */
    @Test(arguments: ["read", "comes", "pictured", "asked for", "sealed"]) func aLargeVideoStopsBehindTheLock(_ it: String) async throws {
        let here = try await Here(), asks = Mutex(Int.max), made = Mutex(0), addresses = Mutex(0)
        defer { here.done() }
        PhotoFinderTests.Store.heard = { if $0.url?.lastPathComponent == "parts" { addresses.withLock { $0 += 1 } } }
        defer { PhotoFinderTests.Store.heard = { _ in } }
        let video = Self.film(1)
        here.gallery.names["1"] = "1.MOV"
        here.gallery.take("1", video, 1)
        // So many times more it is open.
        let turn = BackupTurn { if asks.withLock({ $0 -= 1; return $0 }) < 0 { throw SessionOver(locked: true) } }
        if it == "read" { here.gallery.whileRead = { asks.withLock { $0 = 3 } } }
        // Opened first to look at it, then for the first wave of three parts.
        here.gallery.opens = {
            if it == "comes", $0 == 1 { asks.withLock { $0 = 0 } }
            if it == "sealed", $0 == 2 { asks.withLock { $0 = 1 } }
            return true
        }
        let waves = Mutex(0)
        here.waves = { _, left in
            if waves.withLock({ $0 += 1; return $0 }) == 2, it == "asked for" { asks.withLock { $0 = 0 } }
            return min(left, 3)
        }
        await #expect(throws: SessionOver.self) {
            _ = try await here.made(thumbnail: { _, _, _ in
                made.withLock { $0 += 1 }
                if it == "pictured" { asks.withLock { $0 = 0 } }
                return nil
            }, rest: {}).run({ here.gallery.listed() }, turn: turn)
        }
        #expect(addresses.withLock { $0 } == (it == "sealed" ? 1 : 0), "nor is the server asked where its parts may go")
        #expect(here.gallery.opened == ["read": 0, "sealed": 2][it, default: 1])
        if it == "read" { #expect(here.gallery.pieces == 3) }
        #expect(here.server.begins.count == (["read", "comes", "pictured"].contains(it) ? 0 : 1))
        #expect(made.withLock { $0 } == (["read", "comes"].contains(it) ? 0 : 1), "its file is read for the picture, too")
        #expect(await here.system.carried()?.isEmpty == true && here.system.wasted == 0)
        (here.gallery.whileRead, here.gallery.opens) = ({}, { _ in true })
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        #expect(try await here.landed("1.MOV", video))
    }

    /* An original lies only in iCloud, and the person allows no mobile data. Fails if it may come down over it, or may not over Wi-Fi. */
    @Test func anOriginalComesDownByTheSameWord() async throws {
        let here = try await Here(chosen: false)
        defer { here.done() }
        #expect(try await here.desk.choose(BackupChoice(), at: here.place, answering: nil, fromToday: false) == .saved)
        _ = try await here.desk.pass()
        #expect(here.gallery.loads())
        here.phone.state = BackupNow(online: true, costly: true, low: false, asked: false)
        #expect(!here.gallery.loads())
        try await here.desk.change { $0.mobileData = true }
        #expect(here.gallery.loads())
    }

    /*
     * Backup is turned off without a connection and on again at once, while a photo is still being sealed: it is written down only
     * then. Fails if it becomes a file: the person may have deleted it from the phone in between.
     */
    @Test func offAndOnAgainIsAnotherChoice() async throws {
        let here = try await Here(chosen: false)
        defer { here.done() }
        #expect(try await here.desk.choose(BackupChoice(), at: here.place, answering: nil, fromToday: false) == .saved)
        here.gallery.take("1", "a photo", 1)
        await #expect(throws: CancellationError.self) { try await here.run(rest: { throw CancellationError() }) }
        try await here.system.goesOn()
        let row = try #require(try here.rows().first)
        try await here.forget(row)
        here.served.recordDown = 503
        try await here.desk.turnOff {}
        here.served.recordDown = nil
        #expect(try await here.desk.choose(BackupChoice(), at: here.place, answering: nil, fromToday: false) == .saved)
        try here.mirror().putPhotoWaiting(row.upload.id, String(decoding: JSONEncoder().encode(row), as: UTF8.self), gate: here.vault.copyGate(familyWorkspace: nil))
        here.gallery.photos["1"] = nil
        #expect(try await here.desk.pass() == false)
        #expect(try await here.there().isEmpty && here.routes.held.isEmpty)
    }

    /* Turned off where the account's record is gone, or never came to be. Fails if one is begun only to take this phone out of it. */
    @Test func turningOffBeginsNoRecord() async throws {
        let here = try await Here(chosen: false), list = try await PhotoList.open(for: here.vault, key: here.key)
        defer { here.done() }
        try list.choose(BackupChoice())
        #expect(here.served.stored == nil)
        try await here.desk.turnOff {}
        #expect(try await here.desk.pass() == false)
        #expect(here.served.stored == nil)
        #expect(try !list.owes())
    }

    // MARK: Large videos, a wave of parts at a time, straight from the phone's library

    /* The app is locked as the first part of a wave is sealed, with a file from the library or without. Fails if the next is read all the same: behind the lock nothing of a photo comes into memory. */
    @Test(arguments: [true, false]) func noPartIsReadBehindTheLock(file: Bool) async throws {
        let gallery = Gallery(), locked = Mutex(false), given = Mutex<[Int]>([])
        gallery.take("1", Self.film(3), 1)
        gallery.opens = { _ in file }
        let turn = BackupTurn { if locked.withLock({ $0 }) { throw SessionOver(locked: true) } }
        await #expect(throws: SessionOver.self) {
            try await BackupTurn.$current.withValue(turn) {
                try await PhotoParts.read(PhotoRef(id: "1"), of: gallery, 0 ..< 3, size: UInt64((65 << 20) + 5), asking: { try turn.mayWork() }) { part, _ in
                    given.withLock { $0.append(part) }
                    locked.withLock { $0 = true }
                }
            }
        }
        #expect(given.withLock { $0 } == [0] && gallery.pieces <= 9)
    }

    /* 65 MB and a little, no two parts alike. */
    private static func film(_ seed: UInt8) -> Data {
        var video = Data(capacity: (65 << 20) + 5)
        var part: UInt8 = seed
        while video.count < (65 << 20) + 5 {
            video.append(Data(repeating: part, count: min(1 << 20, (65 << 20) + 5 - video.count)))
            part &+= 3
        }
        return video
    }

    /*
     * The app is closed after every wave of a large video. Fails if a part is sent twice, if it is begun again or copied whole, if
     * more than a wave of it ever lies on the phone, if it shows before it is whole, or if other bytes land. The library gives a
     * file, or none any more: then it is read from its beginning.
     */
    @Test(arguments: [true, false]) func aLargeVideoGoesUpInWaves(file: Bool) async throws {
        let here = try await Here()
        defer { here.done() }
        let video = Self.film(1)
        here.gallery.names["1"] = "1.MOV"
        here.gallery.take("1", video, 1)
        here.gallery.opens = { file || $0 == 1 }
        var rounds = 0
        while try await here.there().isEmpty {
            rounds += 1
            try #require(rounds < 10)
            try await here.launch()
            _ = try? await here.made(thumbnail: { _, _, _ in try? randomBytes(length: 900) }, rest: { throw CancellationError() }).run { here.gallery.listed() }
            try await here.system.goesOn()
            #expect(here.server.begins.count == 1)
        }
        let parts = try #require(here.server.begins[0]["chunkCount"] as? Int)
        #expect(here.system.puts.count == parts && Set(here.system.puts).count == parts)
        #expect(here.system.mostParts == 3 && rounds == (parts + 2) / 3 + 1)
        // Once for its hashes, once to find it in HushOS, as it became a file in another run, and where there is no file once a wave.
        #expect(here.gallery.reads == (file ? 2 : 2 + (parts + 2) / 3), "\(here.gallery.reads) readings")
        #expect(try await here.landed("1.MOV", video))
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        #expect(here.routes.held.isEmpty && here.system.puts.count == parts)
    }

    /*
     * A video is cut between two waves; with the mark as it was only its bytes show it, as the last part comes up. Fails if what
     * lands is the beginning of one and the end of the other, or if the cut one isn't sent.
     */
    @Test(arguments: ["1", "2"], [true, false]) func aVideoCutBetweenTwoWavesLandsWhole(mark: String, file: Bool) async throws {
        let here = try await Here()
        defer { here.done() }
        var video = Self.film(1)
        here.gallery.names["1"] = "1.MOV"
        here.gallery.take("1", video, 1)
        await #expect(throws: CancellationError.self) { try await here.run(rest: { throw CancellationError() }) }
        try await here.system.goesOn()
        video[video.count - 1] &+= 1
        here.gallery.take("1", video, 1)
        here.gallery.marks["1"] = mark
        if !file { here.gallery.opens = { [opened = here.gallery.opened] in $0 != opened + 1 } }
        try await here.launch()
        _ = try await here.run()
        #expect(here.routes.held.isEmpty, "the old one holds room")
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        #expect(try await here.landed("1.MOV", video))
        #expect(here.server.begins.count == 2 && here.routes.held.isEmpty)
    }

    /* The same while it is sent, and the run looks once more. Fails if that look goes by what was read of the old one: it would be sent again and again. */
    @Test func aVideoCutUnderTheRunGoesInTheSameRun() async throws {
        let here = try await Here()
        defer { here.done() }
        var cut = Self.film(9)
        here.gallery.names["1"] = "1.MOV"
        here.gallery.take("1", cut, 1)
        cut[cut.count - 1] &+= 1
        here.system.whileSending = { [cut] in here.gallery.take("1", cut, 1) }
        let came = Mutex(false)
        let ran = try await here.run(newer: {
            if here.system.sent == 0 || !here.routes.held.isEmpty { return false }
            return came.withLock { before in
                defer { before = true }
                return !before
            }
        })
        #expect(ran.standing(.inHushOS) == ["1"] && here.server.begins.count == 2)
        #expect(try await here.landed("1.MOV", cut))
    }

    /* While a video is read somebody is let into the folder, and the person says yes to that. Fails if it goes by a look that took the folder for hers alone. */
    @Test func aLargeVideoGoesByALookOfItsOwnOnceOthersCanOpenTheFolder() async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.names["1"] = "1.MOV"
        here.gallery.take("1", Self.film(9), 1)
        here.gallery.whileRead = {
            here.gallery.whileRead = {}
            here.share()
            let question = try #require(try await here.vault.backupCheck([BackupSpot(place: here.place)]).question)
            #expect(try await here.vault.answerBackup(question) == .saved)
        }
        #expect(try await here.run().ends == .stopped(.later))
        #expect(here.server.begins.isEmpty)
        #expect(try await here.run().standing(.inHushOS) == ["1"])
    }

    /*
     * Fails if a video goes on that isn't on the phone any more or that HushOS has by now, or one for a folder that was taken out,
     * also if it is chosen again since; and if one the phone can't open its own notes of waits for ever.
     */
    @Test(arguments: ["deleted", "there by now", "taken out", "another instead", "chosen again", "lost", "taken out as it is sent"])
    func whatIsLeftOfALargeVideoIsLetGoOf(how: String) async throws {
        let here = try await Here()
        defer { here.done() }
        let video = Self.film(2), place = here.place
        here.gallery.names["1"] = "1.MOV"
        here.gallery.take("1", video, 1)
        await #expect(throws: CancellationError.self) { try await here.run(rest: { throw CancellationError() }) }
        try await here.system.goesOn()
        #expect(here.routes.held.count == 1)
        let before = here.system.puts.count
        var at: BackupPlace?
        switch how {
        case "deleted": here.gallery.photos["1"] = nil
        case "there by now":
            let url = AppGroup.temporary.appendingPathComponent("theirs-\(UUID().uuidString)")
            defer { try? FileManager.default.removeItem(at: url) }
            try video.write(to: url)
            here.changed(try await here.vault.upload(fileURL: url, name: "theirs.MOV", mime: "video/quicktime", in: here.server.a, replacing: nil).id)
        case "another instead":
            let other = BackupPlace(space: here.server.workspace, folder: here.server.b)
            #expect(try await here.vault.chooseBackup(name: "Phone") { $0 = [other] } == .saved)
            here.gallery.photos = [:]
            at = other
        case "lost":
            var row = try #require(try here.rows().first)
            let its = try #require(row.large)
            row.large = LargeWaiting(parts: Data(count: 60), id: its.id, era: its.era, mark: its.mark, blanked: its.blanked, source: its.source, etags: its.etags, wave: its.wave)
            try await PhotoList.open(for: here.vault, key: here.key).wait(row)
        case "taken out as it is sent":
            here.system.whileGiven = { [gate = await here.vault.copyGate(familyWorkspace: nil)] in
                here.system.whileGiven = {}
                try here.chosenAgain(gate)
            }
        default:
            #expect(try await here.vault.chooseBackup(name: "Phone") { $0 = [] } == .saved)
            if how == "chosen again" { #expect(try await here.vault.chooseBackup(name: "Phone") { $0 = [place] } == .saved) }
        }
        let ran = try await here.run(at: at)
        if ["chosen again", "lost"].contains(how) {
            #expect(try await here.run().standing(.inHushOS) == ["1"])
            #expect(try await here.landed("1.MOV", video))
        } else {
            #expect(here.system.puts.count - before <= (how == "taken out as it is sent" ? 3 : 0))
            #expect(try await !here.there().contains("1"))
            if how == "taken out as it is sent" { #expect(ran.ends == .stopped(.later)) }
        }
        #expect(try here.rows().isEmpty && here.routes.held.isEmpty)
    }

    /*
     * Another than HushOS answers in its place, or HushOS with something else than what was asked for. Fails if that costs the
     * parts that are there, for only HushOS says that it has them no longer; or if the same is asked again and again.
     */
    @Test(arguments: ["a page", "a page's 409", "busy", "no parts", "always one", "others"]) func anAnswerThatIsNoneCostsNoPart(which: String) async throws {
        let here = try await Here()
        defer { here.done() }
        let video = Self.film(3), inner = here.server.intercept
        here.gallery.names["1"] = "1.MOV"
        here.gallery.take("1", video, 1)
        await #expect(throws: CancellationError.self) { try await here.run(rest: { throw CancellationError() }) }
        try await here.system.goesOn()
        var asked = 0
        func parts(_ numbers: [Int]) -> (Int, Any) {
            (200, ["parts": numbers.map { ["partNumber": $0, "length": 0, "url": "https://drive.test/store/none/\($0)"] as [String: Any] }, "urlExpiresAt": "2099-01-01T00:00:00Z"] as [String: Any])
        }
        here.server.intercept = { method, path, body in
            guard method == "GET", path.last == "parts" else { return try inner?(method, path, body) }
            asked += 1
            // So that one that never ends is red.
            if asked > 20 { return (404, ["code": "not-found", "message": "This upload no longer exists."]) }
            return switch which {
            case "a page": (404, [:])
            case "a page's 409": (409, [:])
            case "busy": (409, ["code": "busy", "message": "Not now."])
            case "no parts": parts([])
            case "always one": parts([4])
            default: parts([104, 105, 106])
            }
        }
        _ = try await here.run()
        #expect(here.routes.held.count == 1 && asked < 20)
        here.server.intercept = inner
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        #expect(here.server.begins.count == 1 && Set(here.system.puts).count == here.system.puts.count)
        #expect(try await here.landed("1.MOV", video))
    }

    /*
     * The first reading breaks off at its end, and nobody says so but the length the library gives, if it gives one. Fails if a
     * video lands without its end, here or in the next run, or if it never goes.
     */
    @Test(arguments: [true, false], [true, false]) func aVideoThatWasReadHalfLandsWhole(size: Bool, file: Bool) async throws {
        let here = try await Here()
        defer { here.done() }
        let video = Self.film(11)
        here.gallery.names["1"] = "1.MOV"
        here.gallery.take("1", video, 1)
        here.gallery.sizes = size
        here.gallery.short = { $0 == 1 ? 1000 : 0 }
        // Opened only to look at it.
        here.gallery.opens = { file || $0 == 1 }
        #expect(try await here.run().standing(.inHushOS).isEmpty)
        #expect(here.server.begins.count == (size ? 0 : 1) && here.routes.held.isEmpty)
        here.gallery.opens = { _ in true }
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        #expect(try await here.landed("1.MOV", video))
    }

    /*
     * Two folders are backed up to one place, each with a large video. Fails if a run of one lets go of the other's, or sends a
     * third time what one of them has begun.
     */
    @Test func aLargeVideoOfAnotherPickedFolderIsLeftAlone() async throws {
        let here = try await Here()
        defer { here.done() }
        let first = Self.film(12), second = Self.film(13)
        here.gallery.names = ["1": "1.MOV", "2": "2.MOV", "3": "3.MOV"]
        func stopped() async throws {
            await #expect(throws: CancellationError.self) { try await here.run(rest: { throw CancellationError() }) }
            try await here.system.goesOn()
        }
        here.gallery.take("1", first, 1)
        try await stopped()
        here.gallery.source = "another folder"
        here.gallery.photos = [:]
        _ = try await here.run()
        #expect(here.routes.held.count == 1)
        // The other one has nothing to send, and that isn't all there is.
        let found = try #require(try await here.vault.backupFound(at: here.place, of: ["the phone", "another folder"], key: here.key))
        #expect(found.says() == .going(done: 0, photos: 1) && found.large?.videos == 1)
        #expect(try await here.vault.backupFound(at: here.place, of: ["another folder"], key: here.key)?.large == nil)
        here.gallery.take("3", second, 1)
        try await stopped()
        #expect(here.routes.held.count == 2)
        #expect(try await here.run().standing(.inHushOS) == ["3"])
        #expect(try await here.landed("3.MOV", second))
        // The first one is in this folder, too.
        here.gallery.take("2", first, 2)
        #expect(try await here.run().standing(.inHushOS) == ["2", "3"])
        #expect(here.server.begins.count == 2 && here.routes.held.isEmpty)
        #expect(Set(here.system.puts).count == here.system.puts.count)
        here.gallery.source = "the phone"
        here.gallery.photos = [:]
        here.gallery.take("1", first, 1)
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        #expect(here.server.begins.count == 2)
    }

    /*
     * The app is stopped in the first wave of one of three. Fails if any other was read before that one was sent: a phone that has
     * many would read them all each time, and send none. The same once a month, when each photo is read again.
     */
    @Test func eachLargeVideoIsReadRightBeforeItGoes() async throws {
        let here = try await Here()
        defer { here.done() }
        for day in 1 ... 3 {
            here.gallery.names["film \(day)"] = "\(day).MOV"
            here.gallery.take("film \(day)", Self.film(UInt8(20 * day)), day)
        }
        here.gallery.take("photo", "a photo", 0)
        here.gallery.exact = false
        await #expect(throws: CancellationError.self) { try await here.run(rest: { if here.system.sent > 0 { throw CancellationError() } else { try await here.system.goesOn() } }) }
        #expect(here.gallery.asked == ["photo", "photo", "film 3"])
        #expect(try await here.run().standing(.inHushOS).count == 4)
        here.later(days: 31)
        here.phone.charging = true
        here.gallery.take("new", "just taken", 9)
        here.gallery.asked = []
        #expect(try await here.run().standing(.inHushOS).count == 5)
        #expect(here.gallery.asked.suffix(3) == ["film 1", "film 2", "film 3"] && here.gallery.asked.filter { $0.hasPrefix("film") }.count == 3)
        #expect(here.server.begins.count == 5)
    }

    /*
     * The month is over for the large videos that are there. Fails if one is read on the battery, if one that the app was stopped in
     * counts as read or is read then as any other, or if those that were read are read a second time. Nor may one that couldn't be
     * read, or an edit that was found and not sent, wait for another month.
     */
    @Test func largeVideosAreReadAgainOnlyOnTheCharger() async throws {
        let here = try await Here()
        defer { here.done() }
        for day in 1 ... 3 {
            here.gallery.names["film \(day)"] = "\(day).MOV"
            here.gallery.take("film \(day)", Self.film(UInt8(30 * day)), day)
        }
        here.gallery.exact = false
        #expect(try await here.run().standing(.inHushOS).count == 3)
        here.later(days: 31)
        func read(charging: Bool) async throws -> [String] {
            here.phone.charging = charging
            here.gallery.asked = []
            do { _ = try await here.run() } catch is CancellationError {}
            return here.gallery.asked
        }
        here.gallery.whileRead = { here.phone.charging = false }
        #expect(try await read(charging: true) == ["film 1"])
        here.gallery.whileRead = { throw CancellationError() }
        #expect(try await read(charging: false) == [])
        #expect(try await read(charging: true) == ["film 2"])
        here.gallery.whileRead = {}
        #expect(try await read(charging: false) == [])
        #expect(try await read(charging: true) == ["film 2", "film 3"])
        #expect(try await read(charging: true) == [])
        #expect(here.server.begins.count == 3)
        here.gallery.broken = ["film 2"]
        var edit = Self.film(90)
        edit[5] &+= 1
        here.gallery.take("film 3", edit, 3)
        here.later(days: 31)
        here.waves = { _, _ in 0 }
        #expect(try await read(charging: true) == ["film 1", "film 3"])
        #expect(here.server.begins.count == 3)
        here.waves = { _, left in min(left, 3) }
        here.gallery.broken = []
        #expect(try await read(charging: false).contains("film 2"))
        #expect(try await here.landed("3 (edited).MOV", edit))
    }

    /*
     * Half of a large video is there when it is edited and keeps its size and date. Fails if the month's reading takes what was read as
     * it was begun for the video of today: the old one lands and the edit is called backed up. `broken`: that reading can't be done,
     * and the next one of any kind makes up for it.
     */
    @Test(arguments: [false, true]) func anEditOfAVideoThatIsPartlyThereIsFound(broken: Bool) async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.exact = false
        here.phone.charging = true
        _ = try await here.run()
        here.gallery.names["1"] = "1.MOV"
        let old = Self.film(71)
        here.gallery.take("1", old, 1)
        await #expect(throws: CancellationError.self) { try await here.run(rest: { throw CancellationError() }) }
        try await here.system.goesOn()
        #expect(here.routes.held.count == 1)
        // Only a part that is there already differs: those to come say nothing.
        var edit = old
        edit[5] &+= 1
        here.gallery.take("1", edit, 1)
        here.later(days: 31)
        if broken {
            here.gallery.broken = ["1"]
            here.gallery.opens = { _ in false }
            _ = try await here.run()
            #expect(here.routes.held.count == 1)
            here.gallery.opens = { _ in true }
            here.gallery.broken = []
            here.phone.charging = false
        }
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        #expect(try await here.landed(broken ? "1.MOV" : "1 (edited).MOV", edit))
    }

    /*
     * The same, and its last part is there as the month's reading of it fails, while another photo is still on its way. Fails if the
     * video lands then with what was read of it before, and that counts for the edit.
     */
    @Test func aVideoThatLandsLateDoesNotSpeakForTheEdit() async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.exact = false
        here.phone.charging = true
        _ = try await here.run()
        here.gallery.names["1"] = "1.MOV"
        var edit = Self.film(75)
        here.gallery.take("1", edit, 1)
        await #expect(throws: CancellationError.self) { try await here.run(rest: { throw CancellationError() }) }
        try await here.system.goesOn()
        edit[5] &+= 1
        here.gallery.take("1", edit, 1)
        here.gallery.take("photo", "a photo", 2)
        here.gallery.broken = ["1"]
        here.later(days: 31)
        // The photo is lost once, so its second try is on its way beside the video.
        here.system.losesOnly = [2]
        let rests = Mutex(0)
        _ = try await here.run(rest: {
            if rests.withLock({ $0 += 1; return $0 > 200 }) { throw URLError(.timedOut) }
            let system = here.system, video = try here.rows().first { $0.size > 1 << 20 }
            system.stuck = system.sent > 1 && video?.etags == nil ? Set(try here.rows().map(\.upload.id).filter { $0 != video?.upload.id }) : []
            try await system.goesOn()
        })
        #expect(try await here.files().map(\.name) == ["1.MOV", "photo.HEIC"])
        here.gallery.broken = []
        here.phone.charging = false
        #expect(try await here.run().standing(.inHushOS) == ["1", "photo"])
        #expect(try await here.landed("1 (edited).MOV", edit))
    }

    /* The first round is stopped once one of two large videos is there, and that one is edited before the next. Fails if the month begins only with the round's end: the edit would wait for another. */
    @Test func theMonthBeginsBeforeTheFirstLargeVideoGoes() async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.exact = false
        here.gallery.names = ["1": "1.MOV", "2": "2.MOV"]
        var edit = Self.film(77)
        here.gallery.take("1", Self.film(78), 1)
        here.gallery.take("2", edit, 2)
        await #expect(throws: CancellationError.self) {
            try await here.run(rest: { if here.finished.isEmpty { try await here.system.goesOn() } else { throw CancellationError() } })
        }
        #expect(try await here.files().map(\.name) == ["2.MOV"])
        edit[5] &+= 1
        here.gallery.take("2", edit, 2)
        here.later(days: 31)
        here.phone.charging = true
        #expect(try await here.run().standing(.inHushOS) == ["1", "2"])
        #expect(try await here.landed("2 (edited).MOV", edit))
    }

    /*
     * Two picked folders have one large video in common. Half of it is there when it can't be opened through the second any more.
     * Fails if a run of that one lets go of what the first has sent.
     */
    @Test(arguments: [false, true]) func aLargeVideoGoneFromOneFolderStaysOfTheOther(unmarked: Bool) async throws {
        let here = try await Here()
        defer { here.done() }
        let video = Self.film(79)
        here.gallery.names["1"] = "1.MOV"
        here.gallery.take("1", video, 1)
        await #expect(throws: CancellationError.self) { try await here.run(rest: { throw CancellationError() }) }
        try await here.system.goesOn()
        here.gallery.source = "another folder"
        (here.gallery.vanished, here.gallery.unmarked) = (["1"], unmarked)
        _ = try await here.run()
        #expect(here.routes.held.count == 1)
        here.gallery.source = "the phone"
        here.gallery.vanished = []
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        #expect(here.server.begins.count == 1)
        #expect(try await here.landed("1.MOV", video))
    }

    /* A large video is edited, and gone for a moment as the month's reading comes to it. Fails if the old mark speaks for the edit once it is back. */
    @Test func aLargeVideoThatComesBackIsRead() async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.exact = false
        here.gallery.names["1"] = "1.MOV"
        var edit = Self.film(80)
        here.gallery.take("1", edit, 1)
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        edit[5] &+= 1
        here.gallery.take("1", edit, 1)
        here.later(days: 31)
        here.phone.charging = true
        here.gallery.vanished = ["1"]
        _ = try await here.run()
        here.gallery.vanished = []
        here.phone.charging = false
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        #expect(try await here.landed("1 (edited).MOV", edit))
    }

    /* The month's reading finds other bytes, and then HushOS doesn't answer. Fails if the next run, on the battery, takes the edit for what was sent. */
    @Test func anEditFoundWithoutAnAnswerStaysDue() async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.exact = false
        here.gallery.names["1"] = "1.MOV"
        var edit = Self.film(76)
        here.gallery.take("1", edit, 1)
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        edit[5] &+= 1
        here.gallery.take("1", edit, 1)
        here.later(days: 31)
        here.phone.charging = true
        here.gallery.whileRead = { here.down = true }
        let ends = try await here.run().ends
        #expect(ends == .stopped(.later), "\(ends)")
        here.gallery.whileRead = {}
        here.down = false
        here.phone.charging = false
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        #expect(try await here.landed("1 (edited).MOV", edit))
    }

    /*
     * The app was closed over a wave of a large video, and somebody is let into the folder while the system sends it. Fails if the run
     * that finds it so gives the system another wave before the person was asked.
     */
    @Test func theWaveAfterOneFromBeforeWaitsForTheAnswerToo() async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.names["1"] = "1.MOV"
        here.gallery.take("1", Self.film(73), 1)
        await #expect(throws: CancellationError.self) { try await here.run(rest: { throw CancellationError() }) }
        here.system.whileSending = {
            here.system.whileSending = {}
            here.share()
        }
        guard case .asks = try await here.run().ends else { throw NoSuchPhoto() }
        #expect(here.system.puts.count == 3 && here.routes.held.count == 1)
    }

    /* A video whose length the library doesn't give is edited, and an older one that has the name of that edit still waits for its turn. Fails if two files get one name. */
    @Test func anEditLeavesAVideoThatWaitsItsName() async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.sizes = false
        here.gallery.names = ["1": "IMG.MOV", "2": "IMG (edited).MOV"]
        here.gallery.take("1", "a video", 2)
        _ = try await here.run()
        here.gallery.take("1", "an edit", 2)
        here.gallery.marks["1"] = "2"
        here.gallery.take("2", "another video", 1)
        #expect(try await here.run().standing(.inHushOS) == ["1", "2"])
        #expect(try await here.files().map(\.name) == ["IMG (edited 2).MOV", "IMG (edited).MOV", "IMG.MOV"])
    }

    /* Two short videos of the same bytes, whose length the library doesn't give. Fails if the run says at its end that the second still waits, or sends it, too. */
    @Test func aShortVideoTheLibraryHasTwiceIsSettledInOneRun() async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.sizes = false
        for id in ["1", "2"] {
            here.gallery.names[id] = "\(id).MOV"
            here.gallery.take(id, "a video", 1)
        }
        #expect(try await here.run().standing(.inHushOS) == ["1", "2"])
        #expect(here.server.begins.count == 1)
    }

    /* A large video was read, there was no room for it, and a photo is taken. Fails if the run reads all of it a second time to look at it again. */
    @Test func aLargeVideoThatCouldNotGoIsNotReadTwice() async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.names["1"] = "1.MOV"
        here.gallery.take("1", Self.film(74), 1)
        nonisolated(unsafe) var (tries, came) = (0, false)
        here.waves = { _, left in
            tries += 1
            return tries == 1 ? 0 : min(left, 3)
        }
        let ran = try await here.run(newer: {
            if tries != 1 || came { return false }
            came = true
            return true
        })
        #expect(ran.standing(.inHushOS) == ["1"] && came)
        #expect(here.gallery.asked == ["1"])
    }

    /* The library has one large video twice. Fails if it goes up twice, or if the second is said to wait once the first is there. */
    @Test func aLargeVideoTheLibraryHasTwiceGoesOnce() async throws {
        let here = try await Here()
        defer { here.done() }
        for id in ["1", "2"] {
            here.gallery.names[id] = "1.MOV"
            here.gallery.take(id, Self.film(14), 1)
        }
        #expect(try await here.run().standing(.inHushOS) == ["1", "2"])
        #expect(here.server.begins.count == 1)
    }

    /* The same, while a photo that was lost on its way is still stuck on its second. Fails if the video waits for that photo: its twin then isn't looked at again. */
    @Test func aLargeVideoTheLibraryHasTwiceWaitsForNoPhoto() async throws {
        let here = try await Here()
        defer { here.done() }
        for id in ["1", "2"] {
            here.gallery.names[id] = "1.MOV"
            here.gallery.take(id, Self.film(14), 1)
        }
        here.gallery.take("photo", "a photo", 2)
        here.system.losesOnly = [1]
        let rests = Mutex(0)
        let ran = try await here.run(rest: {
            if rests.withLock({ $0 += 1; return $0 > 200 }) { throw URLError(.timedOut) }
            let system = here.system, on = Set(await system.carried()!.keys)
            if system.sent == 1 {
                // The photo is the one of a single part.
                system.stuck = on.filter { (try? FileManager.default.contentsOfDirectory(atPath: system.directory(for: $0).path).count) == 1 }
                #expect(system.stuck.count == 1 && on.count == 2)
            } else if on == system.stuck { system.stuck = [] }
            try await system.goesOn()
        })
        #expect(ran.standing(.inHushOS) == ["1", "2", "photo"])
        #expect(here.server.begins.count == 3)
    }

    /* Somebody is let into the folder while a large video is sent. Fails if more than the wave under way goes before the person was asked, or if what is there is given up. */
    @Test func aLargeVideoWaitsOnceOthersCanOpenTheFolder() async throws {
        let here = try await Here()
        defer { here.done() }
        let video = Self.film(15)
        here.gallery.names["1"] = "1.MOV"
        here.gallery.take("1", video, 1)
        here.system.whileSending = {
            here.system.whileSending = {}
            here.share()
        }
        guard case .asks(let question?) = try await here.run().ends else { throw NoSuchPhoto() }
        #expect(here.system.puts.count == 3 && here.routes.held.count == 1)
        #expect(try await here.vault.answerBackup(question) == .saved)
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        #expect(here.server.begins.count == 1 && Set(here.system.puts).count == here.system.puts.count)
        #expect(try await here.landed("1.MOV", video))
    }

    /* There is room for its own parts, and not for those that only hide how long it is. Fails if it is begun: it holds room at the server, and no part of it goes. */
    @Test func theFirstLookForRoomCountsEveryPart() async throws {
        let here = try await Here()
        defer { here.done() }
        let video = Data(repeating: 9, count: 72 << 20)
        here.gallery.names["1"] = "1.MOV"
        here.gallery.take("1", video, 1)
        here.waves = { backupWave(free: $0, left: $1) }
        try #require(contentLayout(suite: contentSuite(), plaintextSize: UInt64(video.count), thumbnailBytes: 900).chunkCount == 10)
        here.phone.room = 176 << 20
        let small: @Sendable (URL, String, String?) async -> Data? = { _, _, _ in Data(count: 900) }
        #expect(try await here.made(thumbnail: small).run { here.gallery.listed() }?.standing(.noRoom) == ["1"])
        #expect(here.server.begins.isEmpty)
        here.phone.room = 190 << 20
        #expect(try await here.made(thumbnail: small).run { here.gallery.listed() }?.standing(.inHushOS) == ["1"])
    }

    /* The server kept it no longer. Fails if the video waits for ever for the rest of it, or lands without its beginning. */
    @Test(arguments: ["gone", "expired", "conflict"]) func aLargeVideoTheServerGaveUpGoesFromItsBeginning(says: String) async throws {
        let here = try await Here()
        defer { here.done() }
        let video = Self.film(3)
        here.gallery.names["1"] = "1.MOV"
        here.gallery.take("1", video, 1)
        await #expect(throws: CancellationError.self) { try await here.run(rest: { throw CancellationError() }) }
        try await here.system.goesOn()
        let inner = here.server.intercept
        if says == "gone" { _ = await here.vault.dropBackup(try #require(try here.rows().first).upload) } else {
            here.server.intercept = { method, path, body in
                guard method == "GET", path.last == "parts" else { return try inner?(method, path, body) }
                here.server.intercept = inner
                return (409, ["code": says, "message": "This upload takes no more."])
            }
        }
        _ = try await here.run()
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        #expect(try await here.landed("1.MOV", video))
        #expect(here.server.begins.count == 2)
    }

    /* Fails if photos wait behind a large video: the older ones, or one that is taken while it is sent; or if its waves stop for good then. */
    @Test func aLargeVideoHoldsUpNoPhoto() async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.names["film"] = "film.MOV"
        here.gallery.take("film", Self.film(4), 60)
        for day in 1 ... 55 { here.gallery.take("\(day)", "photo \(day)", day) }
        let steps = Steps()
        let made = try await here.made().run({ here.gallery.listed() }, newer: {
            guard here.gallery.photos["new"] == nil, here.system.puts.count == 55 + 3 else { return false }
            here.gallery.take("new", "just taken", 61)
            return true
        }, told: { steps.add($0) })
        #expect(try #require(made).standing(.inHushOS) == Set(here.gallery.photos.keys))
        let uploads = here.system.puts.map { String($0.prefix { $0 != "/" }) }
        let film = try #require(uploads.last), new = try #require(uploads.lastIndex { $0 != film })
        #expect(uploads.firstIndex(of: film) == 55 && (58 ... 61).contains(new))
        #expect(here.server.begins.count == 57 && Set(here.system.puts).count == here.system.puts.count)
    }

    /* Half of a video is there as a newer one is taken. Fails if that one is begun before the first is whole: neither might get there in time. */
    @Test func aLargeVideoThatIsBegunGoesFirst() async throws {
        let here = try await Here()
        defer { here.done() }
        for (id, day) in [("1", 1), ("2", 2)] {
            here.gallery.names[id] = "\(id).MOV"
            here.gallery.take(id, Self.film(UInt8(day) * 40), day)
            if id == "1" {
                await #expect(throws: CancellationError.self) { try await here.run(rest: { throw CancellationError() }) }
                try await here.system.goesOn()
            }
        }
        #expect(try await here.run().standing(.inHushOS) == ["1", "2"])
        let uploads = here.system.puts.map { String($0.prefix { $0 != "/" }) }
        #expect(uploads == uploads.filter { $0 == uploads[0] } + uploads.filter { $0 != uploads[0] })
        #expect(here.system.mostParts == 3)
    }

    /*
     * The phone has no room for a wave, first for none and then for no more. Fails if it is begun all the same, if what is there
     * already is given up, or if it isn't gone on with once there is room. By the core's own rule for how many go at once.
     */
    @Test func aLargeVideoWaitsForRoom() async throws {
        let here = try await Here()
        defer { here.done() }
        let video = Self.film(5)
        here.gallery.names["1"] = "1.MOV"
        here.gallery.take("1", video, 1)
        here.waves = { backupWave(free: $0, left: $1) }
        here.phone.room = 160 << 20
        #expect(try await here.run().standing(.noRoom) == ["1"])
        #expect(here.server.begins.isEmpty && here.gallery.opened <= 1)
        here.waves = { free, left in free < 200 << 20 ? 0 : min(left, 3) }
        here.phone.room = 300 << 20
        here.system.whileSending = { here.phone.room = 100 << 20 }
        #expect(try await here.run().standing(.noRoom) == ["1"])
        #expect(here.system.puts.count == 3 && here.routes.held.count == 1)
        here.system.whileSending = {}
        here.phone.room = nil
        // Of a wave the app was closed over as it was sealed.
        let sealed = here.system.directory(for: try #require(try here.rows().first).upload.id)
        try FileManager.default.createDirectory(at: sealed, withIntermediateDirectories: true)
        try Data("a part".utf8).write(to: sealed.appendingPathComponent("part-80"))
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        #expect(try await here.landed("1.MOV", video))
        #expect(Set(here.system.puts).count == here.system.puts.count && here.server.begins.count == 1)
        #expect(here.system.mostParts <= 3, "parts nobody sends stay on the phone")
    }

    /*
     * The system loses a wave, and once says of the last one again what it said before. Fails if more than the lost parts go again, if other
     * bytes go for them (one key and nonce twice: the small picture is another each time it is made), or if parts are put together wrongly.
     */
    @Test func aLostWaveIsSealedAsItWas() async throws {
        let here = try await Here()
        defer { here.done() }
        let video = Self.film(6)
        here.gallery.names["1"] = "1.MOV"
        here.gallery.take("1", video, 1)
        let picture: @Sendable (URL, String, String?) async -> Data? = { _, _, _ in try? randomBytes(length: 900) }
        await #expect(throws: CancellationError.self) { _ = try await here.made(thumbnail: picture, rest: { throw CancellationError() }).run { here.gallery.listed() } }
        try await here.system.goesOn()
        // The app is stopped after it noted the first wave, and before the system forgot it.
        await #expect(throws: CancellationError.self) { _ = try await here.made().run { throw CancellationError() } }
        let id = try #require(try here.rows().first).upload.id
        #expect(try here.rows().first?.large?.etags.count == 3)
        here.system.says(id, .sent(["etag 1", "etag 2", "etag 3"]))
        var before: [String: Data] = [:]
        // The last one, with the small picture.
        here.system.losesOnly = [3]
        here.system.whileSending = { if here.system.sent == 3 { before = here.server.stored } }
        let ran = try await here.made(thumbnail: picture).run { here.gallery.listed() }
        #expect(ran?.standing(.inHushOS) == ["1"])
        #expect(!before.isEmpty && before.allSatisfy { here.server.stored[$0.key] == $0.value })
        let parts = Set(here.system.puts).count
        #expect(parts > 6 && here.system.puts.count == parts + parts - 6)
        #expect(try await here.landed("1.MOV", video))
    }

    /*
     * Of a wave the system loses, only the parts that aren't at the store are read, sealed and sent again, before what comes
     * after them.
     */
    @Test(arguments: [true, false]) func ofALostWaveOnlyWhatIsMissingGoesAgain(opens: Bool) async throws {
        let here = try await Here()
        defer { here.done() }
        let video = Self.film(8)
        here.gallery.names["1"] = "1.MOV"
        here.gallery.take("1", video, 1)
        here.gallery.opens = { $0 == 1 || opens }
        (here.system.losesOnly, here.system.keeps) = ([2], [4, 6])
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        #expect(here.system.puts.map { String($0.drop { $0 != "/" }) } == ["/1", "/2", "/3", "/4", "/5", "/6", "/5", "/7", "/8", "/9"])
        #expect(here.server.begins.count == 1 && here.system.mostParts == 3)
        #expect(try await here.landed("1.MOV", video))
    }

    /* Of such a wave, and the run is stopped before the missing part has gone again. Fails if the parts behind it go again, too. */
    @Test func whatIsThereBehindAGapOutlivesTheRun() async throws {
        let here = try await Here()
        defer { here.done() }
        let video = Self.film(10), rests = Mutex(0)
        here.gallery.names["1"] = "1.MOV"
        here.gallery.take("1", video, 1)
        (here.system.losesOnly, here.system.keeps) = ([2], [4, 6])
        await #expect(throws: CancellationError.self) {
            try await here.run(rest: {
                if rests.withLock({ $0 += 1; return $0 }) == 3 { throw CancellationError() }
                try await here.system.goesOn()
            })
        }
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        let parts = here.system.puts.map { String($0.drop { $0 != "/" }) }
        #expect(parts.sorted() == ["/1", "/2", "/3", "/4", "/5", "/5", "/6", "/7", "/8", "/9"])
        #expect(try await here.landed("1.MOV", video))
    }

    /* A video Photos leaves out of one listing goes on where it was, and so does a yes to "Back up anyway". */
    @Test func whatCantBeListedForAMomentKeepsWhatIsThere() async throws {
        let here = try await Here()
        defer { here.done() }
        let video = Self.film(9), asked = AskedPhoto(photo: PhotoRef(id: "2"), print: "its bytes"), at = PhotoTarget(space: here.place.space, folder: here.place.folder, open: false)
        here.gallery.names["1"] = "1.MOV"
        here.gallery.take("1", video, 1)
        await #expect(throws: CancellationError.self) { try await here.run(rest: { throw CancellationError() }) }
        try await here.system.goesOn()
        let list = try await PhotoList.open(for: here.vault, key: here.key)
        _ = try list.mayBeThere([asked], clear: [], at: at, of: "the phone")
        let its = here.gallery.photos.removeValue(forKey: "1")
        here.gallery.unnamed = ["1", "2"]
        #expect(try await here.run().ends == .through)
        #expect(try list.asked(at: at, of: ["the phone"]) == [asked])
        #expect(try list.seen(at: at, of: "the phone")?.says() == .partly(done: 0, photos: 1), "a question waits")
        // Nor what was asked of the video beside a picture, or answered, or held back for it.
        let film = AskedPhoto(photo: PhotoRef(id: "2", role: PhotoRef.video), print: "its video's bytes")
        _ = try list.mayBeThere([film], clear: [], at: at, of: "the phone")
        try list.anyway([film], at: at)
        var held = HeldPhoto(era: "", source: "the phone", files: [], unread: false)
        held.anyway = true
        try list.holdBack("2", at: at, held)
        #expect(try await here.run().ends == .through)
        #expect(try list.mirror.photosAsked(at: at, of: "the phone")[film] == true, "the yes to the video")
        #expect(try list.held("2", at: at) == held, "the yes to the two together")
        try list.notAsked([film.photo], at: at)
        try list.notHeld("2", at: at)
        // An original it may have, or not, isn't counted.
        try list.keepOlder(Its.names(of: "3"), off: false, at: at)
        here.gallery.unnamed = ["1"] + Its.names(of: "3").map(\.id)
        #expect(try await here.run().ends == .through)
        #expect(try list.seen(at: at, of: "the phone")?.says() == .checking(done: 0, photos: 1), "one that has to be compared")
        try list.notOlder(Its.names(of: "3"), at: at)
        _ = try list.mayBeThere([asked], clear: [], at: at, of: "the phone")
        (here.gallery.photos["1"], here.gallery.unnamed) = (its, [])
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        #expect(try list.asked(at: at, of: ["the phone"]).isEmpty, "gone from the phone")
        #expect(here.server.begins.count == 1 && Set(here.system.puts).count == here.system.puts.count)
        #expect(try await here.landed("1.MOV", video))
    }

    /*
     * Photos whose begin got no answer are let go of at the server by the next run, and go up under new ids; `off`: the
     * person turned backup off before it.
     */
    @Test(arguments: [false, true]) func photosBegunUnheardHoldNoRoom(off: Bool) async throws {
        let here = try await Here(chosen: false)
        defer { here.done() }
        for day in 1 ... 3 { here.gallery.take("\(day)", "photo \(day)", day) }
        #expect(try await here.desk.choose(BackupChoice(), at: here.place, answering: nil, fromToday: false) == .saved)
        here.routes.loses = { $0 == "begin-batch" }
        #expect(try await here.run().ends == .stopped(.later))
        let held = Set(here.routes.held.keys)
        #expect(held.count == 3)
        here.routes.loses = { _ in false }
        if off {
            try await here.desk.turnOff {}
            #expect(try await !here.desk.pass())
        } else {
            #expect(try await here.run().standing(.inHushOS).count == 3)
            #expect(here.system.puts.allSatisfy { put in !held.contains(String(put.prefix { $0 != "/" })) })
        }
        #expect(here.routes.held.isEmpty)
        let count = here.routes.count("begin-batch")
        _ = try await here.desk.pass()
        #expect(here.routes.count("begin-batch") == count, "nothing is left to ask about")
    }

    /*
     * The app was ended after the server had begun a photo and before it was on the list, and the next run's question about it
     * gets no answer. Fails if the photos that run begins are taken for the answer, and nobody lets go of the first any more.
     */
    @Test func whatIsListedSaysNothingOfAnEarlierRun() async throws {
        let here = try await Here(), down = Mutex(true)
        nonisolated(unsafe) let list = try await PhotoList.open(for: here.vault, key: here.key)
        defer { here.done() }
        here.gallery.take("1", "photo 1", 1)
        let file = AppGroup.temporary.appendingPathComponent("never listed \(UUID().uuidString)")
        try Data("never listed".utf8).write(to: file)
        defer { try? FileManager.default.removeItem(at: file) }
        _ = try await here.vault.beginBackup(in: here.place, audience: [], [BackupFile(source: .file(file), name: "0.HEIC", mime: "image/heic")],
                                             notes: BackupNotes(asked: { try list.ask($0) }, answered: { try list.answered($0) }), asking: {})
        let held = Set(here.routes.held.keys)
        #expect(try held.count == 1 && list.asks().count == 1 && here.rows().isEmpty)
        here.routes.instead = { step, _ in step == "begin-batch" && down.withLock { $0 } ? (503, ["message": "Down."]) : nil }
        here.gallery.whileRead = { down.withLock { $0 = false } }
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        #expect(Set(here.routes.held.keys) == held)
        _ = try await here.run()
        #expect(here.routes.held.isEmpty)
    }

    /* The store can't say whether it let go of what it began. Fails if no other pass comes by itself, or if the next doesn't ask again; `off`: backup is turned off by then. */
    @Test(arguments: [false, true]) func whatIsNotSettledBringsAnotherPass(off: Bool) async throws {
        let here = try await Here(chosen: false)
        defer { here.done() }
        here.gallery.take("1", "photo 1", 1)
        #expect(try await here.desk.choose(BackupChoice(), at: here.place, answering: nil, fromToday: false) == .saved)
        here.routes.loses = { $0 == "begin-batch" }
        #expect(try await here.desk.pass())
        here.routes.loses = { _ in false }
        let begun = Set(here.routes.asked.filter { $0.step == "begin-batch" }.flatMap { $0.body["files"] as? [[String: Any]] ?? [] }.compactMap { $0["versionId"] as? String })
        here.routes.refuses = { begun.contains($0) ? "unavailable" : nil }
        if off { try await here.desk.turnOff {} }
        #expect(try await here.desk.pass(), "the server still holds it")
        #expect(here.system.sent == (off ? 0 : 1) && here.routes.held.count == 1)
        here.routes.refuses = { _ in nil }
        #expect(try await !here.desk.pass())
        #expect(here.routes.held.isEmpty)
    }

    /* The copy a photo is sent from has no name on the disk once its small picture is made. */
    @Test func aCopyHasNoNameOnceItWasLookedAt() async throws {
        let here = try await Here()
        defer { here.done() }
        for day in 1 ... 3 { here.gallery.take("\(day)", "photo \(day)", day) }
        here.gallery.videos["3"] = try Self.video("3")
        func named() -> [String] {
            ((try? FileManager.default.contentsOfDirectory(atPath: AppGroup.temporary.path)) ?? []).filter { $0.hasPrefix("copy-") }
                .flatMap { (try? FileManager.default.contentsOfDirectory(atPath: AppGroup.temporary.appendingPathComponent($0).path)) ?? [] }
        }
        nonisolated(unsafe) var left: [String] = [], asked = 0
        here.routes.instead = { _, _ in (asked, left) = (asked + 1, left + named()); return nil }
        here.system.whileWaited = { left += named() }
        #expect(try await here.run().standing(.inHushOS).count == 3)
        #expect(asked > 0 && left.isEmpty)
    }

    /* The disk won't say what the system has. Fails if a photo on its way is taken for lost, and given up at the server. */
    @Test func aCarrierThatCantSayLosesNothing() async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.take("1", "photo 1", 1)
        here.system.whileSending = { throw CancellationError() }
        await #expect(throws: (any Error).self) { try await here.run() }
        here.system.whileSending = {}
        let list = try await PhotoList.open(for: here.vault, key: here.key)
        let before = try list.waiting().map(\.upload.id)
        here.system.silent = true
        #expect(try await here.run().ends == .stopped(.later))
        #expect(try list.waiting().map(\.upload.id) == before && before.count == 1)
        here.system.silent = false
        for id in before { here.system.says(id, .lost([:])) }
        #expect(try await here.run().standing(.inHushOS) == ["1"])
    }

    /* The system loses every wave. Fails if the run goes on for ever, or gives up what is there. */
    @Test func aStoreThatTakesNothingEndsTheRun() async throws {
        let here = try await Here()
        defer { here.done() }
        here.gallery.names["1"] = "1.MOV"
        here.gallery.take("1", Self.film(7), 1)
        here.system.loses = true
        #expect(try await here.run().ends == .stopped(.later))
        #expect(here.server.begins.count == 1 && here.routes.held.count == 1)
        here.system.loses = false
        #expect(try await here.run().standing(.inHushOS) == ["1"])
        #expect(here.server.begins.count == 1)
    }

    /* Fails if a part is cut in another place where the library gives no file, or if a video that is shorter by now is taken for one that can't be read. */
    @Test func partsAreCutAlikeWithAndWithoutAFile() async throws {
        let gallery = Gallery(), video = Self.film(8), photo = PhotoRef(id: "1")
        gallery.take("1", video, 1)
        for range in [0 ..< 1, 0 ..< 9, 2 ..< 5, 7 ..< 9, 8 ..< 9] {
            for file in [true, false] {
                gallery.opens = { _ in file }
                let parts = Mutex<[Int: Data]>([:])
                try await PhotoParts.read(photo, of: gallery, range, size: UInt64(video.count), asking: {}) { at, bytes in parts.withLock { $0[at] = bytes } }
                #expect(parts.withLock { $0 } == Dictionary(uniqueKeysWithValues: range.map { ($0, video[($0 << 23) ..< min(($0 + 1) << 23, video.count)]) }))
            }
        }
        struct Full: Error {}
        for file in [true, false] {
            gallery.opens = { _ in file }
            // What stops the last of them, as a full disk, is heard: else a wave goes with a part missing.
            for range in [2 ..< 4, 7 ..< 9] {
                await #expect(throws: Full.self) { try await PhotoParts.read(photo, of: gallery, range, size: UInt64(video.count), asking: {}) { at, _ in if at == range.upperBound - 1 { throw Full() } } }
            }
            // It goes on behind the end it was found to have, by a byte or a whole part.
            for size in [video.count - 1, 64 << 20, 57 << 20] {
                let last = (size - 1) >> 23
                await #expect(throws: SourceChanged.self) {
                    try await PhotoParts.read(photo, of: gallery, last - 1 ..< last + 1, size: UInt64(size), asking: {}) { at, _ in if at == last { Issue.record("handed over") } }
                }
            }
        }
        gallery.take("1", video.prefix(20 << 20), 1)
        for file in [true, false] {
            gallery.opens = { _ in file }
            let parts = Mutex<[Int: Int]>([:])
            try await PhotoParts.read(photo, of: gallery, 1 ..< 3, size: UInt64(video.count), asking: {}) { at, bytes in parts.withLock { $0[at] = bytes.count } }
            #expect(parts.withLock { $0 } == [1: 8 << 20, 2: 4 << 20])
        }
    }
}
}

extension BackupRan {
    fileprivate func standing(_ stands: BackupStands) -> Set<String> { Set(photos.filter { $0.value == stands }.keys.map(\.id)) }
    fileprivate func heldBack(_ unread: Bool = false) -> Set<String> {
        Set(photos.filter {
            switch $0.value {
            case .placeInVideo: !unread
            case .placeUnread: unread
            default: false
            }
        }.keys.map(\.id))
    }
}

extension Vault {
    fileprivate func quick() { backupPause = { _ in } }
    fileprivate func pauses(_ meanwhile: @escaping @Sendable () async throws -> Void) { backupPause = { _ in try await meanwhile() } }
}

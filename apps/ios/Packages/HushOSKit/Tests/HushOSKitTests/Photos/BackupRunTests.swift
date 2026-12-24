import Foundation
import HushOSCore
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
        func now() -> BackupNow { state }
    }

    private final class Gallery: PhotoLibrary, @unchecked Sendable {
        var photos: [String: (bytes: Data, day: Int)] = [:]
        var broken: Set<String> = []
        var reads = 0
        var era: String { "library-1" }
        var exact: Bool { true }
        func whole() async -> Bool { true }
        func mark(of photo: PhotoRef) async -> String? { photos[photo.id] == nil ? nil : "1" }
        func read(_ photo: PhotoRef, into take: @escaping @Sendable (Data) throws -> Void) async throws {
            if broken.contains(photo.id) { throw URLError(.notConnectedToInternet) }
            guard let bytes = photos[photo.id]?.bytes else { throw NoSuchPhoto() }
            reads += 1
            try take(bytes)
        }
        /* `day`: when it was taken, the newest having the highest. */
        func take(_ id: String, _ bytes: Data, _ day: Int) { photos[id] = (bytes, day) }
        func take(_ id: String, _ text: String, _ day: Int) { take(id, Data(text.utf8), day) }
        func listed() -> [PickedPhoto] {
            photos.map { id, its in
                PickedPhoto(photo: PhotoRef(id: id), name: "\(id).HEIC", mime: "image/heic", size: UInt64(its.bytes.count), modified: Date(timeIntervalSince1970: Double(1_700_000_000 + its.day * 86_400)))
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
        var loses = false
        /* The first sent is 1. */
        var losesOnly: Set<Int> = []
        var whileGiven: () -> Void = {}
        var whileSending: () throws -> Void = {}

        init(_ api: DriveAPI) { self.api = api }
        deinit { try? FileManager.default.removeItem(at: root) }

        func directory(for uploadId: String) -> URL { root.appendingPathComponent(uploadId) }
        func carry(_ uploadId: String, in space: String, urls: [Int: String], mobileData: Bool) async throws {
            whileGiven()
            try Task.checkCancellation()
            lock.withLock {
                given.append((uploadId, urls))
                states[uploadId] = .going
                overMobile.insert(mobileData)
                most = max(most, given.count)
            }
        }
        func carried() async -> [String: BackupCarried] { lock.withLock { states } }
        func forget(_ uploadId: String) async {
            lock.withLock {
                states[uploadId] = nil
                given.removeAll { $0.id == uploadId }
            }
            try? FileManager.default.removeItem(at: directory(for: uploadId))
        }

        /* Sends up to so many. */
        func goesOn(_ count: Int = 50) async throws {
            for _ in 0 ..< count {
                guard let next = lock.withLock({ given.isEmpty ? nil : given.removeFirst() }) else { return }
                try whileSending()
                var etags: [String] = []
                for part in next.urls.keys.sorted() {
                    let url = try #require(next.urls[part].flatMap(URL.init(string:)))
                    etags.append(try await api.putPart(url, data: try Data(contentsOf: directory(for: next.id).appendingPathComponent("part-\(part)"))))
                }
                lock.withLock {
                    sent += 1
                    states[next.id] = loses || losesOnly.contains(sent) ? .lost : .sent(etags)
                }
            }
        }
        var files: [String] { ((try? FileManager.default.contentsOfDirectory(atPath: root.path)) ?? []) }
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
        private let key: Data
        private(set) var vault: Vault!
        private var seq = 100
        var down = false
        private let began = Date(timeIntervalSince1970: 1_800_000_000)
        private lazy var clock = began

        var server: FakeDrive { account.feed.drive }
        var place: BackupPlace { BackupPlace(space: server.workspace, folder: server.a) }

        init() async throws {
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
            #expect(try await vault.chooseBackup(name: "Phone") { $0 = [place] } == .saved)
        }

        private func answer(_ method: String, _ path: [String], _ body: [String: Any]) throws -> (Int, Any)? {
            if down, path.contains("changes") { return (503, ["message": "Down."]) }
            if path.suffix(2) == ["copies", "check"] {
                return (200, ["results": (body["items"] as? [[String: String]] ?? []).map { ["id": $0["id"]!, "state": server.nodes[$0["id"]!] == nil ? "gone" : "there", "placed": true] as [String: Any] }])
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
        func changed(_ id: String) { seq += 1; account.feed.show(id, at: seq) }

        /* The app as its next launch finds this phone: what is on disk. */
        func launch() async throws {
            let configuration = URLSessionConfiguration.ephemeral
            configuration.protocolClasses = [PhotoFinderTests.Store.self]
            vault = Vault(api: DriveAPI(session: server.session, configuration: configuration), session: server.session, account: CopyEpoch())
            await vault.adopt(workspace: WorkspaceView(workspaceId: server.workspace, changeSeq: nil, grant: nil, root: server.nodes[server.root]), key: server.workspaceKey)
            await vault.adopt(identity: server.identity)
            await vault.adopt(signers: try server.ownerTrusts())
            await vault.adopt(accountKey: account.root)
            await vault.useMirror(try #require(Mirror(url: file)), page: 100)
            await vault.backUp(as: BackupRecordTests.phone)
            await vault.quick()
            #expect(await vault.buildCatalogue())
        }

        func made(at place: BackupPlace? = nil, rest: (@Sendable () async throws -> Void)? = nil) -> BackupRun {
            BackupRun(vault, gallery, to: place ?? self.place, phone: phone, carrier: system, key: key, now: { [self] in clock }, rest: rest ?? { [self] in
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
        func share() {
            served.share(server.a, with: account.maya, id: "33333333-0000-4000-8000-000000000001")
            routes.audiences[server.a] = ["person:\(account.maya)"]
        }
        func done() {
            OwedWritesTests().done()
            #expect(system.files.isEmpty, "parts left on the phone")
        }
        func mirror() throws -> Mirror { try #require(Mirror(url: file)) }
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
        #expect(here.system.overMobile == [false])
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
        #expect(await here.system.carried().isEmpty, "what is sent takes up room on the phone")
        #expect(try await here.there().isEmpty)
        here.system.whileSending = {}
        try await here.launch()
        guard case .asks(let question?) = try await here.run().ends else { Issue.record("nor on another day"); return }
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
        func add(_ stands: [PhotoRef: BackupStands]) { if stands.values.contains(.compares) { whileComparing.append(stands[PhotoRef(id: "new")]) } }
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
        // No answer yet as they are let go of: they are asked about again.
        here.routes.instead = { step, _ in step == "abort" ? (503, ["message": "Down."]) : nil }
        _ = try await here.run(at: other)
        #expect(try here.mirror().photosWaiting().count == 2)
        here.routes.instead = { _, _ in nil }
        #expect(try await here.run(at: other).standing(.inHushOS) == ["1", "2"])
        #expect(try await here.there().isEmpty && here.routes.held.isEmpty)
    }
}
}

extension BackupRan {
    fileprivate func standing(_ stands: BackupStands) -> Set<String> { Set(photos.filter { $0.value == stands }.keys.map(\.id)) }
}

extension Vault {
    fileprivate func quick() { backupPause = { _ in } }
}

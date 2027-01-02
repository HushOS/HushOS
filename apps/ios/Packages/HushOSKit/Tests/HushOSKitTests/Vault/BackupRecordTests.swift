import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

/*
 * The `backup` record as a phone uses it (Vault+Backup.swift): what the core can't see to by itself (docs/photos-design.md
 * 3.3). Each of these going wrong sends photos where somebody can open them whom nobody said yes to, or has a phone ask for
 * ever. The core's own answers are held to `backup-record-cases.json`.
 */
extension OnFakeDrive {
@Suite struct BackupRecordTests {
    static let phone = "11111111-0000-4000-8000-000000000001"
    static let tablet = "11111111-0000-4000-8000-000000000002"
    static let erik = "22222222-0000-4000-8000-000000000001"

    /* The server's side: the record, compare-and-set, and what each folder is shared with. */
    final class Served: @unchecked Sendable {
        let drive: FakeDrive
        private let lock = NSLock()
        private var row: (version: Int, envelope: String)?
        private var sharesOf: [String: [[String: Any]]] = [:]
        private var linksOf: [String: [[String: Any]]] = [:]
        private var gets = 0
        private var writes = 0
        /* Runs as the record's nth read, or write, arrives. */
        var onGet: ((Int) throws -> Void)?
        var onPut: ((Int) throws -> Void)?
        /* Every read of the record is refused with this. */
        var recordDown: Int?
        /* Which of a folder's two lists gets no answer: "shares" or "links". */
        var sharingDown: String?

        init(_ drive: FakeDrive) {
            self.drive = drive
            drive.intercept = { [self] method, parts, body in try answer(method, parts, body) }
        }

        var reads: Int { lock.withLock { gets } }
        var puts: Int { lock.withLock { writes } }

        func share(_ folder: String, with person: String, id: String, email: String = "maya@example.com") {
            lock.withLock {
                sharesOf[folder, default: []].append(["id": id, "role": "viewer", "keyEpoch": 1, "createdAt": "2026-12-01T00:00:00.000Z",
                                                      "grantee": ["id": person, "name": "Somebody", "email": email]])
            }
        }
        func link(_ folder: String, id: String, expiresAt: String? = nil) {
            lock.withLock {
                linksOf[folder, default: []].append(["id": id, "keyEpoch": 1, "hasPassword": false, "useCount": 0, "createdAt": "2026-12-01T00:00:00.000Z",
                                                     "expiresAt": expiresAt as Any? ?? NSNull()])
            }
        }
        func end(_ id: String) { lock.withLock { for folder in sharesOf.keys { sharesOf[folder]?.removeAll { $0["id"] as? String == id } } } }

        private func answer(_ method: String, _ parts: [String], _ body: [String: Any]) throws -> (Int, Any)? {
            if parts.suffix(2) == ["documents", "backup"] { return try method == "GET" ? get() : put(body) }
            guard method == "GET", parts.count == 5, parts[2] == "nodes", let kind = parts.last, kind == "shares" || kind == "links" else { return nil }
            if sharingDown == kind { return (503, ["message": "Down."]) }
            return lock.withLock { (200, [kind: (kind == "shares" ? sharesOf : linksOf)[parts[3]] ?? []]) }
        }
        private func get() throws -> (Int, Any) {
            let nth = lock.withLock { gets += 1; return gets }
            try onGet?(nth)
            if let recordDown { return (recordDown, ["message": "Down."]) }
            return lock.withLock { (200, ["document": row.map(view) ?? NSNull()]) }
        }
        private func put(_ body: [String: Any]) throws -> (Int, Any) {
            let nth = lock.withLock { writes += 1; return writes }
            try onPut?(nth)
            return lock.withLock {
                guard body["version"] as? Int == row?.version ?? 0, let envelope = body["envelope"] as? String else {
                    return (409, ["code": "stale", "message": "Changed.", "data": ["document": row.map(view) ?? NSNull()]])
                }
                let next = (version: (row?.version ?? 0) + 1, envelope: envelope)
                row = next
                return (200, ["document": view(next)])
            }
        }
        private func view(_ row: (version: Int, envelope: String)) -> Any { ["kind": "backup", "version": row.version, "envelope": row.envelope, "updatedAt": ""] }

        // As another device, or the server itself, leaves it.

        var stored: (version: Int, envelope: String)? {
            get { lock.withLock { row } }
            set { lock.withLock { row = newValue } }
        }
        private func context(_ version: Int) -> DocumentContext { DocumentContext(workspaceId: drive.workspace, kind: "backup", version: UInt64(version)) }
        func text() throws -> String? {
            try stored.map { try documentOpen(ctx: context($0.version), workspaceKey: drive.workspaceKey, envelope: try base64urlDecode(value: $0.envelope)) }
        }
        func record() throws -> [String: Any] {
            let text = try #require(try text())
            return try #require(try JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any])
        }
        func store(_ text: String, version: Int? = nil) throws {
            let version = version ?? (stored?.version ?? 0) + 1
            stored = (version, base64urlEncode(bytes: try documentSeal(ctx: context(version), workspaceKey: drive.workspaceKey, json: text)))
        }
        func reading(by device: String = BackupRecordTests.tablet) throws -> BackupReading {
            backupRecordRead(row: try stored.map { .served(version: UInt64($0.version), document: try text(), age: nil) } ?? .missing, mark: nil, me: device)
        }
        /* What another device of the account writes over the record as it is. */
        func elsewhere(_ device: String = BackupRecordTests.tablet, _ changes: (BackupAsked) -> [BackupChange]) throws {
            let reading = try reading(by: device)
            let write = try reading.change(changes: changes(reading.asked()))
            #expect(!write.applied.contains(false))
            try store(try #require(write.document))
        }
        /* Whom the record has a yes for at `folder`, and on which shares. */
        func yeses(at folder: String) throws -> [String: [String]] {
            let folders = try record()["folders"] as? [[String: Any]] ?? []
            let yes = folders.first { $0["folder"] as? String == folder }?["yes"] as? [[String: Any]] ?? []
            return Dictionary(uniqueKeysWithValues: yes.map { ($0["who"] as? String ?? "", $0["seen"] as? [String] ?? []) })
        }
    }

    struct Phone {
        let account: OwedWritesTests.Account
        let served: Served
        var vault: Vault { account.vault }
        var drive: FakeDrive { account.feed.drive }
        func place(_ folder: String) -> BackupPlace { BackupPlace(space: drive.workspace, folder: folder) }
        var summer: BackupPlace { place(drive.a) }
        var maya: String { "person:\(account.maya)" }

        /* Whom the account's own sealed list has folder A shared with. */
        func noted(_ people: [String]) throws {
            var document = try account.contacts.document(root: account.root)
            document["sharing"] = ["shares": [drive.a: people], "links": [String: Any]()]
            try account.contacts.replace(document, root: account.root)
        }
        func decision(_ into: String? = nil) async throws -> BackupDecision? {
            let spot = BackupSpot(place: summer, into: into)
            return try await vault.backupCheck([spot]).decisions[spot]
        }
        func question() async throws -> BackupQuestion? { try await vault.backupCheck([BackupSpot(place: summer)]).question }
    }

    /* A phone that backs up to folder A, which nobody else can open. */
    private func phone(choosing: Bool = true) async throws -> Phone {
        let account = try await OwedWritesTests().account()
        let phone = Phone(account: account, served: Served(account.feed.drive))
        await phone.vault.backUp(as: Self.phone)
        try phone.noted([])
        if choosing {
            let summer = phone.summer
            #expect(try await phone.vault.chooseBackup(name: "Maya’s iPhone") { $0 = [summer] } == .saved)
            #expect(try await phone.decision() == .go(audience: []))
        }
        return phone
    }

    private func done() { OwedWritesTests().done() }

    /*
     * Maya is let in on the web, and its tab closes before her yes is written (or she is let in here, and the app ends): a live
     * share without a yes. Nothing may go up before the answer. Fails if such a share passes.
     */
    @Test(arguments: ["person", "link", "an older share of hers"]) func aShareOrLinkWithoutAYesIsAskedAboutBeforeAnythingGoesUp(what: String) async throws {
        defer { done() }
        let phone = try await phone()
        let (served, summer) = (phone.served, phone.summer)
        let who = what == "link" ? "link:\(Self.erik)" : phone.maya
        if what == "an older share of hers" {
            let maya = phone.maya
            try served.elsewhere { [.yes(place: summer, who: maya, shares: ["33333333-0000-4000-8000-000000000001"], asked: $0)] }
        }
        if what == "link" { served.link(phone.drive.a, id: Self.erik) } else {
            served.share(phone.drive.a, with: phone.account.maya, id: "33333333-0000-4000-8000-000000000002")
        }
        let reads = served.reads
        let check = try await phone.vault.backupCheck([BackupSpot(place: summer)])
        #expect(check.decisions == [BackupSpot(place: summer): .ask])
        #expect(served.reads >= reads + 2, "asked on the first look, while the yes may be on its way")
        let question = try #require(check.question)
        #expect(question.folders.map(\.place) == [summer] && question.folders.first?.who.map(\.who) == [who])
        // Not answered: still nothing, however often it is looked at.
        #expect(try await phone.decision() == .ask)

        #expect(try await phone.vault.answerBackup(question) == .saved)
        #expect(try await phone.decision() == .go(audience: [who]))
        #expect(try served.yeses(at: phone.drive.a)[who]?.contains("33333333-0000-4000-8000-000000000002") == (what != "link"))
    }

    /* The browser's yes lands in the second between the two looks: nobody is asked. */
    @Test func aYesOnItsWayIsNotAskedAbout() async throws {
        defer { done() }
        let phone = try await phone()
        let (served, summer, maya) = (phone.served, phone.summer, phone.maya)
        let share = "33333333-0000-4000-8000-000000000001"
        served.share(phone.drive.a, with: phone.account.maya, id: share)
        let next = served.reads + 2
        served.onGet = { number in
            if number == next { try served.elsewhere { [.yes(place: summer, who: maya, shares: [share], asked: $0)] } }
        }
        #expect(try await phone.decision() == .go(audience: [maya]))
    }

    /* Let in on this phone: one yes, with the share's id. Fails if the person is asked about what they just did. */
    @Test func lettingSomebodyInHereIsTheirYes() async throws {
        defer { done() }
        let phone = try await phone()
        let share = "33333333-0000-4000-8000-000000000001"
        let asked = try await phone.vault.readBackup().asked()
        phone.served.share(phone.drive.a, with: phone.account.maya, id: share)
        #expect(try await phone.vault.agreeToOpener(phone.maya, share: share, at: [phone.summer], asked: asked) == .saved)
        #expect(try phone.served.yeses(at: phone.drive.a) == [phone.maya: [share]])
        #expect(try phone.served.text()?.contains("sharing") == false)
        #expect(try await phone.decision() == .go(audience: [phone.maya]))
        // Taken back elsewhere since the dialog was shown: that yes no longer stands.
        let (summer, maya) = (phone.summer, phone.maya)
        try phone.served.elsewhere { _ in [.takeBack(place: summer, who: maya)] }
        #expect(try await phone.vault.agreeToOpener(maya, share: share, at: [summer], asked: asked) == .askAgain)
        #expect(try phone.served.yeses(at: phone.drive.a).isEmpty)
    }

    /*
     * Maya left the share herself, and only the account's own list still names her: no share for a yes to name, so the phone
     * keeps the answer. Fails if she is asked about at every look, if the answer outlives a take-back or a new share, or if
     * the upload names somebody the server doesn't list (it would refuse every one).
     */
    @Test func somebodyOnTheOwnListOnlyIsAskedAboutOnce() async throws {
        defer { done() }
        let phone = try await phone()
        try phone.noted([phone.account.maya])
        let question = try #require(try await phone.question())
        #expect(question.folders.first?.who.map(\.who) == [phone.maya])
        #expect(try await phone.vault.answerBackup(question) == .saved)
        #expect(try phone.served.yeses(at: phone.drive.a).isEmpty)
        #expect(try await phone.decision() == .go(audience: []))
        // After the app was closed, too.
        await phone.vault.forgetHeldBackup()
        #expect(try await phone.decision() == .go(audience: []))

        // Somebody else's yes taken back: the count grew, and this answer is as old as it.
        let summer = phone.summer
        try phone.served.elsewhere { _ in [.takeBack(place: summer, who: "person:\(Self.erik)")] }
        let again = try #require(try await phone.question(), "an answer from before a take-back still counts")
        #expect(try await phone.vault.answerBackup(again) == .saved)
        #expect(try await phone.decision() == .go(audience: []))

        // Given the folder anew.
        phone.served.share(phone.drive.a, with: phone.account.maya, id: "33333333-0000-4000-8000-000000000009")
        #expect(try await phone.decision() == .ask)
    }

    /*
     * A share of one year's folder is a share of that year. Fails if it is asked about for another year, or if its yes comes to
     * cover a second share to the same person, on the whole folder.
     */
    @Test func aShareOfOneYearSaysNothingOfTheNext() async throws {
        defer { done() }
        let phone = try await phone()
        let this = try await phone.vault.createFolder(in: phone.drive.a, name: "2026").id
        let next = try await phone.vault.createFolder(in: phone.drive.a, name: "2027").id
        phone.served.share(this, with: phone.account.maya, id: "33333333-0000-4000-8000-000000000001")
        #expect(try await phone.decision(next) == .go(audience: []))
        let spot = BackupSpot(place: phone.summer, into: this)
        let question = try #require(try await phone.vault.backupCheck([spot]).question)
        #expect(try await phone.vault.answerBackup(question) == .saved)
        // Now the whole folder as well.
        phone.served.share(phone.drive.a, with: phone.account.maya, id: "33333333-0000-4000-8000-000000000002")
        #expect(try await phone.decision(this) == .go(audience: [phone.maya]))
        #expect(try phone.served.yeses(at: phone.drive.a) == [phone.maya: ["33333333-0000-4000-8000-000000000001"]])
        #expect(try await phone.decision(next) == .ask, "2027 goes to somebody who was only ever let into 2026")
    }

    /* A second share, of a folder whose first she said yes to: named by a look, so that ending the first one asks nothing. */
    @Test func aSecondShareIsNamedInTheYes() async throws {
        defer { done() }
        let phone = try await phone()
        let share = "33333333-0000-4000-8000-000000000001"
        phone.served.share(phone.drive.a, with: phone.account.maya, id: share)
        #expect(try await phone.vault.answerBackup(try #require(try await phone.question())) == .saved)
        phone.served.share(phone.drive.a, with: phone.account.maya, id: "33333333-0000-4000-8000-000000000002")
        #expect(try await phone.decision() == .go(audience: [phone.maya]))
        phone.served.end(share)
        #expect(try await phone.decision() == .go(audience: [phone.maya]))
    }

    /*
     * A folder others can open, added: named to the person first, and the folder and the yeses go in one write. Fails if a yes
     * another device had there passes for this answer, or if the folder is chosen though the answer no longer stood.
     */
    @Test(arguments: [false, true]) func addingAFolderOthersCanOpenIsAQuestionOfItsOwn(takenBack: Bool) async throws {
        defer { done() }
        let phone = try await phone(choosing: false)
        let (served, summer, maya) = (phone.served, phone.summer, phone.maya)
        let share = "33333333-0000-4000-8000-000000000001"
        served.share(phone.drive.a, with: phone.account.maya, id: share)
        // The tablet backs up there already.
        let first = try served.reading().change(changes: [.start(id: Self.tablet), .device(name: "Tablet", to: [summer])])
        try served.store(try #require(first.document))
        try served.elsewhere { [.yes(place: summer, who: maya, shares: [share], asked: $0)] }

        let question = try #require(try await phone.vault.backupQuestion(adding: summer))
        #expect(question.folders.first?.who.map(\.who) == [maya])
        if takenBack { try served.elsewhere { _ in [.takeBack(place: summer, who: maya)] } }
        let before = served.puts
        let saved = try await phone.vault.chooseBackup(name: "Maya’s iPhone", answering: question) { $0 = [summer] }
        if takenBack {
            #expect(saved == .askAgain && served.puts == before)
            #expect(try await phone.vault.backupPlaces().isEmpty)
        } else {
            #expect(saved == .saved && served.puts == before + 1)
            #expect(try await phone.decision() == .go(audience: [maya]), "the first folder's answer is asked for twice")
        }
    }

    /*
     * The tablet starts the record as this phone does: this one's never landed, so it hasn't agreed to anything there. Fails if
     * a refused write's mark is kept, and the tablet's yeses then count here unasked.
     */
    @Test func aWriteTheServerRefusedAgreesToNothing() async throws {
        defer { done() }
        let phone = try await phone(choosing: false)
        let (served, summer, maya) = (phone.served, phone.summer, phone.maya)
        served.share(phone.drive.a, with: phone.account.maya, id: "33333333-0000-4000-8000-000000000001")
        served.onPut = { number in
            guard number == 1 else { return }
            let started = try served.reading().change(changes: [.start(id: Self.tablet), .device(name: "Tablet", to: [summer])])
            try served.store(try #require(started.document))
            try served.elsewhere { [.yes(place: summer, who: maya, shares: ["33333333-0000-4000-8000-000000000001"], asked: $0)] }
        }
        #expect(try await phone.vault.chooseBackup(name: "Maya’s iPhone") { $0 = [summer] } == .saved)
        #expect(try served.record()["id"] as? String == Self.tablet)
        #expect(try served.reading().devices().map(\.name).sorted() == ["Maya’s iPhone", "Tablet"])
        let question = try #require(try await phone.question(), "the tablet's yeses count here, though nobody was asked on this phone")
        #expect(try await phone.vault.answerBackup(question) == .saved)
        #expect(try await phone.decision() == .go(audience: [maya]))
    }

    /* The folder was moved into a family on the web, which wrote `moved`. Fails if this phone puts the old one back, or goes on there. */
    @Test func aMovedFolderIsFollowed() async throws {
        defer { done() }
        let phone = try await phone()
        let (from, to) = (phone.summer, phone.place(phone.drive.b))
        try phone.served.elsewhere { _ in [.moved(from: from, to: to)] }
        #expect(try await phone.vault.backupPlaces() == [to])
        _ = try await phone.vault.backupCheck([BackupSpot(place: to)])
        #expect(try phone.served.reading().devices().first?.to == [to])
        // With the record out of reach it is the new one that counts as this phone's: the old one would be put back from here.
        phone.served.recordDown = 503
        #expect(try await phone.vault.backupPlaces() == [to])
        phone.served.recordDown = nil
        // Changed here next: made on the entry as it is now.
        let third = phone.place(phone.drive.root)
        #expect(try await phone.vault.chooseBackup(name: "Maya’s iPhone") { $0.append(third) } == .saved)
        #expect(try await phone.vault.backupPlaces() == [to, third])
    }

    /*
     * No answer, an older record, none any more, one that doesn't open, one of a later app: a folder others can open waits, one
     * only she can open goes on, and nothing is written over it unasked.
     */
    @Test(arguments: ["down", "older", "gone", "broken", "later"]) func aRecordThatCantBeGoneByIsNeverAYes(how: String) async throws {
        defer { done() }
        let phone = try await phone()
        let served = phone.served
        let first = served.stored
        served.share(phone.drive.a, with: phone.account.maya, id: "33333333-0000-4000-8000-000000000001")
        #expect(try await phone.vault.answerBackup(try #require(try await phone.question())) == .saved)
        switch how {
        case "down": served.recordDown = 503
        case "older": served.stored = first
        case "gone": served.stored = nil
        case "broken": served.stored?.envelope = base64urlEncode(bytes: Data(repeating: 1, count: 64))
        default: try served.store(try #require(try served.text()).replacingOccurrences(of: "\"version\":1", with: "\"version\":2"))
        }
        let state: BackupState = switch how { case "down": .noAnswer; case "older", "gone": .older; case "broken": .broken; default: .later }
        let puts = served.puts
        #expect(try await phone.decision() == .wait(state))
        served.end("33333333-0000-4000-8000-000000000001")
        #expect(try await phone.decision() == .go(audience: []))
        #expect(served.puts == puts)

        // "Choose again": only where a record can't be used, with this phone's folder and no yes in it.
        served.share(phone.drive.a, with: phone.account.maya, id: "33333333-0000-4000-8000-000000000001")
        if how == "down" { await #expect(throws: Never.self) { _ = try await phone.vault.startBackupAgain(name: "Maya’s iPhone") } } else {
            let again = try await phone.vault.startBackupAgain(name: "Maya’s iPhone")
            #expect(again == (how == "later" ? .wait(.later) : .saved))
        }
        if how == "down" || how == "later" { #expect(served.puts == puts) } else {
            #expect(try served.reading().devices().map(\.to) == [[phone.summer]] && served.yeses(at: phone.drive.a).isEmpty)
            #expect(try await phone.decision() == .ask)
        }
    }

    /* The tablet chose again: this phone puts its own folder back, says who did it, and asks once about everybody. */
    @Test func aRecordStartedAgainElsewhereGetsThisPhoneBackAndAsks() async throws {
        defer { done() }
        let phone = try await phone()
        let old = try #require(try phone.served.record()["id"] as? String)
        phone.served.share(phone.drive.a, with: phone.account.maya, id: "33333333-0000-4000-8000-000000000001")
        #expect(try await phone.vault.answerBackup(try #require(try await phone.question())) == .saved)
        // As the tablet's core writes it over one it couldn't use twice.
        let mark = BackupMark(version: UInt64(phone.served.stored!.version), id: old, agreed: true, past: [], unread: UInt64(phone.served.stored!.version))
        let unread = backupRecordRead(row: .served(version: UInt64(phone.served.stored!.version), document: nil, age: nil), mark: mark, me: Self.tablet)
        let again = try unread.change(changes: [.start(id: Self.tablet), .device(name: "Tablet", to: [phone.place(phone.drive.b)])])
        try phone.served.store(try #require(again.document))

        // Photos looked at its folders first: that says nothing to anybody, and leaves it to be said.
        #expect(try await phone.vault.foldersBackedUpTo() == [phone.drive.b])
        let check = try await phone.vault.backupCheck([BackupSpot(place: phone.summer)])
        #expect(check.restartedBy == "Tablet" && check.decisions.values.first == .ask)
        #expect(try phone.served.reading().devices().first { $0.id == Self.phone }?.to == [phone.summer])
        // "Choose again" pressed here too, on a screen from before: done already, not a question to ask once more.
        let puts = phone.served.puts
        #expect(try await phone.vault.startBackupAgain(name: "Maya’s iPhone") == .saved)
        #expect(try phone.served.puts == puts && phone.served.reading().asked().record == Self.tablet)
    }

    /*
     * The tablet chose again, and this phone's own entry didn't get through as it put it back. Fails if it asks about the folder
     * all the same, or if an answer to that takes the folder out: backup would be off, and nobody turned it off.
     */
    @Test func anAnswerNeverTakesTheFolderOut() async throws {
        defer { done() }
        let phone = try await phone()
        let put = phone.drive.intercept
        phone.served.share(phone.drive.a, with: phone.account.maya, id: "33333333-0000-4000-8000-000000000001")
        let question = try #require(try await phone.question())
        try phone.served.elsewhere { _ in [.dropDevice(id: Self.phone), .device(name: "Tablet", to: [phone.summer])] }
        // No answer, and another device that is first each time.
        phone.drive.intercept = { method, path, body in method == "PUT" ? (503, ["message": "Down."]) : try put?(method, path, body) }
        await #expect(throws: DriveAPIError.self) { try await phone.decision() }
        phone.drive.intercept = { method, path, body in method == "PUT" ? (409, ["code": "stale", "message": "Changed.", "data": ["document": NSNull()]]) : try put?(method, path, body) }
        await #expect(throws: BackupUntold.self) { try await phone.decision() }
        phone.drive.intercept = put
        #expect(try await phone.vault.answerBackup(question) == .saved)
        #expect(try await phone.vault.lastBackupPlaces() == [phone.summer])
        #expect(try await phone.decision() == .go(audience: [phone.maya]))
        #expect(try phone.served.reading().devices().first { $0.id == Self.phone }?.to == [phone.summer])
    }

    /*
     * Who can open the folder is named before the yes, by the address. Fails if it is another than the server's, or if a contact
     * only this account's own list has goes without the one it keeps.
     */
    @Test(arguments: [true, false]) func whoCanOpenItIsNamedByTheAddress(served: Bool) async throws {
        defer { done() }
        let phone = try await phone()
        let maya = phone.account.maya.lowercased()
        if served { phone.served.share(phone.drive.a, with: maya, id: "33333333-0000-4000-8000-000000000001", email: "theirs@example.com") }
        try phone.noted([maya])
        let one = try #require(try await phone.question()?.folders.first?.who.first)
        #expect(one.who == "person:\(maya)" && one.served == served)
        #expect(one.email == (served ? "theirs@example.com" : "maya@example.com"))
    }

    /*
     * Another device took this phone's entry out, and then the person turned backup off here: there is nothing to write any more.
     * Fails if the phone doesn't remember, for at its next look it would put itself back.
     */
    @Test func turnedOffWithoutAnEntryStaysOff() async throws {
        defer { done() }
        let phone = try await phone()
        try phone.served.elsewhere { _ in [.dropDevice(id: Self.phone)] }
        #expect(try await phone.vault.chooseBackup(name: "Phone") { $0 = [] } == .saved)
        #expect(try await phone.vault.backupCheck([]).chosen.isEmpty)
        #expect(try phone.served.reading().devices().isEmpty)
    }

    /*
     * The record lost this phone's entry, and its own disk can't be read for a while. Fails if that counts as no folder chosen: all
     * that waits would be let go of, without a word to the person.
     */
    @Test func aChoiceThatCantBeReadIsNotNone() async throws {
        defer { done() }
        let phone = try await phone()
        let store = try #require(try await phone.vault.photoStore())
        let mirror = try #require(Mirror(url: store.url))
        try phone.served.elsewhere { _ in [.dropDevice(id: Self.phone)] }
        #expect(mirror.exec("ALTER TABLE documents RENAME COLUMN json TO away"))
        await #expect(throws: Mirror.PhotosUnkept.self) { try await phone.vault.backupPlaces() }
        await #expect(throws: Mirror.PhotosUnkept.self) { try await phone.vault.backupCheck([]) }
        #expect(mirror.exec("ALTER TABLE documents RENAME COLUMN away TO json"))
        #expect(try await phone.vault.backupPlaces().count == 1)
        #expect(try await phone.vault.backupCheck([]).chosen.count == 1)
    }

    /*
     * The person turns backup off on a phone whose disk is full. Fails if that is called saved, or sent to the server: the folder
     * still stands on the disk, and the next look would put it back into the record.
     */
    @Test func aChoiceTheDiskRefusesIsNotSaved() async throws {
        defer { done() }
        let phone = try await phone()
        let store = try #require(try await phone.vault.photoStore())
        let mirror = try #require(Mirror(url: store.url))
        #expect(mirror.exec("CREATE TRIGGER full BEFORE INSERT ON documents WHEN NEW.key LIKE 'backup:%' BEGIN SELECT RAISE(ABORT, 'full'); END"))
        let puts = phone.served.puts
        await #expect(throws: Mirror.PhotosUnkept.self) { try await phone.vault.chooseBackup(name: "Phone") { $0 = [] } }
        #expect(phone.served.puts == puts)
        #expect(try phone.served.reading().devices().count == 1)
        #expect(mirror.exec("DROP TRIGGER full"))
        #expect(try await phone.vault.chooseBackup(name: "Phone") { $0 = [] } == .saved)
        #expect(try await phone.vault.backupCheck([]).chosen.isEmpty)
        #expect(try phone.served.reading().devices().isEmpty)
    }

    /* Who can open it couldn't be asked: not "nobody", whichever of the two lists is missing. */
    @Test(arguments: ["shares", "links"]) func anUnansweredSharingListIsNotNobody(list: String) async throws {
        defer { done() }
        let phone = try await phone()
        phone.served.sharingDown = list
        await #expect(throws: (any Error).self) { _ = try await phone.decision() }
    }

    /* The server leaves out the folder that is shared: what it answered doesn't lead to the top, or skips one. */
    @Test func aPathWithAFolderLeftOutIsRefused() async throws {
        defer { done() }
        let phone = try await phone(choosing: false)
        let nodes = phone.drive.nodes
        let (root, a) = (try #require(nodes[phone.drive.root]), try #require(nodes[phone.drive.a]))
        #expect(try FolderSharing.path(to: a.id, page: [root, a]) == [a.id, root.id])
        #expect(throws: BackupUntold.self) { try FolderSharing.path(to: a.id, page: [a]) }
        #expect(throws: BackupUntold.self) { try FolderSharing.path(to: a.id, page: [root]) }
        #expect(throws: BackupUntold.self) { try FolderSharing.path(to: a.id, page: []) }
    }

    /* A link past its end lets nobody in: named to the person, since it can be given a new end, and never to the server. */
    @Test func aLinkPastItsEndIsNotNamedToTheServer() async throws {
        defer { done() }
        let phone = try await phone()
        phone.served.link(phone.drive.a, id: Self.erik, expiresAt: "2020-01-01T00:00:00.000Z")
        #expect(try await phone.vault.answerBackup(try #require(try await phone.question())) == .saved)
        #expect(try await phone.decision() == .go(audience: []))
    }

    /*
     * In a family folder: the family itself is there without a share, and the list beside the server's is the folder's own,
     * which its members sign. Fails if the family goes unnamed (the server refuses each upload then), or if somebody the
     * server keeps quiet about passes unasked.
     */
    @Test func theFamilyAndItsFoldersOwnListAreAskedAbout() async throws {
        let m = try await FamilyManageTests.managed()
        defer { m.phone.done() }
        let (vault, workspace, root) = (m.phone.vault, m.family.workspaceId, m.family.rootId)
        let (priya, lou) = ("22222222-0000-4000-8000-000000000003", "22222222-0000-4000-8000-000000000004")
        m.server.lock.withLock {
            m.server.manage.nodeShares[root] = [["id": Self.erik, "role": "viewer", "keyEpoch": 1, "suite": 4, "createdAt": "2026-12-01T10:00:00.000Z",
                                                 "grantee": ["id": priya, "name": "Priya", "email": "priya@example.com"]]]
        }
        // The folder's own list names Lou as well, whom the server says nothing of.
        let entry = FamilyListEntry(digest: base64urlEncode(bytes: Data(repeating: 7, count: 32)), nodeId: root.lowercased(), grantee: lou)
        let list = try await FamilySharingTests.elsewhere(m, after: nil, [entry], version: 1)
        m.server.storeDocument(workspace, "family-shares", version: 1, envelope: list.envelope)

        let file = AppGroup.temporary.appendingPathComponent("mirror-\(UUID().uuidString).sqlite")
        defer { try? FileManager.default.removeItem(at: file) }
        await vault.useMirror(try #require(Mirror(url: file)), page: 100)
        await vault.backUp(as: Self.phone)
        let place = BackupPlace(space: workspace, folder: root)
        let question = try #require(try await vault.backupQuestion(adding: place))
        let group = "family:\(m.family.groupId.lowercased())"
        #expect(Set(question.folders.flatMap(\.who).map(\.who)) == [group, "person:\(priya)", "person:\(lou)"])
        #expect(try await vault.chooseBackup(name: "Maya’s iPhone", answering: question) { $0 = [place] } == .saved)
        // An upload names those the server knows of, and nobody else, or it is refused.
        #expect(try await vault.backupCheck([BackupSpot(place: place)]).decisions == [BackupSpot(place: place): .go(audience: [group, "person:\(priya)"])])
    }
}
}

extension Vault {
    func backUp(as device: String) { (backupDeviceId, backupRest) = (device, .zero) }
    /* As the next launch finds it: what is on disk. */
    func forgetHeldBackup() { backupHeld = nil }
}

import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

/*
 * Files an earlier HushOS kept readable (KeptReadable): each opens until it is sealed here, none is lost to a stop, to damage or to a
 * disk that doesn't answer, and what no list names is nobody's. Android's KeptReadableTest is the same.
 */
@Suite struct KeptReadableTests {
    typealias Phone = KeptStoreTests.Phone
    struct Stopped: Error {}

    private func onPhone(_ body: (Phone) throws -> Void) throws {
        let phone = try Phone()
        try Offline.$home.withValue(phone.home) { try body(phone) }
    }

    private func mode(_ permissions: Int, _ url: URL) throws { try FileManager.default.setAttributes([.posixPermissions: permissions], ofItemAtPath: url.path) }

    /* A start with this version, whatever the one before left: the lists moved, what a stop left put right, then the files sealed. */
    @discardableResult
    private func start(_ phone: Phone, _ store: KeptStore? = nil) throws -> Set<String> {
        let store = store ?? phone.store(), key = try phone.key()
        KeptLists.clear()
        KeptLists.opened(key, userId: phone.userId)
        try store.begin(key, old: Offline.clearLists, drop: Offline.dropClearLists)
        _ = try store.recover(key)
        try store.begin(key, old: { nil }, drop: Offline.dropClearLists)
        return try Offline.sealReadable(store, key)
    }

    /* What a person has: each kept file by its name, as it opens. */
    private func opens() -> [String: Data] { Dictionary(uniqueKeysWithValues: Offline.entries().compactMap { entry in Offline.bytes(entry).map { (entry.name, $0) } }) }

    /* One of each layout, an empty file and one of more than one piece. */
    private func early(_ phone: Phone) throws -> (entries: [Offline.Entry], words: [String: Data]) {
        var byDrive = phone.entry(try phone.place(), "drive.txt", folder: UUID().uuidString.lowercased())
        (byDrive.byDrive, byDrive.byLink) = (true, true)
        let long = Data((0 ..< (8 << 20) + 5000).map { UInt8(truncatingIfNeeded: ($0 &* 31) >> 3) })
        let all = [(phone.entry(try phone.place(), "alone.txt"), Data("alone".utf8)), (byDrive, Data("drive".utf8)),
                   (phone.entry(try phone.place(family: UUID().uuidString), "family.txt"), Data("family".utf8)),
                   (phone.entry(try phone.place(), "empty.txt"), Data()), (phone.entry(try phone.place(), "long.bin"), long)]
        for (entry, words) in all { try Offline.keepEarly(entry, words) }
        return (all.map(\.0), Dictionary(uniqueKeysWithValues: all.map { ($0.0.name, $0.1) }))
    }

    @Test func everyFileIsSealedAndNothingReadableIsLeft() throws {
        try onPhone { phone in
            let (entries, words) = try early(phone)
            #expect(opens() == words)
            #expect(Set(try #require(Offline.readableKept()).map(\.name)) == Set(words.keys), "with these there is no app lock")
            var steps: [String] = []
            #expect(try start(phone, phone.store { steps.append($0) }).isEmpty)
            #expect(opens() == words)
            #expect(Offline.readableKept()?.isEmpty == true)
            // Their names, in a list an earlier HushOS wrote: no lock over it either.
            try JSONEncoder().encode(entries).write(to: Offline.clearFiles[0])
            #expect(Offline.readableKept() == nil)
            Offline.dropClearLists()
            // Something no entry names, which can't be deleted: there is no lock while it is there.
            let left = Offline.root().appendingPathComponent("somebody"), files = FileManager.default
            try files.createDirectory(at: left, withIntermediateDirectories: true)
            try Data("left".utf8).write(to: left.appendingPathComponent("left.txt"))
            try files.setAttributes([.posixPermissions: 0o500], ofItemAtPath: left.path)
            #expect(Offline.readableKept() == nil)
            try files.setAttributes([.posixPermissions: 0o700], ofItemAtPath: left.path)
            #expect(Offline.readableKept()?.isEmpty == true)
            #expect(!phone.has(Offline.root()) && Offline.clearFiles.allSatisfy { !phone.has($0) })
            let now = Offline.entries()
            #expect(now.allSatisfy { $0.sealed == true && $0.byDrive == nil })
            func said(_ entries: [Offline.Entry]) -> [[String?]] { entries.map { [$0.name, $0.versionId, $0.folderId, $0.groupId, $0.keptAt, $0.byLink.map(String.init)] }.sorted { $0[0]! < $1[0]! } }
            #expect(said(now) == said(entries))
            // Once as they were taken over, once as they were sealed: not once for each.
            #expect(steps.count { $0 == "write list" } == 2)
            for word in ["alone", "drive", "family"] {
                #expect(!phone.files().contains("\(word).txt"))
                for entry in now { #expect(try Data(contentsOf: phone.file(try #require(KeptPlace(entry)), "object")).range(of: Data(word.utf8)) == nil) }
            }
        }
    }

    /* Wherever a phone goes off, every file opens as it was, and the next start comes to the same end. Fails if a file goes before its sealed one is named. */
    @Test func aStopAnywhereLosesNothingAndTheNextStartEndsTheSame() throws {
        let words = ["one.txt": Data("one".utf8), "two.txt": Data("two".utf8)]
        func kept(_ phone: Phone) throws { for (name, bytes) in words { try Offline.keepEarly(phone.entry(try phone.place(), name), bytes) } }
        var steps: [String] = []
        try onPhone { phone in
            try kept(phone)
            try start(phone, phone.store { steps.append($0) })
        }
        for step in ["drop the old lists", "compare", "write list", "delete the readable file", "delete the old folder"] { #expect(steps.contains(step), "\(step)") }
        for stop in steps.indices {
            try onPhone { phone in
                try kept(phone)
                var at = 0
                #expect(throws: Stopped.self) {
                    try start(phone, phone.store { _ in
                        defer { at += 1 }
                        if at == stop { throw Stopped() }
                    })
                }
                KeptLists.clear()
                KeptLists.opened(try phone.key(), userId: phone.userId)
                #expect(opens() == words, "stopped at \(stop), \(steps[stop])")
                try start(phone)
                #expect(opens() == words && Offline.entries().allSatisfy { $0.sealed == true }, "stopped at \(stop), \(steps[stop])")
                #expect(!phone.has(Offline.root()) && phone.parts().isEmpty, "stopped at \(stop), \(steps[stop])")
                #expect(phone.files() == ["card", "card", "kept-key", "list", "object", "object"], "stopped at \(stop), \(steps[stop])")
            }
        }
    }

    /*
     * The sealed copy as the disk gives it back is damaged, or isn't the same as the readable one: that stays, and is the one that
     * opens, until one that is comes out. Fails if a copy is enough that opens, or that was written without an error.
     */
    @Test(arguments: ["damaged", "another"]) func onlyACopyThatIsTheSameTakesAFilesPlace(_ what: String) throws {
        try onPhone { phone in
            let entry = phone.entry(try phone.place(), "plan.txt"), file = try Offline.keepEarly(entry, Data("the plan".utf8))
            try start(phone, phone.store { step in
                guard step == "compare" else { return }
                if what == "damaged" { try phone.change(try #require(phone.parts().first), 3) { $0 ^= 1 } } else { try Data("not this".utf8).write(to: file) }
            })
            #expect(phone.has(file) && Offline.entries().map(\.sealed) == [nil])
            #expect(opens() == ["plan.txt": Data((what == "damaged" ? "the plan" : "not this").utf8)])
            #expect(phone.parts().isEmpty && phone.files() == ["kept-key", "list"])
            try Data("the plan".utf8).write(to: file)
            try start(phone)
            #expect(opens() == ["plan.txt": Data("the plan".utf8)] && !phone.has(file))
        }
    }

    /* One a stop left in its place isn't taken for the file unread. */
    @Test func aCopyAStopLeftIsComparedToo() throws {
        try onPhone { phone in
            let entry = phone.entry(try phone.place(), "plan.txt"), file = try Offline.keepEarly(entry, Data("before".utf8))
            #expect(throws: Stopped.self) {
                try start(phone, phone.store { if $0 == "write list", phone.files().contains("card") { throw Stopped() } })
            }
            try #require(phone.files().contains("card") && phone.has(file))
            try Data("behind".utf8).write(to: file)
            try start(phone)
            #expect(opens() == ["plan.txt": Data("behind".utf8)] && !phone.has(file))
        }
    }

    /* Stopped while it was written, and removed since: what there is of it goes at the next start, not after 30 days as an unfinished download. */
    @Test func whatAStoppedSealingLeftGoes() throws {
        try onPhone { phone in
            let entry = phone.entry(try phone.place(), "plan.txt")
            try Offline.keepEarly(entry, Data("plan".utf8))
            #expect(throws: Stopped.self) { try start(phone, phone.store { if $0 == "compare" { throw Stopped() } }) }
            #expect(Offline.forget(entry))
            // As a phone that went off leaves it: nothing after the stop ran.
            let folder = phone.store().folder(try #require(KeptPlace(entry)))
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            try Data("half".utf8).write(to: folder.appendingPathComponent(KeptStore.sealing))
            try start(phone)
            #expect(phone.files() == ["kept-key", "list"])
        }
    }

    /* Removed as it is being sealed, by a disk that keeps the file, or renamed: it stays gone, or has its new name. */
    @Test(arguments: [false, true]) func whatIsDoneMeanwhileCounts(removed: Bool) throws {
        try onPhone { phone in
            let place = try phone.place(), entry = phone.entry(place, "plan.txt")
            let version = try Offline.keepEarly(entry, Data("plan".utf8)).deletingLastPathComponent()
            if removed { try mode(0o500, version) }
            try start(phone, phone.store { step in
                guard step == "compare" else { return }
                if removed { #expect(!Offline.forget(entry)) } else { Offline.rename(entry, to: phone.row(place, "Plans.txt")) }
            })
            #expect(opens() == (removed ? [:] : ["Plans.txt": Data("plan".utf8)]))
            #expect(phone.files() == (removed ? ["kept-key", "list"] : ["card", "kept-key", "list", "object"]))
            if removed { try mode(0o700, version) }
            try start(phone)
            #expect(Offline.entries().count == (removed ? 0 : 1) && !phone.has(Offline.root()))
        }
    }

    /* A sealed one that is gone again before the list says so: its file stays, and is sealed at the next start. */
    @Test func aFileStaysWhileTheListNamesIt() throws {
        try onPhone { phone in
            let names = ["one.txt", "two.txt"], words = Dictionary(uniqueKeysWithValues: names.map { ($0, Data($0.utf8)) })
            let files = try names.map { try Offline.keepEarly(phone.entry(try phone.place(), $0), Data($0.utf8)) }
            var at = 0
            try start(phone, phone.store { step in
                guard step == "compare" else { return }
                at += 1
                guard at == 2 else { return }
                let cards = (FileManager.default.enumerator(at: phone.path("drives"), includingPropertiesForKeys: nil)?.allObjects as? [URL] ?? []).filter { $0.lastPathComponent == "card" }
                #expect(cards.count == 1)
                try FileManager.default.removeItem(at: cards[0])
            })
            #expect(files.filter(phone.has).count == 1)
            #expect(opens() == words)
            try start(phone)
            #expect(opens() == words && !phone.has(Offline.root()))
        }
    }

    /* The session ends at any moment of it: from then on nothing here is written or deleted. Fails if a piece, a list or a deletion doesn't ask. */
    @Test func aSignOutStopsItAtOnce() throws {
        func everything(_ phone: Phone) -> [String] {
            let home = phone.home.standardizedFileURL.path
            return (FileManager.default.enumerator(at: phone.home, includingPropertiesForKeys: [.fileSizeKey, .isRegularFileKey])?.allObjects as? [URL] ?? [])
                .compactMap { url in
                    guard let values = try? url.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey]), values.isRegularFile == true, url.lastPathComponent != "offline.lock" else { return nil }
                    return "\(url.standardizedFileURL.path.dropFirst(home.count)) \(values.fileSize ?? 0)"
                }.sorted()
        }
        for end in 0 ..< 200 {
            // Over as soon as what was asked last is done, not at the next question.
            var asked = 0, inside = false, left: [String]?
            try onPhone { phone in
                for name in ["one.txt", "two.txt"] { try Offline.keepEarly(phone.entry(try phone.place(), name), Data(name.utf8)) }
                try Data("left".utf8).write(to: Offline.root().appendingPathComponent("left"))
                let key = try phone.key()
                KeptLists.opened(key, userId: phone.userId)
                try phone.store().begin(key, old: Offline.clearLists, drop: Offline.dropClearLists)
                let store = KeptStore(userId: phone.userId, within: { body in
                    if inside { try body(); return true }
                    if left != nil { return false }
                    asked += 1
                    inside = true
                    defer {
                        inside = false
                        if asked == end { left = everything(phone) }
                    }
                    try body()
                    return true
                })
                if end == 0 { left = everything(phone) }
                _ = try? Offline.sealReadable(store, key)
                if let left { #expect(everything(phone) == left, "ended at \(end)") }
                #expect(opens() == ["one.txt": Data("one.txt".utf8), "two.txt": Data("two.txt".utf8)], "ended at \(end)")
            }
            if left == nil {
                #expect(end > 10)
                return
            }
        }
        Issue.record("it never came to its end")
    }

    @Test func withoutRoomAFileStaysAsItIsUntilThereIs() throws {
        try onPhone { phone in
            let file = try Offline.keepEarly(phone.entry(try phone.place(), "plan.txt"), Data("plan".utf8))
            var store = phone.store()
            store.room = { Offline.spareRoom }
            #expect(try start(phone, store).isEmpty)
            #expect(phone.has(file) && opens() == ["plan.txt": Data("plan".utf8)])
            #expect(phone.files() == ["kept-key", "list"])
            store.room = { Offline.spareRoom + 4 }
            try start(phone, store)
            #expect(!phone.has(file) && opens() == ["plan.txt": Data("plan".utf8)])
        }
    }

    /* A stop left a sealed one beside a file that is still readable, and the file is renamed before the next start: that is no comparison, so it stays readable until there was one. */
    @Test func aRenameTakesNoCopyUncompared() throws {
        try onPhone { phone in
            let place = try phone.place(), file = try Offline.keepEarly(phone.entry(place, "plan.txt"), Data("before".utf8))
            #expect(throws: Stopped.self) {
                try start(phone, phone.store { if $0 == "write list", phone.files().contains("card") { throw Stopped() } })
            }
            try Data("behind".utf8).write(to: file)
            KeptLists.clear()
            KeptLists.opened(try phone.key(), userId: phone.userId)
            Offline.remember(phone.row(place, "Plans.txt"))
            #expect(Offline.entries().map(\.name) == ["Plans.txt"] && Offline.entries().first?.sealed != true && phone.has(file))
            try start(phone)
            #expect(opens() == ["Plans.txt": Data("behind".utf8)] && !phone.has(file))
        }
    }

    /*
     * An earlier version put a file under the name it had then, and called what was still coming down that name and `.part`. A file
     * that is itself called so is found after a rename all the same; an unfinished one is no file. Where no length tells the two
     * apart, neither is opened or deleted.
     */
    @Test func aFileCalledPartIsAFile() throws {
        try onPhone { phone in
            let place = try phone.place(), entry = phone.entry(place, "report.part")
            let words = Data("the report".utf8), file = try Offline.keepEarly(entry, words)
            func rename(_ size: UInt64?) throws {
                try Offline.listEarly(Offline.Entry(id: entry.id, name: "Report.txt", versionId: entry.versionId, size: size, mime: nil, keptAt: entry.keptAt, workspaceId: entry.workspaceId))
            }
            try rename(nil)
            try start(phone)
            #expect(phone.has(file) && opens().isEmpty)
            try rename(UInt64(words.count))
            #expect(opens() == ["Report.txt": words])
            try Data("the rep".utf8).write(to: file)
            #expect(!Offline.isHere(entry))
            try words.write(to: file)
            try start(phone)
            #expect(opens() == ["Report.txt": words] && !phone.has(Offline.root()))
        }
    }

    /* A folder the disk doesn't let anyone look into isn't one without a file: all of it stays. */
    @Test func aFolderThatCantBeLookedIntoStays() throws {
        try onPhone { phone in
            let version = try Offline.keepEarly(phone.entry(try phone.place(), "plan.txt"), Data("plan".utf8)).deletingLastPathComponent()
            let left = Offline.root().appendingPathComponent("left")
            try Data("left".utf8).write(to: left)
            try mode(0, version)
            _ = try? start(phone)
            #expect(phone.has(left))
            try mode(0o700, version)
            try start(phone)
            #expect(opens() == ["plan.txt": Data("plan".utf8)] && !phone.has(Offline.root()))
        }
    }

    /* The disk doesn't give a file back: it isn't deleted, and is fetched again as one that is missing. Another beside it is sealed. */
    @Test func aFileThatCantBeReadStaysAndIsAskedForAgain() throws {
        try onPhone { phone in
            let place = try phone.place(), entry = phone.entry(place, "plan.txt"), file = try Offline.keepEarly(entry, Data("plan".utf8))
            try Offline.keepEarly(phone.entry(try phone.place(), "other.txt"), Data("other".utf8))
            try mode(0, file)
            #expect(Offline.isHere(entry))
            #expect(try start(phone) == [place.nodeId])
            #expect(phone.has(file) && !Offline.isHere(entry) && !Offline.isHere(phone.row(place, "plan.txt")))
            #expect(opens() == ["other.txt": Data("other".utf8)])
            // Come down again: sealed, and the one that couldn't be read goes with the folder.
            try phone.put(place, "plan")
            #expect(Offline.remember(phone.row(place, "plan.txt")) && Offline.isHere(entry))
            try start(phone)
            #expect(!phone.has(Offline.root()) && opens() == ["plan.txt": Data("plan".utf8), "other.txt": Data("other".utf8)])
        }
    }

    /*
     * Files whose list isn't here are nobody's: shown to nobody, not taken for the item this account has of the same id and version,
     * and gone with the folder. A list that is here and can't be read isn't a missing one: then nothing is begun and nothing goes,
     * and once it can be read all of it opens. Fails if a file is found by where it is, or if a disk that doesn't answer costs one.
     */
    @Test(arguments: ["none", "file", "folder"]) func filesWithoutAListAreNobodys(_ unread: String) throws {
        try onPhone { phone in
            let place = try phone.place(), entry = phone.entry(place, "plan.txt"), row = phone.row(place, "plan.txt")
            let file = try Offline.keepEarly(entry, Data("plan".utf8)), list = Offline.clearFiles[0]
            let shut = unread == "folder" ? list.deletingLastPathComponent() : list
            if unread == "none" { try FileManager.default.removeItem(at: list) } else { try mode(0, shut) }
            #expect(Offline.entries().isEmpty && Offline.localCopy(of: row) == nil && !Offline.isHere(row) && !Offline.isHere(entry))
            #expect(try Offline.keptFile(of: row, family: nil) == nil && Offline.keptFile(entry) == nil)
            #expect(!Offline.remember(row))
            #expect(Offline.isKnown() == (unread == "none"))
            if unread == "none" {
                try start(phone)
                #expect(!phone.has(Offline.root()) && Offline.entries().isEmpty)
                return
            }
            for _ in 0 ..< 2 { #expect(throws: KeptDoubt.unreadable) { try start(phone) } }
            #expect(!phone.files().contains("list"), "begun without it")
            try mode(unread == "folder" ? 0o700 : 0o600, shut)
            #expect(phone.has(file) && opens() == ["plan.txt": Data("plan".utf8)])
            try start(phone)
            #expect(opens() == ["plan.txt": Data("plan".utf8)] && !phone.has(Offline.root()))
        }
    }

    /* A list that is there and is none any more is lost: what it named isn't kept, and isn't said to be. */
    @Test func aListThatIsNoListIsLost() throws {
        try onPhone { phone in
            let place = try phone.place(), entry = phone.entry(place, "plan.txt")
            try Offline.keepEarly(entry, Data("plan".utf8))
            try Data("[{".utf8).write(to: Offline.clearFiles[0])
            #expect(Offline.entries().isEmpty && Offline.isKnown())
            try start(phone)
            #expect(Offline.entries().isEmpty && !Offline.isHere(entry) && !Offline.isHere(phone.row(place, "plan.txt")))
            #expect(phone.files() == ["kept-key", "list"] && !phone.has(Offline.root()))
        }
    }

    /*
     * While the last account's files still have to go, what this one lets go of is written down where they don't take it along, and
     * says nothing to an account after it. Fails if the marks lie among those files, or don't say whose they are.
     */
    @Test func aFamilyLetGoOfWhileFilesAreOwedStaysLetGoOf() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("kept-owed-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let store = AccountStore(root: root, temporary: root.appendingPathComponent("tmp"), emptyMirror: { true })
        func owner() -> AccountOwner { AccountOwner(userId: UUID().uuidString, origin: "https://hush.example") }
        let one = owner(), file = Offline.FamiliesFile(root: root), owed = KeptOwed(root: root)
        try store.adopt(one)
        try Data().write(to: root.appendingPathComponent(KeptOwed.name))
        // The last account's own, which says nothing here.
        try FileManager.default.createDirectory(at: root.appendingPathComponent("state"), withIntermediateDirectories: true)
        try JSONEncoder().encode(Offline.Families(left: ["theirs"])).write(to: root.appendingPathComponent("state/\(Offline.familiesFile)"))
        #expect(try file.read() == Offline.Families())
        var families = Offline.Families()
        families.going = [Offline.Going(groupId: "home", workspaceId: nil, owner: one, notice: nil)]
        #expect(file.write(families))
        owed.clear()
        #expect(!owed.stands)
        #expect(try file.read() == families)
        // As one that a sign-out couldn't delete is found by whoever is next.
        let left = try Data(contentsOf: root.appendingPathComponent(Offline.FamiliesFile.path))
        try store.claim(owner())
        try left.write(to: root.appendingPathComponent(Offline.FamiliesFile.path))
        #expect(try file.read() == Offline.Families())
    }

    /* The old folder goes only once nothing says that a file of this account's is in it, and with all that no entry names. */
    @Test(arguments: ["the lists in clear", "the sealed list", "an entry", "what is owed"]) func theFolderStaysWhileItIsntCertain(_ what: String) throws {
        try onPhone { phone in
            try phone.keep(try phone.place(), "mine")
            let key = try phone.key(), nobodys = Offline.file(for: phone.entry(try phone.place(), "nobodys.txt")), list = phone.path("list"), good = try Data(contentsOf: list)
            KeptLists.opened(key, userId: phone.userId)
            try FileManager.default.createDirectory(at: nobodys.deletingLastPathComponent(), withIntermediateDirectories: true)
            try Data("theirs".utf8).write(to: nobodys)
            let entry = phone.entry(try phone.place(), "plan.txt")
            switch what {
            case "the lists in clear": try #require(Offline.store([entry], Offline.entriesFile))
            case "the sealed list": try Data(count: good.count).write(to: list)
            // From before its drive was recorded: it can't be sealed yet.
            case "an entry":
                var early = entry
                early.workspaceId = nil
                try Offline.keepEarly(early, Data("plan".utf8))
            default:
                try FileManager.default.createDirectory(at: phone.home.appendingPathComponent("local"), withIntermediateDirectories: true)
                try Data().write(to: phone.home.appendingPathComponent(KeptOwed.name))
            }
            _ = try? Offline.sealReadable(phone.store(), key)
            #expect(phone.has(nobodys))
            switch what {
            case "the lists in clear": Offline.dropClearLists()
            case "the sealed list": try good.write(to: list)
            case "an entry": Offline.forget(try #require(Offline.entries().first { $0.name == "plan.txt" }))
            default: try FileManager.default.removeItem(at: phone.home.appendingPathComponent(KeptOwed.name))
            }
            _ = try Offline.sealReadable(phone.store(), key)
            #expect(!phone.has(Offline.root()) && opens() == ["mine.txt": Data("mine".utf8)])
        }
    }

    /* What is open or on its way to another app is a copy of its own, and stays there as the file is sealed. */
    @Test func aFileHandedOnOutlivesItsSealing() async throws {
        let phone = try Phone()
        try await Offline.$home.withValue(phone.home) {
            let place = try phone.place(), entry = phone.entry(place, "plan.txt"), temporary = phone.home.appendingPathComponent("tmp", isDirectory: true)
            try Offline.keepEarly(entry, Data("plan".utf8))
            let gate = FamilyCopyGate(workspace: nil, generation: 0, account: CopyEpoch(), epoch: 0)
            let opened = try #require(try await Offline.openedCopy(entry, own: phone.drive, gate: gate, in: temporary)), sent = temporary.appendingPathComponent("sent.txt")
            #expect(try await Offline.copyKept(phone.row(place, "plan.txt"), family: nil, to: sent, gate: gate))
            try start(phone)
            #expect(!phone.has(Offline.root()))
            for file in [opened.file, sent] { #expect(try String(contentsOf: file, encoding: .utf8) == "plan") }
            // Asked for by the entry as it was before.
            #expect(Offline.isHere(entry))
            #expect(try await Offline.openedCopy(entry, own: phone.drive, gate: gate, in: temporary)?.file == opened.file)
        }
    }
}

extension OnFakeDrive {
    @Suite struct KeptRefreshTests {
        /*
         * A newer version came down and a stop left it unnamed: the next refresh names it, fetching nothing, and the older one goes.
         * Fails if the file that is here is taken for the one that is kept, so that both stay and the old one opens.
         */
        @Test func aNewerVersionThatIsHereAlreadyIsRecorded() async throws {
            let phone = try KeptStoreTests.Phone(), server = try FakeDrive()
            try await Offline.$home.withValue(phone.home) {
                let vault = try await AttributesTests().readyVault(server)
                await vault.adopt(accountKey: phone.accountKey)
                let store = KeptStore(userId: server.session.userId)
                let key = try store.makeKey(accountKey: phone.accountKey, served: try settingsKeyCreate(userId: server.session.userId, accountKey: phone.accountKey).envelope)
                try await vault.startKept()
                let item = try #require(await vault.item(server.f)), new = try #require(KeptPlace(item, family: nil))
                let old = try #require(KeptPlace(workspace: new.workspaceId, node: new.nodeId, version: UUID().uuidString))
                func put(_ place: KeptPlace, _ words: String) throws {
                    let (card, object) = try phone.seal(item.name, Data(words.utf8), in: place.workspaceId)
                    try object.write(to: try store.partial(place, card.content))
                    _ = try store.place(card, at: place, key, phone.control())
                }
                try put(old, "old")
                try store.record(phone.entry(old, item.name), key)
                KeptLists.clear()
                KeptLists.opened(key, userId: server.session.userId)
                try put(new, "new")
                #expect(Offline.entries().first.flatMap(Offline.bytes) == Data("old".utf8))
                #expect(await vault.keptVersionMissing(server.f))
                server.intercept = { _, parts, _ in parts.contains("objects") || parts.contains("download") ? (500, ["message": "busy"]) : nil }
                #expect(await vault.refreshOffline([server.f]).isEmpty)
                #expect(Offline.entries().first.flatMap(Offline.bytes) == Data("new".utf8))
                // Where it came from is written down with it: no question for want of that.
                #expect(Offline.entries().first?.byLink == false)
                #expect(!store.has(old))
                #expect(await !vault.keptVersionMissing(server.f))
            }
        }
    }
}

extension KeptStoreTests.Phone {
    /* Its row, as the server gives it. */
    func row(_ place: KeptPlace, _ name: String, folder: Bool = false) -> Opened {
        let view = VersionView(id: place.versionId, objectId: "o", contentKeyEnvelope: "", status: "ready", contentSuite: 1, chunkCount: 1, contentNonce: "", plaintextSize: "3", ciphertextSize: "3", readyAt: nil)
        let node = NodeView(id: place.nodeId, workspaceId: place.workspaceId, parentId: "p", kind: folder ? "folder" : "file", keyEpoch: 1, parentKeyEpoch: 1, keyEnvelope: "", metadataVersion: 1,
                            metadataEnvelope: "", currentVersion: folder ? nil : view, trashedAt: nil, changeSeq: 1, createdAt: nil, updatedAt: nil)
        return Opened(node: node, metadata: NodeMetadata(name: name, mime: nil, size: 3, modified: nil, attributes: [:]), nodeKey: nil)
    }
}

extension Offline {
    /* An item as an earlier HushOS recorded it kept. */
    static func early(_ item: Opened, folder: String? = nil, family groupId: String? = nil, byDrive: Bool = false) -> Entry {
        Entry(id: item.id, name: item.name, versionId: item.node.currentVersion?.id ?? "", size: item.size, mime: item.metadata.mime, keptAt: "2026-12-01T00:00:00Z",
              workspaceId: item.node.workspaceId, folderId: folder, groupId: groupId?.lowercased(), byDrive: byDrive ? true : nil)
    }

    /* The same on whichever list counts, its file not here. */
    static func listEarly(_ item: Opened, folder: String? = nil) throws { try listEarly(early(item, folder: folder)) }
    static func listEarly(_ entry: Entry) throws { try #require(write(allEntries().filter { !$0.keptID.isSame(entry.keptID) } + [entry])) }

    /* As an earlier HushOS kept it: readable where its entry says, and on the list. */
    @discardableResult
    static func keepEarly(_ entry: Entry, _ bytes: Data) throws -> URL {
        let file = file(for: entry)
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try bytes.write(to: file)
        try listEarly(entry)
        return file
    }

    /* What a kept file says, sealed or readable, by what the list says of it; nil where it doesn't open. */
    static func bytes(_ entry: Entry) -> Data? {
        guard let entry = current(entry) else { return nil }
        guard entry.sealed == true else { return readable(entry).flatMap { try? Data(contentsOf: $0) } }
        guard let kept = KeptLists.sealed, let place = KeptPlace(entry), case .there(let copy) = kept.store.open(place, kept.key), let reader = try? copy.reader() else { return nil }
        return try? reader.readAt(offset: 0, length: reader.size())
    }
}

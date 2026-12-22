import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

/*
 * Kept files on the disk (KeptStore, docs/phone-lock-design.md section 3): the only copy of a file is never lost to a stop, to
 * an older list or to damage beside it, and a file the person removed never comes back. Android's KeptStoreTest is the same.
 */
@Suite struct KeptStoreTests {
    struct Stopped: Error {}

    /* One phone: its account, and a folder of its own in place of the app group's. */
    final class Phone {
        let home = FileManager.default.temporaryDirectory.appendingPathComponent("kept-store-\(UUID().uuidString)", isDirectory: true)
        let userId = UUID().uuidString.lowercased()
        let accountKey: Data
        let settings: SettingsKeyEnvelope
        let drive = UUID().uuidString.lowercased()
        /* A start late enough that nobody can still be writing the parts it finds. */
        let later = Date(timeIntervalSinceNow: 2 * 86_400)

        init() throws {
            accountKey = try randomBytes(length: 32)
            settings = try settingsKeyCreate(userId: userId, accountKey: accountKey).envelope
            try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true)
        }

        deinit { try? FileManager.default.removeItem(at: home) }

        var root: URL { home.appendingPathComponent("kept", isDirectory: true) }
        /* A store as the next start has it: nothing in memory, the kept key read from the disk. */
        func store(_ step: @escaping (String) throws -> Void = { _ in }) -> KeptStore { KeptStore(userId: userId, step: step) }
        func key() throws -> KeptFileKey { try store().makeKey(accountKey: accountKey, served: settings) }
        func path(_ name: String) -> URL { root.appendingPathComponent(name) }
        func control() -> RunControl { RunControl(watchdogMillis: 30_000, clock: nil) }

        func place(_ node: String = UUID().uuidString, family: String? = nil) throws -> KeptPlace {
            try #require(KeptPlace(workspace: drive, node: node, version: UUID().uuidString, family: family))
        }

        /* An object as the server stores one, and its card. */
        func seal(_ name: String, _ plain: Data, thumbnail: Data = Data()) throws -> (CopyCard, Data) {
            let content = try contentNew(workspaceId: drive, plaintextSize: UInt64(plain.count), thumbnailBytes: UInt32(thumbnail.count))
            var object = Data()
            for index in 0 ..< (try contentLayout(suite: content.suite, plaintextSize: content.plaintextSize, thumbnailBytes: content.thumbnailBytes)).chunkCount {
                let start = min(Int(index) * 8 * 1024 * 1024, plain.count)
                object.append(try chunkEncrypt(content: content, index: index, plaintext: plain.subdata(in: start ..< start + Int(chunkLength(plaintextSize: UInt64(plain.count), index: index)))))
            }
            if !thumbnail.isEmpty { object.append(try thumbnailEncrypt(content: content, thumbnail: thumbnail)) }
            return (CopyCard(content: content, name: name, mime: "text/plain", modified: "2026-12-22T10:00:00Z", sealedHere: false), object)
        }

        func entry(_ place: KeptPlace, _ name: String, folder: String? = nil) -> Offline.Entry {
            Offline.Entry(id: place.nodeId, name: name, versionId: place.versionId, size: nil, mime: nil, keptAt: "2026-12-22T10:00:00Z",
                          workspaceId: place.workspaceId, folderId: folder, groupId: place.groupId)
        }

        func keep(_ place: KeptPlace, _ text: String, name: String? = nil, step: @escaping (String) throws -> Void = { _ in }) throws {
            let key = try key()
            let store = store(step)
            let (card, object) = try seal(name ?? "\(text).txt", Data(text.utf8))
            try object.write(to: try store.partial(place))
            _ = try store.place(card, at: place, key, control())
            try store.record(entry(place, name ?? "\(text).txt"), key)
        }

        /* As far as a keep that stopped before the list named it. */
        func put(_ place: KeptPlace, _ text: String) throws {
            let (card, object) = try seal("\(text).txt", Data(text.utf8))
            try object.write(to: try store().partial(place))
            _ = try store().place(card, at: place, try key(), control())
        }

        func read(_ place: KeptPlace) throws -> String? {
            guard case .there(let copy) = store().open(place, try key()) else { return nil }
            let reader = try copy.reader()
            return String(decoding: try reader.readAt(offset: 0, length: reader.size()), as: UTF8.self)
        }

        func list() throws -> KeptList {
            guard case .there(let list) = store().openList(try key()) else { throw KeptDoubt.missing }
            return list
        }

        func named() throws -> Set<KeptPlace> { Set(try list().entries.compactMap(KeptPlace.init)) }

        func files() -> [String] {
            let walk = FileManager.default.enumerator(at: root, includingPropertiesForKeys: [.isRegularFileKey])
            return (walk?.compactMap { $0 as? URL } ?? []).filter { (try? $0.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true }.map(\.lastPathComponent).sorted()
        }

        func file(_ place: KeptPlace, _ name: String) -> URL { store().folder(place).appendingPathComponent(name) }
        func has(_ url: URL) -> Bool { FileManager.default.fileExists(atPath: url.path) }
        func clear() throws { try FileManager.default.removeItem(at: root) }
        func change(_ url: URL, _ at: Int, _ body: (inout UInt8) -> Void) throws {
            var bytes = [UInt8](try Data(contentsOf: url))
            body(&bytes[at])
            try Data(bytes).write(to: url)
        }
    }

    private func onPhone(_ body: (Phone) throws -> Void) throws {
        let phone = try Phone()
        try Offline.$home.withValue(phone.home) { try body(phone) }
    }

    private func doubt<T>(_ answer: KeptPresence<T>) -> KeptDoubt? {
        if case .cannotTell(let doubt) = answer { return doubt }
        return nil
    }

    /* Throws after `stop` steps, as a phone that goes off there. */
    private func stopping(at stop: Int) -> (String) throws -> Void {
        var at = 0
        return { _ in
            defer { at += 1 }
            if at == stop { throw Stopped() }
        }
    }

    @Test func aKeptFileOpensAfterARestartAndNothingOfItCanBeReadOnTheDisk() throws {
        try onPhone { phone in
            let place = try phone.place()
            try phone.keep(place, "the words inside", name: "Passport.txt")
            #expect(try phone.read(place) == "the words inside")
            #expect(try phone.list().entries.map(\.name) == ["Passport.txt"])
            #expect(phone.files() == ["card", "kept-key", "list", "object"])
            for url in [phone.file(place, "card"), phone.file(place, "object"), phone.root.appendingPathComponent("list"), phone.root.appendingPathComponent("kept-key")] {
                for word in ["Passport", "the words inside"] { #expect(try Data(contentsOf: url).range(of: Data(word.utf8)) == nil) }
            }
        }
    }

    @Test func aKeepStoppedAnywhereLeavesTheFileInItsOldVersionOrItsNewOneAndCanBeMadeAgain() throws {
        try onPhone { phone in
            let old = try phone.place()
            let new = try phone.place(old.nodeId)
            var steps = 0
            try phone.keep(old, "old")
            try phone.keep(new, "new") { _ in steps += 1 }
            #expect(steps > 8)
            for stop in 0 ..< steps {
                try phone.clear()
                try phone.keep(old, "old")
                #expect(throws: Stopped.self) { try phone.keep(new, "new", step: stopping(at: stop)) }
                // Never a card without its object: that would look like a damaged file.
                #expect(try phone.store().recover(try phone.key(), now: phone.later).unopened.isEmpty, "stopped at \(stop)")
                let kept = try #require(try phone.named().first)
                #expect(try phone.named().count == 1)
                #expect(try phone.read(kept) == (kept == old ? "old" : "new"), "stopped at \(stop)")
                #expect(!phone.files().contains { $0.hasSuffix(".part") }, "stopped at \(stop)")
                try phone.keep(new, "new")
                #expect(try phone.named() == [new])
                #expect(phone.files() == ["card", "kept-key", "list", "object"], "stopped at \(stop)")
            }
        }
    }

    @Test func aRemoveStoppedAnywhereNeverBringsTheFileBack() throws {
        try onPhone { phone in
            let place = try phone.place()
            let other = try phone.place()
            var done: [String] = []
            try phone.keep(place, "gone")
            try phone.store { done.append($0) }.remove(place, try phone.key())
            let noted = try #require(done.firstIndex(of: "move going"))
            let card = try #require(done.firstIndex(of: "delete card"))
            #expect(card > noted)
            #expect(try #require(done.firstIndex(of: "delete object")) > card)
            for stop in done.indices {
                try phone.clear()
                try phone.keep(other, "stays")
                try phone.keep(place, "gone")
                #expect(throws: Stopped.self) { try phone.store(stopping(at: stop)).remove(place, try phone.key()) }
                _ = try phone.store().recover(try phone.key())
                // Before it was written down nothing happened, and the file is whole; from then on it is gone, its bytes too.
                #expect(try phone.read(place) == (stop <= noted ? "gone" : nil), "stopped at \(stop)")
                #expect(try phone.named() == (stop <= noted ? [place, other] : [other]), "stopped at \(stop)")
                #expect(try phone.read(other) == "stays")
                if stop > noted { #expect(phone.files() == ["card", "kept-key", "list", "object"], "stopped at \(stop)") }
            }
        }
    }

    @Test func aFileKeptAgainAfterARemovalCutShortStays() throws {
        try onPhone { phone in
            let place = try phone.place()
            var done: [String] = []
            try phone.keep(place, "gone")
            try phone.store { done.append($0) }.remove(place, try phone.key())
            for stop in try #require(done.firstIndex(of: "move going")) + 1 ..< done.count {
                try phone.clear()
                try phone.keep(place, "gone")
                #expect(throws: Stopped.self) { try phone.store(stopping(at: stop)).remove(place, try phone.key()) }
                // Kept again in the same version before any start.
                try phone.keep(place, "again")
                _ = try phone.store().recover(try phone.key())
                #expect(try phone.read(place) == "again", "stopped at \(stop)")
                #expect(try phone.named() == [place], "stopped at \(stop)")
            }
        }
    }

    /* Two versions here, and no list to be read then or by the next start: neither comes back, and nothing else goes. */
    @Test(arguments: 0 ..< 4) func aRemoveWithoutItsListIsFinishedByTheNextStart(_ way: Int) throws {
        try onPhone { phone in
            let list = phone.path("list")
            var stop = 0
            while true {
                if phone.has(phone.root) { try phone.clear() }
                let old = try phone.place()
                let new = try phone.place(old.nodeId)
                let other = try phone.place()
                try phone.keep(old, "old")
                try phone.keep(other, "stays")
                try phone.put(new, "new")
                let key = way == 3 ? nil : try phone.key()
                if way == 2 { try phone.change(list, 5) { $0 ^= 1 } }
                var done: [String] = []
                var stopped = false
                do {
                    try phone.store { name in
                        if done.count == stop { throw Stopped() }
                        done.append(name)
                    }.remove(old, key)
                } catch is Stopped { stopped = true }
                if way == 0 { try phone.change(list, 5) { $0 ^= 1 } }
                if way == 1 { try FileManager.default.removeItem(at: list) }
                let found = try phone.store().recover(try phone.key())
                let written = done.contains("move going")
                if written { #expect(!found.adopted.contains { $0.item == old.item }, "stopped at \(stop)") }
                let here = Set(try phone.store().here().filter { try $0.item == old.item && phone.read($0) != nil })
                #expect(here == (written ? [] : [old, new]), "stopped at \(stop)")
                #expect(Set(try phone.named().map(\.item)) == (written ? [other.item] : [old.item, other.item]), "stopped at \(stop)")
                #expect(try phone.read(other) == "stays")
                #expect(!phone.files().contains("going"), "stopped at \(stop)")
                if !stopped { break }
                stop += 1
            }
            #expect(stop > 5)
        }
    }

    @Test func whatIsToGoIsTakenFromNoFileButItsOwn() throws {
        try onPhone { phone in
            let place = try phone.place()
            try phone.keep(place, "here")
            // Not written by HushOS: an id that is a path, beside one that is right. Neither is followed.
            let outside = phone.path("drives/outside/card")
            try FileManager.default.createDirectory(at: outside.deletingLastPathComponent(), withIntermediateDirectories: true)
            try Data("x".utf8).write(to: outside)
            func one(_ version: String) -> String { #"{"workspaceId":"\#(phone.drive)","nodeId":"\#(place.nodeId)","versionId":"\#(version)"}"# }
            for text in ["[\(one(place.versionId)),\(one("../../outside"))]", "{", ""] {
                try Data(text.utf8).write(to: phone.path("going"))
                _ = try phone.store().recover(try phone.key())
                #expect(phone.has(outside))
                #expect(try phone.read(place) == "here")
            }
            try phone.store().remove(place, try phone.key())
            #expect(try phone.read(place) == nil)
        }
    }

    @Test func whatIsHereIsKnownWithoutAKey() throws {
        try onPhone { phone in
            let (kept, broken) = (try phone.place(), try phone.place())
            let family = try phone.place(family: UUID().uuidString)
            try phone.keep(kept, "kept")
            try phone.keep(family, "family")
            try phone.keep(broken, "broken")
            try Data([1]).write(to: try phone.store().partial(try phone.place()))
            try phone.change(phone.file(broken, "card"), 1) { $0 ^= 1 }
            try FileManager.default.removeItem(at: phone.path("kept-key"))
            #expect(Set(try phone.store().here()) == [kept, family, broken])
            // One whose removal was cut short is no longer to be shown.
            #expect(throws: Stopped.self) { try phone.store { if $0 == "delete card" { throw Stopped() } }.remove(broken, nil) }
            #expect(phone.has(phone.file(broken, "card")))
            #expect(Set(try phone.store().here()) == [kept, family])
        }
    }

    @Test func aNewerVersionJustPutInItsPlaceIsNotTakenForAnOlderOne() throws {
        try onPhone { phone in
            let first = try phone.place()
            let (second, third) = (try phone.place(first.nodeId), try phone.place(first.nodeId))
            try phone.keep(first, "first")
            try phone.put(second, "second")
            try phone.put(third, "third")
            for (index, place) in [first, second, third].enumerated() {
                try FileManager.default.setAttributes([.modificationDate: Date(timeIntervalSince1970: 1_000_000_000 + Double(index))], ofItemAtPath: phone.file(place, "card").path)
            }
            try phone.store().record(phone.entry(second, "second.txt"), try phone.key())
            #expect(try phone.named() == [second])
            #expect(try phone.read(third) == "third")
            try phone.store().record(phone.entry(third, "third.txt"), try phone.key())
            #expect(try phone.named() == [third])
            #expect(try phone.store().here() == [third])
        }
    }

    /* Which of two put there in the same moment is the newer can't be told: neither takes the other. */
    @Test func aVersionPutInItsPlaceInTheSameMomentIsNotTakenForAnOlderOne() throws {
        try onPhone { phone in
            let first = try phone.place()
            let second = try phone.place(first.nodeId)
            try phone.put(first, "first")
            try phone.put(second, "second")
            for place in [first, second] {
                try FileManager.default.setAttributes([.modificationDate: Date(timeIntervalSince1970: 1_000_000_000)], ofItemAtPath: phone.file(place, "card").path)
            }
            try phone.store().record(phone.entry(first, "first.txt"), try phone.key())
            #expect(try phone.read(second) == "second")
            try phone.store().record(phone.entry(second, "second.txt"), try phone.key())
            #expect(try phone.named() == [second])
            #expect(try phone.read(second) == "second")
        }
    }

    @Test func aDamagedFileWithNothingInItIsDamagedToo() throws {
        try onPhone { phone in
            let place = try phone.place()
            try phone.keep(place, "")
            #expect(try phone.read(place) == "")
            try phone.change(phone.file(place, "object"), 0) { $0 ^= 1 }
            #expect(doubt(phone.store().open(place, try phone.key())) == .damaged)
            let other = try phone.place()
            let (card, object) = try phone.seal("empty.txt", Data())
            try object.write(to: try phone.store().partial(other))
            try phone.change(phone.file(other, "object.part"), 0) { $0 ^= 1 }
            #expect { try phone.store().place(card, at: other, try phone.key(), phone.control()) } throws: { if case CoreError.Sealed = $0 { true } else { false } }
            #expect(!phone.has(phone.file(other, "card")))
        }
    }

    /* A delete that wasn't on the disk yet when the phone went off: what is read there again names nothing. */
    @Test func aNoteOfWhatWentThatComesBackTakesNoFileKeptSince() throws {
        try onPhone { phone in
            let place = try phone.place()
            try phone.keep(place, "gone")
            #expect(throws: Stopped.self) { try phone.store { if $0 == "delete going" { throw Stopped() } }.remove(place, try phone.key()) }
            let left = try Data(contentsOf: phone.path("going"))
            try phone.keep(place, "again")
            #expect(!phone.has(phone.path("going")))
            try left.write(to: phone.path("going"))
            _ = try phone.store().recover(try phone.key())
            #expect(try phone.read(place) == "again")
            #expect(!phone.has(phone.path("going")))
        }
    }

    /* A file kept before is still readable, and only its entry is the sealed list's: nothing done to a pair of it takes that away. */
    @Test func theEntryOfAFileThatIsntSealedYetIsLeftAlone() throws {
        try onPhone { phone in
            let old = try phone.place()
            let new = try phone.place(old.nodeId)
            let readable = phone.entry(old, "Old.txt")
            try phone.store().change(try phone.key()) { $0.entries = [readable] }
            try phone.put(new, "new")
            try phone.store().remove(new, try phone.key())
            #expect(try phone.list().entries == [readable])
            #expect(try phone.store().here().isEmpty)
            // Kept in its new version after all, by a keep or by a start that finds it: its entry says that it is sealed.
            for start in [false, true] {
                try phone.store().change(try phone.key()) { $0.entries = [readable] }
                try phone.put(new, "new")
                if start { _ = try phone.store().recover(try phone.key()) } else { try phone.store().record(phone.entry(new, "new.txt"), try phone.key()) }
                #expect(try phone.named() == [new])
                #expect(try phone.list().entries.map(\.sealed) == [true])
            }
        }
    }

    /* Damage in the middle, which opening a file by its ends doesn't see. */
    @Test func aFreshCopyTakesThePlaceOfOneDamagedInTheMiddle() throws {
        try onPhone { phone in
            let plain = Data(repeating: 7, count: 16 * 1024 * 1024 + 10)
            let fetched = try phone.seal("long.bin", plain)
            // The same object again, as the server has it; and the version sealed anew.
            for again in [fetched, try phone.seal("long.bin", plain)] {
                if phone.has(phone.root) { try phone.clear() }
                let place = try phone.place()
                func put(_ of: (CopyCard, Data)) throws -> KeptStore.Copy {
                    try of.1.write(to: try phone.store().partial(place))
                    return try phone.store().place(of.0, at: place, try phone.key(), phone.control())
                }
                _ = try put(fetched)
                try phone.change(phone.file(place, "object"), 9 * 1024 * 1024) { $0 ^= 1 }
                guard case .there = phone.store().open(place, try phone.key()) else { Issue.record("the damage was seen at once"); return }
                try KeptStore.whole(try put(again), phone.control())
                #expect(phone.files() == ["card", "kept-key", "list", "object"])
            }
        }
    }

    @Test func theSameObjectFetchedAgainLeavesTheFileWholeWhereverItStops() throws {
        try onPhone { phone in
            let place = try phone.place()
            let (card, object) = try phone.seal("here.txt", Data("here".utf8))
            func again(_ step: @escaping (String) throws -> Void = { _ in }) throws {
                try object.write(to: try phone.store().partial(place))
                _ = try phone.store(step).place(card, at: place, try phone.key(), phone.control())
            }
            try again()
            try phone.store().record(phone.entry(place, "here.txt"), try phone.key())
            var steps = 0
            try again { _ in steps += 1 }
            #expect(steps > 2)
            for stop in 0 ..< steps {
                #expect(throws: Stopped.self) { try again(stopping(at: stop)) }
                #expect(try phone.store().recover(try phone.key(), now: phone.later) == KeptStore.Recovered(), "stopped at \(stop)")
                #expect(try phone.read(place) == "here", "stopped at \(stop)")
            }
        }
    }

    @Test func aListWithMoreInItThanThisHushOSKnowsIsLeftAlone() throws {
        try onPhone { phone in
            let place = try phone.place()
            try phone.keep(place, "here")
            let list = phone.path("list")
            var contents = try #require(try JSONSerialization.jsonObject(with: try JSONEncoder().encode(try phone.list())) as? [String: Any])
            (contents["version"], contents["more"]) = (2, "x")
            let later = try phone.key().sealList(contents: try JSONSerialization.data(withJSONObject: contents))
            try later.write(to: list)
            #expect(doubt(phone.store().openList(try phone.key())) == .newer)
            #expect(throws: KeptDoubt.newer) { try phone.store().recover(try phone.key()) }
            #expect(throws: KeptDoubt.newer) { try phone.store().record(phone.entry(place, "here.txt"), try phone.key()) }
            #expect(try Data(contentsOf: list) == later)
            // The person's own Remove still goes through, and doesn't write over it either.
            try phone.store().remove(place, try phone.key())
            #expect(try phone.read(place) == nil)
            #expect(try Data(contentsOf: list) == later)
        }
    }

    @Test func aVersionThatIsHereAndWholeIsNotWrittenOver() throws {
        try onPhone { phone in
            let place = try phone.place()
            try phone.keep(place, "here")
            let object = try Data(contentsOf: phone.file(place, "object"))
            try phone.keep(place, "here")
            #expect(try Data(contentsOf: phone.file(place, "object")) == object)
            #expect(phone.files() == ["card", "kept-key", "list", "object"])
        }
    }

    @Test func theListNeverNamesAFileThatIsntHere() throws {
        try onPhone { phone in
            let here = try phone.place()
            let missing = try phone.place(here.nodeId)
            try phone.keep(here, "here")
            #expect(throws: KeptDoubt.missing) { try phone.store().record(phone.entry(missing, "missing.txt"), try phone.key()) }
            #expect(try phone.named() == [here])
            #expect(try phone.read(here) == "here")
            // Here and damaged is another answer than not here.
            try phone.change(phone.file(here, "object"), 3) { $0 ^= 1 }
            #expect(throws: KeptDoubt.damaged) { try phone.store().record(phone.entry(here, "here.txt"), try phone.key()) }
        }
    }

    @Test func aDamagedListIsPutTogetherAgainOnlyOnceACardOpens() throws {
        try onPhone { phone in
            let good = try phone.place()
            let broken = try phone.place()
            let list = phone.root.appendingPathComponent("list")
            try phone.keep(good, "good")
            try phone.keep(broken, "broken")
            try phone.change(phone.file(broken, "object"), 3) { $0 ^= 1 }
            try phone.change(list, 5) { $0 ^= 1 }
            #expect(doubt(phone.store().openList(try phone.key())) == .damaged)
            #expect(throws: KeptDoubt.damaged) { try phone.keep(try phone.place(), "more") }
            #expect(try phone.store().recover(try phone.key()) == KeptStore.Recovered(adopted: [good], unopened: [broken: .damaged]))
            #expect(try phone.named() == [good])
            // With no card that opens, the key may be the wrong one: the list stays as it is.
            try phone.change(phone.file(good, "object"), 3) { $0 ^= 1 }
            try phone.change(list, 5) { $0 ^= 1 }
            let bytes = try Data(contentsOf: list)
            #expect(throws: KeptDoubt.damaged) { try phone.store().recover(try phone.key()) }
            #expect(try Data(contentsOf: list) == bytes)
        }
    }

    @Test func anOlderListPutBackLosesNoFile() throws {
        try onPhone { phone in
            let changed = try phone.place()
            let newer = try phone.place(changed.nodeId)
            let later = try phone.place()
            let list = phone.root.appendingPathComponent("list")
            try phone.keep(changed, "first")
            let older = try Data(contentsOf: list)
            try phone.keep(newer, "second")
            try phone.keep(later, "later")
            try older.write(to: list)
            #expect(Set(try phone.store().recover(try phone.key()).adopted) == [newer, later])
            #expect(try phone.named() == [newer, later])
            #expect(try phone.read(newer) == "second")
            #expect(try phone.read(later) == "later")
            #expect(try phone.store().recover(try phone.key()) == KeptStore.Recovered())
        }
    }

    @Test func ofTwoVersionsTheListKnowsNeitherOfTheNewestIsKept() throws {
        try onPhone { phone in
            for newest in 0 ... 1 {
                if phone.has(phone.root) { try phone.clear() }
                let first = try phone.place()
                let both = [first, try phone.place(first.nodeId)]
                for (index, place) in both.enumerated() {
                    try phone.put(place, "version \(index)")
                    let at = Date(timeIntervalSince1970: index == newest ? 2_000_000_000 : 1_000_000_000)
                    try FileManager.default.setAttributes([.modificationDate: at], ofItemAtPath: phone.file(place, "card").path)
                }
                #expect(try phone.store().recover(try phone.key()).adopted == [both[newest]])
                #expect(try phone.named() == [both[newest]])
                #expect(try phone.read(both[1 - newest]) == "version \(1 - newest)")
            }
        }
    }

    @Test func anOlderVersionNeverTakesThePlaceOfOneALaterHushOSSealed() throws {
        try onPhone { phone in
            let kept = try phone.place()
            let older = try phone.place(kept.nodeId)
            try phone.keep(kept, "kept")
            try phone.change(phone.file(kept, "card"), 0) { $0 = 2 }
            try phone.put(older, "older")
            #expect(try phone.store().recover(try phone.key()) == KeptStore.Recovered(adopted: [], unopened: [kept: .newer]))
            #expect(try phone.named() == [kept])
        }
    }

    @Test func noListBesideCardsIsNeverAnEmptyOne() throws {
        try onPhone { phone in
            let place = try phone.place()
            let broken = try phone.place()
            try phone.keep(place, "here")
            try phone.keep(broken, "broken")
            try phone.change(phone.file(broken, "object"), 3) { $0 ^= 1 }
            try FileManager.default.removeItem(at: phone.root.appendingPathComponent("list"))
            #expect(doubt(phone.store().openList(try phone.key())) == .missing)
            #expect(throws: KeptDoubt.missing) { try phone.store().change(try phone.key()) { $0.entries = [] } }
            let found = try phone.store().recover(try phone.key())
            #expect(found.adopted == [place])
            #expect(found.unopened == [broken: .damaged])
            #expect(try phone.list().entries.map(\.name) == ["here.txt"])
            #expect(try phone.read(place) == "here")
            #expect(phone.has(phone.file(broken, "object")) && phone.has(phone.file(broken, "card")))
        }
    }

    @Test(arguments: ["object", "card"]) func damageDeletesNothingAndOnlyTheOwnRemoveDoes(_ name: String) throws {
        try onPhone { phone in
            let place = try phone.place()
            try phone.keep(place, "damaged")
            try phone.change(phone.file(place, name), 1) { $0 ^= 1 }
            #expect(try phone.store().recover(try phone.key()).unopened == [place: .damaged])
            #expect(try phone.named() == [place])
            #expect(phone.has(phone.file(place, "object")) && phone.has(phone.file(place, "card")))
            try phone.store().remove(place, try phone.key())
            #expect(phone.files() == ["kept-key", "list"])
        }
    }

    @Test func aDamagedFileGivesWayToTheSameVersionFetchedAgainButNeverToADamagedOne() throws {
        try onPhone { phone in
            let place = try phone.place()
            try phone.keep(place, "whole")
            try phone.change(phone.file(place, "object"), 3) { $0 ^= 1 }
            let before = try Data(contentsOf: phone.file(place, "object"))
            let (card, object) = try phone.seal("whole.txt", Data("whole".utf8), thumbnail: Data(repeating: 7, count: 40))
            for at in [3, object.count - 3] {
                let made = try phone.store().partial(place)
                try object.write(to: made)
                try phone.change(made, at) { $0 ^= 1 }
                #expect(throws: (any Error).self, "byte \(at)") { try phone.store().place(card, at: place, try phone.key(), phone.control()) }
                #expect(try Data(contentsOf: phone.file(place, "object")) == before)
            }
            try object.write(to: try phone.store().partial(place))
            _ = try phone.store().place(card, at: place, try phone.key(), phone.control())
            #expect(try phone.read(place) == "whole")
        }
    }

    @Test func whatALaterHushOSWroteIsNeitherWrittenOverNorDeleted() throws {
        try onPhone { phone in
            let old = try phone.place()
            let new = try phone.place(old.nodeId)
            let list = phone.root.appendingPathComponent("list")
            let file = phone.root.appendingPathComponent("kept-key")
            try phone.keep(old, "old")
            try phone.change(phone.file(old, "card"), 0) { $0 = 2 }
            let card = try Data(contentsOf: phone.file(old, "card"))
            #expect(throws: KeptDoubt.newer) { try phone.keep(old, "again") }
            try phone.keep(new, "new")
            #expect(try Data(contentsOf: phone.file(old, "card")) == card)
            #expect(try phone.store().recover(try phone.key()).unopened == [old: .newer])

            try phone.change(list, 0) { $0 = 2 }
            let later = try Data(contentsOf: list)
            #expect(doubt(phone.store().openList(try phone.key())) == .newer)
            #expect(throws: KeptDoubt.newer) { try phone.store().recover(try phone.key()) }
            #expect(throws: KeptDoubt.newer) { try phone.keep(try phone.place(), "more") }
            #expect(try Data(contentsOf: list) == later)

            try Data(String(decoding: try Data(contentsOf: file), as: UTF8.self).replacing(",1,", with: ",2,", maxReplacements: 1).utf8).write(to: file)
            let key = try Data(contentsOf: file)
            #expect(doubt(phone.store().openKey(accountKey: phone.accountKey)) == .newer)
            #expect(throws: KeptDoubt.newer) { try phone.key() }
            #expect(throws: KeptDoubt.newer) { try phone.store().renewKey(accountKey: phone.accountKey, served: phone.settings) }
            #expect(try Data(contentsOf: file) == key)
        }
    }

    @Test func aDiskThatDoesntAnswerIsNotNothing() throws {
        try onPhone { phone in
            let place = try phone.place()
            try phone.keep(place, "kept")
            let key = try phone.key()
            // A folder where a file was: there, and it can't be read.
            for name in ["list", "kept-key"] {
                let url = phone.root.appendingPathComponent(name)
                let bytes = try Data(contentsOf: url)
                try FileManager.default.removeItem(at: url)
                try FileManager.default.createDirectory(at: url, withIntermediateDirectories: false)
                if name == "list" {
                    #expect(doubt(phone.store().openList(key)) == .unreadable)
                    #expect(throws: KeptDoubt.unreadable) { try phone.store().recover(key) }
                } else {
                    #expect(doubt(phone.store().openKey(accountKey: phone.accountKey)) == .unreadable)
                    #expect(throws: KeptDoubt.unreadable) { try phone.key() }
                }
                try FileManager.default.removeItem(at: url)
                try bytes.write(to: url)
            }
            #expect(try phone.read(place) == "kept")
        }
    }

    @Test func theKeptKeyIsMadeOnceAndNeverAgainBesideACard() throws {
        try onPhone { phone in
            guard case .none = phone.store().openKey(accountKey: phone.accountKey) else { Issue.record("a key where none is"); return }
            let place = try phone.place()
            let url = phone.root.appendingPathComponent("kept-key")
            try phone.keep(place, "kept")
            let file = try Data(contentsOf: url)
            _ = try phone.key()
            #expect(try Data(contentsOf: url) == file)
            try FileManager.default.removeItem(at: url)
            #expect(doubt(phone.store().openKey(accountKey: phone.accountKey)) == .missing)
            #expect(throws: KeptDoubt.missing) { try phone.key() }
            // One that doesn't open is no different, until its last card is gone by the person's own Remove.
            try Data("[]".utf8).write(to: url)
            #expect(throws: KeptDoubt.damaged) { try phone.key() }
            try phone.store().remove(place, nil)
            // Written down until the list, which nothing can read here, no longer names it.
            #expect(phone.files() == ["going", "kept-key", "list"])
            try phone.keep(place, "again")
            #expect(try phone.read(place) == "again")
            #expect(phone.files() == ["card", "kept-key", "list", "object"])
        }
    }

    @Test func aChangedAccountKeyLosesNothing() throws {
        try onPhone { phone in
            let place = try phone.place()
            try phone.keep(place, "kept")
            let next = try randomBytes(length: 32)
            let url = phone.root.appendingPathComponent("kept-key")
            #expect(doubt(phone.store().openKey(accountKey: next)) == .needsSettingsKey)
            #expect(throws: KeptDoubt.needsSettingsKey) { try phone.store().makeKey(accountKey: next, served: phone.settings) }
            let rewrapped = try settingsKeyRewrap(userId: phone.userId, oldRoot: phone.accountKey, newRoot: next, envelope: phone.settings)
            let key = try phone.store().renewKey(accountKey: next, served: rewrapped)
            guard case .there = phone.store().openKey(accountKey: next), case .there = phone.store().open(place, key), case .there(let list) = phone.store().openList(key) else {
                Issue.record("not there any more")
                return
            }
            #expect(list.entries.map(\.name) == ["kept.txt"])
            // Another settings key: the file stays as it is.
            let file = try Data(contentsOf: url)
            let other = try settingsKeyCreate(userId: phone.userId, accountKey: next).envelope
            #expect(throws: KeptDoubt.damaged) { try phone.store().renewKey(accountKey: next, served: other) }
            #expect(try Data(contentsOf: url) == file)
        }
    }

    @Test func aStartThrowsAwayWhatNobodyIsWritingAndLeavesAFamilyBeingRemovedAlone() throws {
        try onPhone { phone in
            let family = UUID().uuidString.lowercased()
            let (coming, left, bare) = (try phone.place(), try phone.place(), try phone.place())
            let leaving = try phone.place(family: family)
            try phone.keep(leaving, "family")
            let key = try phone.key()
            // Written to an hour ago, by an extension the app knows nothing of; and two days ago.
            let extensions = try phone.place()
            for place in [coming, left, bare, extensions] {
                try Data([1]).write(to: try phone.store().partial(place))
                try FileManager.default.setAttributes([.modificationDate: Date(timeIntervalSinceNow: place == extensions ? -3600 : -2 * 86_400)], ofItemAtPath: phone.file(place, "object.part").path)
            }
            // An object whose card never came: nothing can open it.
            try FileManager.default.moveItem(at: phone.file(bare, "object.part"), to: phone.file(bare, "object"))
            try FileManager.default.removeItem(at: phone.root.appendingPathComponent("list"))
            let found = try phone.store().recover(key, coming: { $0 == coming }, leaving: { $0 == family && $1 == phone.drive })
            #expect(found == KeptStore.Recovered())
            #expect(phone.has(phone.file(coming, "object.part")))
            #expect(phone.has(phone.file(extensions, "object.part")))
            #expect(!phone.has(phone.store().folder(left)))
            #expect(!phone.has(phone.store().folder(bare)))
            #expect(phone.has(phone.file(leaving, "card")))
            #expect(try phone.list().entries.isEmpty)
            // Not being removed after all: it is the family's again.
            #expect(try phone.store().recover(key).adopted == [leaving])
            #expect(try phone.list().entries.map(\.groupId) == [family])
        }
    }

    @Test func oneIdInTwoDrivesOrFamiliesIsTwoFiles() throws {
        try onPhone { phone in
            let own = try phone.place()
            let family = try #require(KeptPlace(workspace: phone.drive, node: own.nodeId, version: own.versionId, family: UUID().uuidString))
            let shared = try #require(KeptPlace(workspace: UUID().uuidString, node: own.nodeId, version: own.versionId))
            try phone.keep(own, "own")
            try phone.keep(family, "family")
            #expect(try phone.read(shared) == nil)
            try phone.store().remove(shared, try phone.key())
            #expect(try phone.read(own) == "own")
            try phone.store().remove(own, try phone.key())
            #expect(try phone.read(own) == nil)
            #expect(try phone.read(family) == "family")
            #expect(try phone.named() == [family])
        }
    }

    @Test func anIdThatIsNoIdNamesNoPlace() {
        let id = UUID().uuidString
        for bad in ["", "..", "../\(id)", "\(id)/..", "x"] {
            #expect(KeptPlace(workspace: bad, node: id, version: id) == nil)
            #expect(KeptPlace(workspace: id, node: bad, version: id) == nil)
            #expect(KeptPlace(workspace: id, node: id, version: bad) == nil)
            #expect(KeptPlace(workspace: id, node: id, version: id, family: bad) == nil)
        }
        #expect(KeptPlace(workspace: id, node: id, version: id, family: id) == KeptPlace(workspace: id.lowercased(), node: id.lowercased(), version: id.lowercased(), family: id.lowercased()))
    }

    @Test func theListComesBackWithEverythingInIt() throws {
        try onPhone { phone in
            let folder = Offline.KeptFolder(id: UUID().uuidString, name: "Holiday", workspaceId: phone.drive, keptAt: "2026-12-22T10:00:00Z", groupId: UUID().uuidString)
            let failure = Offline.KeepFailure(fileId: "f", folderId: folder.id, reason: "No room.", attempts: 2, retryAt: Date(timeIntervalSince1970: 99), groupId: nil, workspaceId: phone.drive)
            let list = KeptList(entries: [phone.entry(try phone.place(), "a", folder: folder.id)], folders: [folder], failures: ["f": failure])
            try phone.store().change(try phone.key()) { $0 = list }
            #expect(try phone.list() == list)
        }
    }
}

import Foundation
import HushOSCore
import os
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
        let userId: String
        let accountKey: Data
        let settings: SettingsKeyEnvelope
        let drive: String
        /* A start late enough that nobody can still be writing the parts it finds. */
        let later = Date(timeIntervalSinceNow: 2 * 86_400)

        init(userId: String = UUID().uuidString.lowercased(), drive: String = UUID().uuidString.lowercased()) throws {
            (self.userId, self.drive) = (userId, drive)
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
        func seal(_ name: String, _ plain: Data, thumbnail: Data = Data(), suite: UInt32? = nil, in workspace: String? = nil) throws -> (CopyCard, Data) {
            var content = try contentNew(workspaceId: workspace ?? drive, plaintextSize: UInt64(plain.count), thumbnailBytes: UInt32(thumbnail.count))
            if let suite { content.suite = suite }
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
            try keep(place, Data(text.utf8), name: name ?? "\(text).txt", step: step)
        }

        func keep(_ place: KeptPlace, _ bytes: Data, name: String, step: @escaping (String) throws -> Void = { _ in }) throws {
            let key = try key()
            let store = store(step)
            let (card, object) = try seal(name, bytes)
            try object.write(to: try store.partial(place, card.content))
            _ = try store.place(card, at: place, key, control())
            try store.record(entry(place, name), key)
        }

        /* As far as a keep that stopped before the list named it. */
        func put(_ place: KeptPlace, _ text: String) throws {
            let (card, object) = try seal("\(text).txt", Data(text.utf8))
            try object.write(to: try store().partial(place, card.content))
            _ = try store().place(card, at: place, try key(), control())
        }

        func age(_ part: URL, days: Double) throws {
            try FileManager.default.setAttributes([.modificationDate: Date(timeIntervalSinceNow: -days * 86_400)], ofItemAtPath: part.path)
        }

        /* What is unfinished here. */
        func parts() -> [URL] {
            (FileManager.default.enumerator(at: root, includingPropertiesForKeys: nil)?.allObjects as? [URL] ?? []).filter { $0.pathExtension == "part" }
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
                #expect(!phone.files().contains { $0 == "card.part" || $0 == "list.part" }, "stopped at \(stop)")
                try phone.keep(new, "new")
                #expect(try phone.named() == [new])
                #expect(phone.files() == ["card", "kept-key", "list", "object"], "stopped at \(stop)")
            }
        }
    }

    /*
     * A card sealed again under its file's new name, stopped anywhere: the old card or the new one, and the copy as it was. Its date
     * stays to the last digit, for that is what says which of two versions came later. Fails if a rename could cost the file.
     */
    @Test func aCardRenewedAndStoppedAnywhereKeepsItsFile() throws {
        try onPhone { phone in
            let place = try phone.place()
            var steps = 0, at = 0
            func seen() -> timespec { var info = stat(); stat(phone.file(place, "card").path, &info); return info.st_mtimespec }
            func renew(_ step: @escaping (String) throws -> Void) throws {
                try phone.store(step).renew(place, try phone.key()) { ($0.name, $0.metadataVersion, $0.sealedHere) = ("new", 4, true); return true }
            }
            repeat {
                if phone.has(phone.root) { try phone.clear() }
                try phone.keep(place, "text", name: "old")
                let before = seen()
                let stop = at
                var done = 0
                do { try renew { _ in defer { done += 1 }; if stop > 0, done == stop - 1 { throw Stopped() } } } catch is Stopped {}
                if stop == 0 { steps = done }
                _ = try phone.store().recover(try phone.key(), now: phone.later)
                let card = try #require(try phone.store().held(place, try phone.key())).card
                #expect(["old", "new"].contains(card.name) && (card.name == "new") == (card.metadataVersion == 4), "stopped at \(stop)")
                if stop == 0 { #expect(card.name == "new") }
                #expect(!card.sealedHere, "what the object is was changed with the name")
                let after = seen()
                #expect(before.tv_sec == after.tv_sec && before.tv_nsec == after.tv_nsec, "stopped at \(stop)")
                #expect(try phone.read(place) == "text")
                #expect(phone.files() == ["card", "kept-key", "list", "object"], "stopped at \(stop)")
                at += 1
            } while at <= steps
            #expect(steps >= 2)

            // One on its way out gets no new card.
            #expect(throws: Stopped.self) { try phone.store { if $0 == "delete card" { throw Stopped() } }.remove(place, try phone.key()) }
            try renew { _ in Issue.record("a file being removed was written to") }
            #expect(try phone.store().held(place, try phone.key())?.card.name == nil, "and it isn't opened")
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
            try Data([1]).write(to: try phone.store().partial(try phone.place(), try phone.seal("x", Data([1])).0.content))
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
            try object.write(to: try phone.store().partial(other, card.content))
            try phone.change(try #require(phone.parts().first), 0) { $0 ^= 1 }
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
                    try of.1.write(to: try phone.store().partial(place, of.0.content))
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
                try object.write(to: try phone.store().partial(place, card.content))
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
            try phone.change(phone.file(kept, "card"), 0) { $0 = 3 }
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
                let made = try phone.store().partial(place, card.content)
                try object.write(to: made)
                try phone.change(made, at) { $0 ^= 1 }
                #expect(throws: (any Error).self, "byte \(at)") { try phone.store().place(card, at: place, try phone.key(), phone.control()) }
                #expect(try Data(contentsOf: phone.file(place, "object")) == before)
            }
            try object.write(to: try phone.store().partial(place, card.content))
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
            try phone.change(phone.file(old, "card"), 0) { $0 = 3 }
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
            // With the last card gone it opened nothing any more, and must not keep anything new from being kept.
            try phone.store().remove(place, nil)
            _ = try phone.store().renewKey(accountKey: next, served: other)
            guard case .there = phone.store().openKey(accountKey: next) else { Issue.record("no new key"); return }
        }
    }

    /*
     * A version is being sealed, or comes down, while another of the same file does: neither is taken from the other. Only what a
     * download that isn't under way left goes. Fails if a file on its way in is deleted, so that its keep never comes to an end.
     */
    @Test func whatIsOnItsWayInIsNobodyElsesToDelete() throws {
        try onPhone { phone in
            let old = try phone.place(), new = try phone.place(old.nodeId)
            func begin(_ place: KeptPlace, here: Bool = false) throws -> URL {
                let part = try phone.store().partial(place, try phone.seal("x", Data([1])).0.content, here: here)
                try Data([1]).write(to: part)
                return part
            }
            var parts: [URL] = []
            try KeptLists.whileComing(new) {
                try KeptLists.whileComing(old) { parts = [try begin(old), try begin(new), try begin(old, here: true)] }
                #expect(parts.map(phone.has) == [true, true, true])
                // Asked for twice, and one of the two is done.
                KeptLists.whileComing(new) {}
                _ = try begin(try phone.place(old.nodeId))
                #expect(parts.map(phone.has) == [false, true, true])
                // Nor does a start take it, however long it has been coming.
                try phone.age(parts[1], days: 31)
                _ = try phone.store().recover(try phone.key())
                #expect(phone.has(parts[1]))
            }
            _ = try begin(try phone.place(old.nodeId))
            #expect(!phone.has(parts[1]))
        }
    }

    @Test func aStartThrowsAwayWhatNobodyIsWritingAndLeavesAFamilyBeingRemovedAlone() throws {
        try onPhone { phone in
            let family = UUID().uuidString.lowercased()
            let (coming, left, bare) = (try phone.place(), try phone.place(), try phone.place())
            let leaving = try phone.place(family: family)
            try phone.keep(leaving, "family")
            let key = try phone.key()
            let content = try phone.seal("x", Data([1])).0.content
            let parts = try [coming, left].map { place in
                let part = try phone.store().partial(place, content)
                try Data([1]).write(to: part)
                try phone.age(part, days: 31)
                return part
            }
            // An object whose card never came: nothing can open it.
            try FileManager.default.createDirectory(at: phone.store().folder(bare), withIntermediateDirectories: true)
            try Data([1]).write(to: phone.file(bare, "object"))
            try FileManager.default.removeItem(at: phone.root.appendingPathComponent("list"))
            let found = try phone.store().recover(key, coming: { $0 == coming }, leaving: { $0 == family && $1 == phone.drive })
            #expect(found == KeptStore.Recovered())
            #expect(phone.has(parts[0]))
            #expect(!phone.has(phone.store().folder(left)))
            #expect(!phone.has(phone.store().folder(bare)))
            #expect(phone.has(phone.file(leaving, "card")))
            #expect(try phone.list().entries.isEmpty)
            // Not being removed after all: it is the family's again.
            #expect(try phone.store().recover(key).adopted == [leaving])
            #expect(try phone.list().entries.map(\.groupId) == [family])
        }
    }

    // MARK: A readable copy, for what takes only a file

    private let gate = FamilyCopyGate(workspace: nil, generation: 0, account: CopyEpoch(), epoch: 0)

    @Test func aSealedFileIsCopiedOutWhole() async throws {
        try await onPhone { phone in
            let place = try phone.place(), out = phone.home.appendingPathComponent("opened/long.bin")
            try phone.keep(place, Self.long, name: "long.bin")
            KeptLists.opened(try phone.key(), userId: phone.userId)
            let entry = try #require(Offline.allEntries().first)
            #expect(try await Offline.copySealed(KeptPlace(entry), to: out, gate: gate))
            #expect(try Data(contentsOf: out) == Self.long)
            #expect(try FileManager.default.contentsOfDirectory(atPath: out.deletingLastPathComponent().path) == ["long.bin"])
        }
    }

    /*
     * The page and Send a copy both want the file, or it is opened twice: the second is done while the first is still writing,
     * and both are whole. Fails if one goes on writing into the other's.
     */
    @Test func twoCopiesOfOneFileAtOnceAreBothWhole() async throws {
        try await onPhone { phone in
            let place = try phone.place(), out = phone.home.appendingPathComponent("opened/long.bin"), gate = gate, begun = Last(), go = Last()
            try phone.keep(place, Self.long, name: "long.bin")
            KeptLists.opened(try phone.key(), userId: phone.userId)
            let late = Date(timeIntervalSinceNow: 60)
            let first = Task {
                try await Offline.copySealed(place, to: out, gate: gate) { at in
                    begun.value = at
                    while go.value == 0, Date() < late { usleep(1000) }
                }
            }
            defer { go.value = 1 }
            while begun.value == 0, Date() < late { try await Task.sleep(for: .milliseconds(1)) }
            try #require(begun.value > 0, "the first copy never began")
            let second = try? await Offline.copySealed(place, to: out, gate: gate)
            let early = try? Data(contentsOf: out)
            go.value = 1
            #expect(try await first.value)
            #expect(second == true && early == Self.long)
            #expect(try Data(contentsOf: out) == Self.long)
            #expect(try FileManager.default.contentsOfDirectory(atPath: out.deletingLastPathComponent().path) == ["long.bin"])
        }
    }

    /* Damage behind its first piece, which only the reading finds: no half of it is handed on, and it may be fetched again. */
    @Test func aDamagedFileIsNeverCopiedOutInPart() async throws {
        try await onPhone { phone in
            let place = try phone.place(), out = phone.home.appendingPathComponent("opened/long.bin")
            try phone.keep(place, Self.long, name: "long.bin")
            try phone.change(phone.file(place, "object"), 9 * 1024 * 1024) { $0 ^= 1 }
            KeptLists.opened(try phone.key(), userId: phone.userId)
            let entry = try #require(Offline.allEntries().first)
            #expect(try await !Offline.copySealed(KeptPlace(entry), to: out, gate: gate))
            #expect(try FileManager.default.contentsOfDirectory(atPath: out.deletingLastPathComponent().path).isEmpty)
        }
    }

    /* An entry from before its drive was recorded is the same file's: its newer version, sealed, takes its place, kept now or found by a start. */
    @Test(arguments: [false, true]) func aFileKeptEarlyIsReplacedByItsNewerVersion(found: Bool) throws {
        try onPhone { phone in
            let new = try phone.place(), key = try phone.key()
            var early = phone.entry(try phone.place(new.nodeId), "early.txt")
            early.workspaceId = nil
            try phone.store().change(key) { $0.entries = [early] }
            try phone.put(new, "new")
            if found { _ = try phone.store().recover(key) } else { try phone.store().record(phone.entry(new, "new.txt"), key) }
            #expect(try phone.list().entries.map(\.versionId) == [new.versionId])
        }
    }

    /*
     * A keep of a file's newer version failed and its row is dismissed, while nothing can say that the older one, still readable, is
     * kept, since the list doesn't open: that one stays, and is there again with the list.
     */
    @Test func aFailedKeepTakesNothingWhileTheListCannotBeTold() throws {
        try onPhone { phone in
            let key = try phone.key(), entry = phone.entry(try phone.place(), "before.txt")
            KeptLists.opened(key, userId: phone.userId)
            try phone.store().change(key) { _ in }
            try phone.store().begin(key, old: { nil }, drop: {})
            let file = try Offline.keepEarly(entry, Data("before".utf8)), sealed = phone.path("list"), good = try Data(contentsOf: sealed)
            try Data(count: 200).write(to: sealed)
            try #require(Offline.entries().isEmpty && !Offline.isKnown())

            Offline.dropUnfinished(entry.keptID)
            // Nor is it, or its folder, said to be gone.
            #expect(!Offline.forget(entry.keptID) && !Offline.forgetFolder(entry.keptID))
            // Read before the list turned: its entry can't go with it, nor does the file.
            Offline.forget(entry)
            #expect(phone.has(file))
            try good.write(to: sealed)
            #expect(Offline.entries() == [entry] && Offline.bytes(entry) == Data("before".utf8))
        }
    }

    /*
     * A file's newer version is here whole and its record stops anywhere, the list's own write among it; then that keep is given
     * up. Fails if the clearing takes the newer one after the older was already sent: the file stays kept, in one or the other.
     */
    @Test func aKeepGivenUpAfterItsRecordFailedLeavesTheFileInOneVersion() throws {
        try onPhone { phone in
            let old = try phone.place(), new = try phone.place(old.nodeId)
            var steps: [String] = []
            try phone.keep(old, "old")
            try phone.put(new, "new")
            try phone.store { steps.append($0) }.record(phone.entry(new, "new.txt"), try phone.key())
            try #require(steps.contains("write list"))
            for (stop, step) in steps.enumerated() {
                try phone.clear()
                try phone.keep(old, "old")
                try phone.put(new, "new")
                #expect(throws: Stopped.self) { try phone.store(stopping(at: stop)).record(phone.entry(new, "new.txt"), try phone.key()) }
                try phone.store().dropUnfinished({ $0.item == old.item }, try phone.key(), coming: { _ in false }, readable: { _ in false })
                _ = try phone.store().recover(try phone.key())
                let named = try phone.named()
                #expect(named.count == 1, "\(step), \(stop)")
                #expect(try named.first.flatMap(phone.read) == (named == [old] ? "old" : "new"), "\(step), \(stop)")
            }
        }
    }

    /* The same of a file still readable on the list: its newer version goes while the readable one is here, and stays where that is lost. */
    @Test(arguments: [false, true]) func aNewerVersionGoesOnlyBesideTheReadableOne(lost: Bool) throws {
        try onPhone { phone in
            let key = try phone.key(), old = try phone.place(), new = try phone.place(old.nodeId), entry = phone.entry(old, "plan.txt")
            KeptLists.opened(key, userId: phone.userId)
            try phone.store().change(key) { $0.entries = [entry] }
            let file = try Offline.keepEarly(entry, Data("before".utf8))
            try phone.put(new, "new")
            if lost { try FileManager.default.removeItem(at: file) }
            Offline.dropUnfinished(entry.keptID)
            #expect(try phone.read(new) == (lost ? "new" : nil))
            #expect(Offline.isKept(entry.keptID) && phone.has(file) != lost)
        }
    }

    /*
     * A keep given up while the same file is being written to by another, or sealed; and one of the same id in another drive.
     * Fails if the clearing takes any part but the given-up keep's own. The person's Remove takes the one on its way too.
     */
    @Test func aKeepGivenUpTakesNoPartOfAnother() async throws {
        try await onPhone { phone in
            let key = try phone.key(), place = try phone.place(), drive = UUID().uuidString.lowercased()
            KeptLists.opened(key, userId: phone.userId)
            try phone.keep(try phone.place(), "other")
            let elsewhere = try #require(KeptPlace(workspace: drive, node: place.nodeId, version: place.versionId))
            for at in [place, elsewhere] {
                let part = try phone.store().partial(at, try phone.seal("plan.txt", Data("plan".utf8), in: at.workspaceId).0.content, here: true)
                try Data("pla".utf8).write(to: part)
            }
            func left() -> Set<String> { Set(phone.parts().map { $0.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().lastPathComponent }) }
            let given = Offline.KeptID(id: place.nodeId, workspaceId: place.workspaceId)
            KeptLists.whileComing(place) { Offline.dropUnfinished(given) }
            #expect(left() == [place.workspaceId, drive])
            // Queued by an earlier HushOS, without its drive: none can be told to be its own.
            Offline.dropUnfinished(Offline.KeptID(id: place.nodeId, workspaceId: nil))
            #expect(left() == [place.workspaceId, drive])
            Offline.dropUnfinished(given)
            #expect(left() == [drive])
            KeptLists.whileComing(elsewhere) { #expect(Offline.forget(Offline.KeptID(id: place.nodeId, workspaceId: drive))) }
            #expect(left().isEmpty)
        }
    }

    /* The files are gone and the list doesn't take it: a kept folder isn't said to be off the phone while it is still on it. */
    @Test func aFolderTheListStillHasIsntSaidToBeGone() throws {
        try onPhone { phone in
            let key = try phone.key(), folder = Offline.KeptFolder(id: UUID().uuidString.lowercased(), name: "Docs", workspaceId: phone.drive, keptAt: "2026-12-22T10:00:00Z")
            KeptLists.opened(key, userId: phone.userId)
            try phone.store().change(key) { $0.folders = [folder] }
            try FileManager.default.setAttributes([.posixPermissions: 0o500], ofItemAtPath: phone.root.path)
            #expect(!Offline.forgetFolder(folder.keptID))
            #expect(Offline.keptFolders() == [folder])
            try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: phone.root.path)
            #expect(Offline.forgetFolder(folder.keptID) && Offline.keptFolders().isEmpty)
        }
    }

    /*
     * The person removes a readable file, or its share ends, and its bytes can't go, as where a stop comes between: it isn't said to
     * be gone, but it is off the list at once and nothing opens it any more, not by its record nor by the item, and what is left goes
     * at the next start. Not while the list can't be told, nor while another part of HushOS has it.
     */
    @Test(arguments: [false, true]) func whatARemovalLeftReadableGoesAtTheNextStart(unshared: Bool) throws {
        try onPhone { phone in
            let key = try phone.key(), place = try phone.place(), entry = phone.entry(place, "before.txt")
            KeptLists.opened(key, userId: phone.userId)
            try phone.store().begin(key, old: { nil }, drop: {})
            let file = try Offline.keepEarly(entry, Data("before".utf8)), version = file.deletingLastPathComponent()
            try mode(0o500, version)
            if unshared { #expect(Offline.forgetUnshared(own: UUID().uuidString.lowercased(), shared: []).isEmpty) } else { #expect(!Offline.forget(entry.keptID)) }
            #expect(try phone.list().entries.isEmpty)
            try #require(phone.has(file))
            let item = phone.row(place, "before.txt")
            #expect(Offline.localCopy(of: item) == nil && !Offline.isHere(item) && Offline.readable(entry) == nil)
            #expect(try Offline.keptFile(entry) == nil && Offline.keptFile(of: item, family: nil) == nil)
            #expect(!Offline.remember(item), "back on the list")

            try mode(0o700, version)
            let list = phone.path("list"), good = try Data(contentsOf: list)
            try Data(count: good.count).write(to: list)
            try Offline.dropReadableFolder()
            #expect(phone.has(file))
            try good.write(to: list)
            let other = open(Offline.lockPath, O_RDWR | O_CREAT | O_CLOEXEC, 0o600)
            try #require(flock(other, LOCK_EX | LOCK_NB) == 0)
            try Offline.dropReadableFolder()
            #expect(phone.has(file))
            close(other)
            try Offline.dropReadableFolder()
            #expect(!phone.has(Offline.root()))
        }
    }

    /* Before anything is kept sealed: a folder that went with its files is said to be gone. */
    @Test func aFolderOfReadableFilesIsGoneOnceTheyAre() throws {
        try onPhone { phone in
            let drive = phone.drive.lowercased(), folder = UUID().uuidString.lowercased(), entry = phone.entry(try phone.place(), "plan.txt", folder: folder)
            let file = Offline.file(for: entry)
            try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
            try Data("plan".utf8).write(to: file)
            try #require(Offline.write([entry]))
            try #require(Offline.writeFolders([Offline.KeptFolder(id: folder, name: "Trip", workspaceId: drive, keptAt: "2026-12-22T10:00:00Z")]))
            #expect(Offline.forgetFolder(Offline.KeptID(id: folder, workspaceId: drive)))
            #expect(!phone.has(file) && Offline.allFolders().isEmpty)
        }
    }

    /* A folder goes with a file that couldn't be deleted: the folder isn't said to be gone either, to the person who removes it or when its share ended. */
    @Test(arguments: [false, true]) func aFolderIsntSaidToBeGoneWhileAFileOfItIsHere(removed: Bool) throws {
        try onPhone { phone in
            let key = try phone.key(), place = try phone.place(), folder = UUID().uuidString.lowercased()
            let entry = phone.entry(place, "plan.txt", folder: folder)
            KeptLists.opened(key, userId: phone.userId)
            try phone.store().change(key) {
                $0.entries = [entry]
                $0.folders = [Offline.KeptFolder(id: folder, name: "Trip", workspaceId: place.workspaceId, keptAt: "2026-12-22T10:00:00Z")]
            }
            let version = Offline.file(for: entry).deletingLastPathComponent().path
            try FileManager.default.createDirectory(atPath: version, withIntermediateDirectories: true)
            try Data("plan".utf8).write(to: Offline.file(for: entry))
            try FileManager.default.setAttributes([.posixPermissions: 0o500], ofItemAtPath: version)
            if removed {
                #expect(!Offline.forgetFolder(Offline.KeptID(id: folder, workspaceId: place.workspaceId)))
            } else {
                #expect(Offline.forgetUnshared(own: UUID().uuidString.lowercased(), shared: []).isEmpty)
            }
            try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: version)
        }
    }

    // MARK: Opened by its record

    private func row(_ place: KeptPlace, version: String = UUID().uuidString.lowercased()) -> Opened {
        let view = VersionView(id: version, objectId: "o", contentKeyEnvelope: "", status: "ready", contentSuite: 1, chunkCount: 1, contentNonce: "", plaintextSize: "3", ciphertextSize: "3", readyAt: nil)
        let node = NodeView(id: place.nodeId, workspaceId: place.workspaceId, parentId: "p", kind: "file", keyEpoch: 1, parentKeyEpoch: 1, keyEnvelope: "", metadataVersion: 1,
                            metadataEnvelope: "", currentVersion: view, trashedAt: nil, changeSeq: 1, createdAt: nil, updatedAt: nil)
        return Opened(node: node, metadata: NodeMetadata(name: "Letter.txt", mime: nil, size: 3, modified: nil, attributes: [:]), nodeKey: nil)
    }

    /* As anOlderCopyOpensOnlyWhileTheServerCannotBeReached, of a file kept sealed: found, opened, and gone with the file. */
    @Test func anOlderSealedCopyOpensOnlyWhileTheServerCannotBeReached() async throws {
        try await onPhone { phone in
            let place = try phone.place(), away = DriveAPIError.transport("No connection."), temporary = phone.home.appendingPathComponent("tmp", isDirectory: true)
            try phone.keep(place, "version one", name: "Letter.txt")
            KeptLists.opened(try phone.key(), userId: phone.userId)
            let newer = row(place)
            let older = try #require(Offline.olderCopy(of: newer, after: away))
            let copy = try #require(try await Offline.openedCopy(older, own: phone.drive, gate: gate, in: temporary))
            #expect(try String(contentsOf: copy.file, encoding: .utf8) == "version one")
            for answer: Error in [DriveAPIError.forbidden("No."), .notFound("Gone."), .server(500, "Down.")] as [DriveAPIError] {
                #expect(Offline.olderCopy(of: newer, after: answer) == nil)
            }
            #expect(Offline.olderCopy(of: row(place, version: place.versionId), after: away) == nil)
            Offline.forget(older)
            #expect(Offline.olderCopy(of: newer, after: away) == nil)
            #expect(try await Offline.openedCopy(older, own: phone.drive, gate: gate, in: temporary) == nil)
        }
    }

    /*
     * The copy a sealed file is opened from is no longer there once the app starts again, nor after a sign-out, and is made anew
     * from the sealed one. Fails if a file opened once stays readable on the phone.
     */
    @Test func theCopyASealedFileIsOpenedFromGoesAtTheNextStart() async throws {
        try await onPhone { phone in
            let place = try phone.place(), drive = phone.drive, gate = self.gate, temporary = phone.home.appendingPathComponent("tmp", isDirectory: true)
            try phone.keep(place, "a letter", name: "Letter.txt")
            KeptLists.opened(try phone.key(), userId: phone.userId)
            let entry = try #require(Offline.entries().first)
            for leave in [{ TemporaryCopies.sweep(in: temporary, launched: true) }, { TemporaryCopies.claim(nil, in: temporary, account: CopyEpoch()) }] {
                let copy = try #require(try await Offline.openedCopy(entry, own: drive, gate: gate, in: temporary))
                #expect(try String(contentsOf: copy.file, encoding: .utf8) == "a letter")
                // An extension's start, beside the app: what the app has open stays.
                TemporaryCopies.sweep(in: temporary)
                #expect(phone.has(copy.file))
                leave()
                #expect(!phone.has(copy.file) && !copy.stands)
            }
        }
    }

    /* A whole copy that has no room says that, and leaves nothing of it behind. */
    @Test func aCopyWithoutRoomSaysSo() async throws {
        try await onPhone { phone in
            let place = try phone.place(), drive = phone.drive, gate = self.gate, temporary = phone.home.appendingPathComponent("tmp", isDirectory: true)
            try phone.keep(place, "a letter", name: "Letter.txt")
            KeptLists.opened(try phone.key(), userId: phone.userId)
            let entry = try #require(Offline.entries().first)
            await #expect(throws: PhoneFull.self) { _ = try await Offline.openedCopy(entry, own: drive, gate: gate, in: temporary, room: { 7 }) }
            #expect(!phone.has(temporary))
            #expect(try await Offline.openedCopy(entry, own: drive, gate: gate, in: temporary, room: { 8 }) != nil)
            // Filled up while it was written.
            #expect(PhoneFull.is(CocoaError(.fileWriteOutOfSpace)) && PhoneFull.is(POSIXError(.ENOSPC)) && !PhoneFull.is(CocoaError(.fileWriteUnknown)))
        }
    }

    /* The page closes while its copy is being made. Fails if the copy is there afterwards, with nobody left whose end takes it. */
    @Test func aCopyMadeForAPageThatClosedGoes() async throws {
        try await onPhone { phone in
            let place = try phone.place(), drive = phone.drive, gate = self.gate, temporary = phone.home.appendingPathComponent("tmp", isDirectory: true)
            try phone.keep(place, "a letter", name: "Letter.txt")
            KeptLists.opened(try phone.key(), userId: phone.userId)
            let entry = try #require(Offline.entries().first), closed = DispatchSemaphore(value: 0)
            let (making, begun) = AsyncStream<Void>.makeStream()
            let page = Task {
                _ = try await Offline.openedCopy(entry, own: drive, gate: gate, in: temporary, room: {
                    begun.yield()
                    closed.wait()
                    return nil
                })
            }
            for await _ in making { break }
            page.cancel()
            await #expect(throws: CancellationError.self) { try await page.value }
            closed.signal()
            try await Task.sleep(for: .milliseconds(200))
            #expect(!phone.has(temporary.appendingPathComponent("opened/own/\(place.nodeId)")))
        }
    }

    /*
     * What takes only a file gets a copy of a sealed keep where the copies opened of its drive lie, so a share's go with the share
     * and a family's with the family. A damaged one has none.
     */
    @Test func aSealedFileIsHandedOnFromItsOwnPlace() async throws {
        try await onPhone { phone in
            let temporary = phone.home.appendingPathComponent("tmp", isDirectory: true), own = try phone.place(), family = try phone.place(family: UUID().uuidString)
            for (place, name) in [(own, "own"), (family, "family")] { try phone.keep(place, name) }
            KeptLists.opened(try phone.key(), userId: phone.userId)
            func copy(_ place: KeptPlace, own drive: String?) async throws -> String? {
                let entry = try #require(Offline.allEntries().first { $0.id == place.nodeId })
                let copy = try await Offline.openedCopy(entry, own: drive, gate: gate, in: temporary)
                return copy.map { String($0.file.standardizedFileURL.path.dropFirst(temporary.standardizedFileURL.path.count + 1)) }
            }
            let drive = phone.drive.lowercased()
            #expect(try await copy(own, own: phone.drive)?.hasPrefix("opened/own/\(own.nodeId)/") == true)
            // Nor said to be a share's while this account's drive isn't known.
            #expect(try await copy(own, own: nil) == nil)
            #expect(try await copy(own, own: UUID().uuidString)?.hasPrefix("opened/share/\(drive)/\(own.nodeId)/") == true)
            #expect(try await copy(family, own: phone.drive)?.hasPrefix("opened/family/\(drive)/\(family.nodeId)/") == true)

            try phone.change(phone.file(own, "object"), 0) { $0 ^= 1 }
            #expect(try await copy(own, own: phone.drive) == nil)
        }
    }

    /* A readable file, where its entry says. */
    private func readable(_ entry: Offline.Entry) throws -> URL {
        let file = Offline.file(for: entry)
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data(entry.name.utf8).write(to: file)
        return file
    }

    private func mode(_ permissions: Int, _ folder: URL) throws { try FileManager.default.setAttributes([.posixPermissions: permissions], ofItemAtPath: folder.path) }

    /* A removal whose list can't be changed is none: the file stays, on the list, now and after the next start. Fails if its bytes go first. */
    @Test func aRemovalThatCantBeWrittenDownTakesNothing() throws {
        try onPhone { phone in
            let key = try phone.key(), entry = phone.entry(try phone.place(), "plan.txt"), folder = phone.home.appendingPathComponent("kept", isDirectory: true)
            KeptLists.opened(key, userId: phone.userId)
            try phone.store().begin(key, old: { nil }, drop: {})
            let file = try Offline.keepEarly(entry, Data("plan".utf8))
            try mode(0o500, folder)
            #expect(!Offline.forget(entry))
            try mode(0o700, folder)
            #expect(phone.has(file))
            try Offline.dropReadableFolder()
            #expect(phone.has(file))
            #expect(Offline.entries() == [entry])
        }
    }

    // MARK: What the last account left

    /*
     * The disk keeps something of what an account that left had kept: a file, readable or sealed, the list that names it, or a
     * folder it doesn't even let anyone look into. The next one sees none of it, and nothing is kept beside it. Once it can go
     * it does, and files are kept again. Fails if the next account is shown the last one's file, or if a folder that can't be
     * listed passes for an empty one.
     */
    @Test(arguments: ["offline", "kept", "state"], [0o500, 0]) func whatTheLastAccountLeftIsShownToNobody(at name: String, _ permissions: Int) throws {
        try onPhone { phone in
            let place = try phone.place(), next = try Phone(), readableOne = phone.entry(try phone.place(), "tax.txt"), folder = phone.home.appendingPathComponent(name, isDirectory: true)
            try phone.keep(place, "theirs")
            _ = try readable(readableOne)
            try #require(Offline.store([readableOne], Offline.entriesFile))
            try #require(Offline.store(Offline.Families(removed: [Offline.Removal(family: "Lindqvist family", name: "Tax return.pdf", count: 1)]), Offline.familiesFile))
            try mode(permissions, folder)
            #expect(Offline.owed.leave())
            KeptLists.clear()

            #expect(Offline.isOwed)
            #expect(Offline.entries().isEmpty && Offline.keptFolders().isEmpty && !Offline.isKnown())
            #expect(Offline.families() == Offline.Families(), "what the last account was still to be told")
            #expect(!Offline.write([readableOne]) && !Offline.writeFolders([]))
            #expect(throws: KeptDoubt.unreadable) { try next.key() }
            Offline.dropOwed()
            #expect(Offline.isOwed)

            try mode(0o700, folder)
            Offline.dropOwed()
            #expect(!Offline.isOwed)
            #expect(["offline", "kept", "state/\(Offline.entriesFile)"].allSatisfy { !phone.has(phone.home.appendingPathComponent($0)) })
            let mine = try next.place()
            try next.keep(mine, "mine")
            #expect(try next.read(mine) == "mine")
        }
    }

    /* A disk that won't take the mark: nothing is deleted, as nothing would say what was left. Fails if a file goes before it is written. */
    @Test func nothingOfAnAccountGoesBeforeItIsMarked() throws {
        try onPhone { phone in
            let place = try phone.place(), entry = phone.entry(try phone.place(), "tax.txt"), local = phone.home.appendingPathComponent("local", isDirectory: true)
            try phone.keep(place, "theirs")
            let file = try readable(entry)
            try #require(Offline.store([entry], Offline.entriesFile))
            try FileManager.default.createDirectory(at: local, withIntermediateDirectories: true)
            try mode(0o500, local)
            #expect(!Offline.owed.leave())
            try mode(0o700, local)
            #expect(phone.has(file) && phone.has(phone.file(place, "object")) && phone.has(phone.home.appendingPathComponent("state/\(Offline.entriesFile)")))
        }
    }

    /*
     * The account leaves while another part of HushOS has the lists, and finishes a copy after everything went: that is still the
     * last account's, and goes at the next look or the next sign-in, without a new start: then files are kept again. Fails if the
     * mark goes without the lock, when nothing would say whose the copy is.
     */
    @Test(arguments: [false, true]) func aCopyFinishedAfterTheAccountLeftIsTheLastOnes(signingIn: Bool) throws {
        try onPhone { phone in
            let entry = phone.entry(try phone.place(), "tax.txt")
            _ = try readable(entry)
            let other = open(Offline.lockPath, O_RDWR | O_CREAT | O_CLOEXEC, 0o600)
            defer { close(other) }
            try #require(flock(other, LOCK_EX | LOCK_NB) == 0)
            Offline.forgetAll()
            let late = try readable(entry)
            flock(other, LOCK_UN)
            #expect(Offline.isOwed)
            if signingIn {
                let store = AccountStore(root: phone.home, temporary: phone.home.appendingPathComponent("tmp"), emptyMirror: { true })
                try store.claim(AccountOwner(userId: "bob", origin: "https://hush.example"), whole: true)
            } else { Offline.dropOwed() }
            #expect(!phone.has(late) && !Offline.isOwed)
            let next = try Phone(), mine = try next.place()
            try next.keep(mine, "mine")
            #expect(try next.read(mine) == "mine")
        }
    }

    /*
     * What the last account left is tried again by the app and the Files sheet at the same moment, and the next account keeps a
     * file as soon as one of them is through. Fails if the other goes on deleting then: it would take the new file.
     */
    @Test func aKeepAsWhatWasLeftIsTriedAgainStays() throws {
        try onPhone { phone in
            let left = try readable(phone.entry(try phone.place(), "tax.txt")), folder = left.deletingLastPathComponent()
            try mode(0o500, folder)
            try #require(Offline.owed.leave() && Offline.isOwed)
            try mode(0o700, folder)
            let home = phone.home, mine = try phone.place(), done = DispatchSemaphore(value: 0), failure = OSAllocatedUnfairLock<String?>(initialState: nil)
            nonisolated(unsafe) let phone = phone
            KeptOwed.$looked.withValue({
                Thread {
                    Offline.$home.withValue(home) {
                        Offline.dropOwed()
                        do { try phone.keep(mine, "mine") } catch { failure.withLock { $0 = "\(error)" } }
                    }
                    done.signal()
                }.start()
                // Held back by the lock, or through already: either way this one goes on after a second.
                if done.wait(timeout: .now() + 1) == .success { done.signal() }
            }) { Offline.dropOwed() }
            done.wait()
            #expect(failure.withLock { $0 } == nil)
            #expect(!phone.has(left) && !Offline.isOwed)
            #expect(try phone.read(mine) == "mine")
        }
    }

    /*
     * The one look finds something owed and waits for the other, which is through with it and keeps a file before it lets go of
     * the lists. Fails if the one that waited doesn't ask again: it would take the new file for the last account's.
     */
    @Test func aRetryThatWaitedTakesNothingKeptMeanwhile() throws {
        try onPhone { phone in
            let left = try readable(phone.entry(try phone.place(), "tax.txt")), folder = left.deletingLastPathComponent()
            try mode(0o500, folder)
            try #require(Offline.owed.leave() && Offline.isOwed)
            try mode(0o700, folder)
            let home = phone.home, mine = try phone.place(), done = DispatchSemaphore(value: 0)
            _ = try Offline.changing {
                KeptOwed.$looked.withValue({
                    Thread {
                        Offline.$home.withValue(home) { Offline.dropOwed() }
                        done.signal()
                    }.start()
                    // It has asked, and waits for the lists.
                    usleep(500_000)
                }) { Offline.dropOwed() }
                try phone.keep(mine, "mine")
            }
            done.wait()
            #expect(!phone.has(left) && !Offline.isOwed)
            #expect(try phone.read(mine) == "mine")
        }
    }

    /* A folder is removed and one of its files can't be: it is still kept, with that file, until both can go. */
    @Test func aFolderWhoseFileCouldntGoIsStillKept() throws {
        try onPhone { phone in
            let folder = Offline.KeptFolder(id: UUID().uuidString.lowercased(), name: "Docs", workspaceId: phone.drive, keptAt: "2026-12-22T10:00:00Z")
            let place = try phone.place()
            try phone.keep(place, "mine")
            try phone.store().change(try phone.key()) { ($0.entries[0].folderId, $0.folders) = (folder.id, [folder]) }
            KeptLists.opened(try phone.key(), userId: phone.userId)
            let version = phone.store().folder(place).path
            try FileManager.default.setAttributes([.posixPermissions: 0o500], ofItemAtPath: version)
            Offline.forgetFolder(folder.keptID)
            #expect(Offline.keptFolders() == [folder] && Offline.entries(of: folder).map(\.id) == [place.nodeId])
            try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: version)
            Offline.forgetFolder(folder.keptID)
            #expect(Offline.keptFolders().isEmpty && Offline.entries().isEmpty)
            #expect(phone.files() == ["kept-key", "list"])
        }
    }

    /*
     * A share ended: every version of a file sealed from it goes, one a stop left unnamed too. Not one that was kept anew since the
     * shares were asked for, nothing while the list can't be told, and nothing is said to be gone that couldn't be deleted.
     */
    @Test func anEndedShareTakesEveryVersionButNothingKeptSince() throws {
        try onPhone { phone in
            let old = try phone.place(), again = try phone.place(), stuck = try phone.place()
            for (place, text) in [(old, "old"), (again, "again"), (stuck, "stuck")] { try phone.keep(place, text) }
            KeptLists.opened(try phone.key(), userId: phone.userId)
            let before = SharesHere(files: Set(Offline.entries()))
            try phone.put(try phone.place(old.nodeId), "newer")
            let anew = try phone.place(again.nodeId)
            try phone.keep(anew, "anew")
            let version = phone.store().folder(stuck).path
            try FileManager.default.setAttributes([.posixPermissions: 0o500], ofItemAtPath: version)
            func ended() -> [String] { Offline.forgetUnshared(own: UUID().uuidString.lowercased(), shared: [], among: before).map(\.id) }

            let list = phone.path("list"), good = try Data(contentsOf: list), files = phone.files()
            try Data(count: good.count).write(to: list)
            #expect(ended().isEmpty && phone.files() == files)
            try good.write(to: list)
            #expect(ended() == [old.nodeId])
            #expect(Offline.isKept(Offline.KeptID(id: stuck.nodeId, workspaceId: stuck.workspaceId)), "said of a file that is still here")
            try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: version)
            #expect(ended() == [stuck.nodeId])
            _ = try phone.store().recover(try phone.key())
            #expect(try phone.named() == [anew])
            #expect(phone.files() == ["card", "kept-key", "list", "object"])
        }
    }

    /* The app signed out while the Files extension held the kept key: files put back since open with it no more. */
    @Test func aKeyWhoseFileIsGoneIsLetGoOf() throws {
        try onPhone { phone in
            try phone.keep(try phone.place(), "mine")
            KeptLists.opened(try phone.key(), userId: phone.userId)
            #expect(Offline.entries().count == 1)
            let aside = phone.home.appendingPathComponent("aside")
            try FileManager.default.moveItem(at: phone.root, to: aside)
            #expect(Offline.entries().isEmpty)
            try FileManager.default.moveItem(at: aside, to: phone.root)
            #expect(!Offline.isKnown())
        }
    }

    /*
     * A stop left a file's newer version before the list named it, and the person removes the file, still readable, before that
     * start's check has run. It stays gone, removed by itself, with its folder or because its share ended, and also where its
     * drive was never recorded.
     */
    @Test(arguments: ["file", "folder", "early", "unshared", "a family's"]) func aFileRemovedBeforeTheCheckOfAStopStaysGone(way: String) throws {
        try onPhone { phone in
            let new = try phone.place(), key = try phone.key()
            let folder = Offline.KeptFolder(id: UUID().uuidString.lowercased(), name: "Docs", workspaceId: phone.drive, keptAt: "2026-12-22T10:00:00Z")
            var entry = phone.entry(try phone.place(new.nodeId), "before.txt", folder: way == "folder" ? folder.id : nil)
            if way == "early" { entry.workspaceId = nil }
            try phone.store().change(key) { ($0.entries, $0.folders) = ([entry], way == "folder" ? [folder] : []) }
            KeptLists.opened(key, userId: phone.userId)
            let file = Offline.file(for: entry)
            try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
            try Data("before".utf8).write(to: file)
            try phone.put(new, "new")

            switch way {
            case "folder": Offline.forget(folder: folder)
            case "unshared": Offline.forgetUnshared(own: UUID().uuidString.lowercased(), shared: [])
            case "a family's": Offline.forgetWorkspaces([phone.drive.lowercased()], ids: [])
            default: Offline.forget(entry)
            }
            _ = try phone.store().recover(key)
            #expect(try phone.list().entries.isEmpty)
            #expect(phone.files() == ["kept-key", "list"])
            #expect(!phone.has(file))
        }
    }

    /* An early version kept files of one id in one folder, whoever shared them: one sealed since takes nothing of the other's. */
    @Test func aReadableFileStaysBesideASealedOneOfItsId() throws {
        try onPhone { phone in
            let place = try phone.place()
            try phone.keep(place, "sealed")
            KeptLists.opened(try phone.key(), userId: phone.userId)
            let sealed = Offline.allEntries()
            let other = Offline.Entry(id: place.nodeId, name: "other.txt", versionId: UUID().uuidString.lowercased(), size: 5, mime: nil, keptAt: "2026-12-01T00:00:00Z",
                                      workspaceId: UUID().uuidString.lowercased(), folderId: nil)
            let file = Offline.file(for: other)
            try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
            try Data("other".utf8).write(to: file)
            try #require(Offline.write(sealed + [other]))
            #expect(Offline.forget(try #require(sealed.first)), "the other's file taken for what couldn't go")
            #expect(phone.has(file))
            #expect(Offline.allEntries().map(\.name) == ["other.txt"])
        }
    }

    private final class Last: Sendable {
        private let held = OSAllocatedUnfairLock<UInt64>(initialState: 0)
        var value: UInt64 { get { held.withLock { $0 } } set { held.withLock { $0 = newValue } } }
    }

    /* Signed out while it is copied: nothing readable stays behind. */
    @Test func aSignOutLeavesNothingCopiedOut() async throws {
        try await onPhone { phone in
            let place = try phone.place(), out = phone.home.appendingPathComponent("opened/long.bin")
            try phone.keep(place, Self.long, name: "long.bin")
            KeptLists.opened(try phone.key(), userId: phone.userId)
            // Before it begins, after its first piece (none is written after that one), and after its last.
            for end in [0, 1 << 22, UInt64(Self.long.count)] {
                let account = CopyEpoch(), last = Last()
                let gate = FamilyCopyGate(workspace: nil, generation: 0, account: account, epoch: 0)
                let signOut: @Sendable () -> Void = { TemporaryCopies.forgetLock.withLock { account.value += 1 } }
                if end == 0 { signOut() }
                await #expect(throws: CancellationError.self) {
                    try await Offline.copySealed(place, to: out, gate: gate) { at in
                        last.value = at
                        if at == end { signOut() }
                    }
                }
                #expect(last.value == end)
                #expect(((try? FileManager.default.contentsOfDirectory(atPath: out.deletingLastPathComponent().path)) ?? []).isEmpty)
            }
        }
    }

    // MARK: A keep that was cut off

    static let long = Data((0 ..< 20 * 1024 * 1024).map { UInt8(truncatingIfNeeded: $0 / 1000) })

    private func onPhone(_ body: (Phone) async throws -> Void) async throws {
        let phone = try Phone()
        try await Offline.$home.withValue(phone.home) { try await body(phone) }
    }

    /* As Vault.download fetches one: the pieces asked for, cut off at `stop`. */
    private func fetch(_ phone: Phone, _ place: KeptPlace, _ of: (CopyCard, Data), stop: UInt64? = nil) async throws -> [UInt64] {
        let content = of.0.content
        let layout = try contentLayout(suite: content.suite, plaintextSize: content.plaintextSize, thumbnailBytes: content.thumbnailBytes)
        var asked: [UInt64] = []
        let part = try phone.store().partial(place, content)
        try await Resumable.download(to: part.deletingPathExtension(), count: layout.chunkCount, chunkBytes: layout.chunkBytes + layout.tagBytes, finish: false,
                                     held: { try KeptStore.pieces($0, content) }) { index in
            if index == stop { throw Stopped() }
            asked.append(index)
            let range = try chunkRange(suite: content.suite, plaintextSize: content.plaintextSize, thumbnailBytes: content.thumbnailBytes, index: index)
            return of.1.subdata(in: Int(range.start) ..< Int(range.end) + 1)
        }
        return asked
    }

    private func cutOff(_ phone: Phone, _ place: KeptPlace, _ of: (CopyCard, Data), at stop: UInt64) async throws {
        await #expect(throws: Stopped.self) { try await fetch(phone, place, of, stop: stop) }
    }

    /* HushOS closed with two of three pieces here, then with all of them: only what is missing is asked for. */
    @Test func aKeepCutOffGoesOnWhereItWas() async throws {
        try await onPhone { phone in
            let place = try phone.place()
            let sealed = try phone.seal("long.bin", Self.long, thumbnail: Data(repeating: 7, count: 5000))
            try await cutOff(phone, place, sealed, at: 2)
            #expect(try phone.store().recover(try phone.key()) == KeptStore.Recovered())
            #expect(try await fetch(phone, place, sealed) == [2])
            #expect(try phone.store().recover(try phone.key()) == KeptStore.Recovered())
            #expect(try await fetch(phone, place, sealed) == [])
            _ = try phone.store().place(sealed.0, at: place, try phone.key(), phone.control())
            try phone.store().record(phone.entry(place, "long.bin"), try phone.key())
            #expect(try Data(contentsOf: phone.file(place, "object")) == sealed.1)
            #expect(phone.parts().isEmpty)
        }
    }

    /* Closed with the whole text here and nothing of the thumbnail behind it. */
    @Test func aKeepCutOffBeforeItsThumbnailAsksForItsLastPieceAgain() async throws {
        try await onPhone { phone in
            let place = try phone.place()
            // One from before objects were padded, whose text ends with a piece.
            let sealed = try phone.seal("full.bin", Self.long.prefix(16 * 1024 * 1024), thumbnail: Data(repeating: 7, count: 5000), suite: 2)
            let text = 2 * (8 * 1024 * 1024 + 16)
            #expect(sealed.1.count == text + 5016)
            try sealed.1.prefix(text).write(to: try phone.store().partial(place, sealed.0.content))
            #expect(try await fetch(phone, place, sealed) == [1])
            _ = try phone.store().place(sealed.0, at: place, try phone.key(), phone.control())
            #expect(try Data(contentsOf: phone.file(place, "object")) == sealed.1)
        }
    }

    /* The length of the second piece was on the disk, its bytes weren't. */
    @Test func aPieceThatDidntReachTheDiskIsFetchedAgain() async throws {
        try await onPhone { phone in
            let place = try phone.place()
            let sealed = try phone.seal("long.bin", Self.long)
            try await cutOff(phone, place, sealed, at: 2)
            try phone.change(try #require(phone.parts().first), 9 * 1024 * 1024) { $0 ^= 1 }
            #expect(try await fetch(phone, place, sealed) == [1, 2])
            _ = try phone.store().place(sealed.0, at: place, try phone.key(), phone.control())
            #expect(try Data(contentsOf: phone.file(place, "object")) == sealed.1)
        }
    }

    /* Changed meanwhile, as a new version or as another object of the same one: from nothing, and the old pieces go. Another file's stay. */
    @Test func anotherObjectStartsOver() async throws {
        try await onPhone { phone in
            let (place, other) = (try phone.place(), try phone.place())
            let sealed = try phone.seal("long.bin", Self.long)
            let again = try phone.seal("long.bin", Self.long)
            try await cutOff(phone, other, sealed, at: 1)
            for now in [try phone.place(place.nodeId), place] {
                try await cutOff(phone, place, sealed, at: 2)
                #expect(try await fetch(phone, now, again) == [0, 1, 2])
                _ = try phone.store().place(again.0, at: now, try phone.key(), phone.control())
                #expect(try Data(contentsOf: phone.file(now, "object")) == again.1)
                #expect(phone.parts().count == 1)
            }
            #expect(try await fetch(phone, other, sealed) == [1, 2])
        }
    }

    /* Its room is given back: after a month, once the file is here another way, and at once when its keep is given up or the file removed. */
    @Test func whatWasCutOffGoesWithItsKeep() async throws {
        try await onPhone { phone in
            let sealed = try phone.seal("long.bin", Self.long)
            let place = try phone.place()
            try await cutOff(phone, place, sealed, at: 1)
            for (days, left) in [(29.0, 1), (31.0, 0)] {
                try phone.age(try #require(phone.parts().first), days: days)
                _ = try phone.store().recover(try phone.key())
                #expect(phone.parts().count == left, "\(days) days")
            }
            // On a phone with little room left: what was written to today is a keep still going on, anything older isn't worth its room.
            try await cutOff(phone, place, sealed, at: 1)
            let full = KeptStore(userId: phone.userId, room: { KeptStore.littleRoom - 1 })
            _ = try full.recover(try phone.key())
            #expect(phone.parts().count == 1)
            try phone.age(try #require(phone.parts().first), days: 2)
            _ = try full.recover(try phone.key())
            #expect(!phone.has(phone.store().folder(place)))

            let kept = try phone.place()
            try await cutOff(phone, kept, sealed, at: 1)
            let part = try #require(phone.parts().first)
            let aside = phone.home.appendingPathComponent("aside")
            try FileManager.default.copyItem(at: part, to: aside)
            try phone.put(kept, "kept")
            try FileManager.default.copyItem(at: aside, to: part)
            _ = try phone.store().recover(try phone.key())
            #expect(phone.parts().isEmpty)
            #expect(try phone.read(kept) == "kept")

            let other = try phone.place()
            try await cutOff(phone, place, sealed, at: 1)
            try await cutOff(phone, other, sealed, at: 1)
            // Of one that is kept already, a newer version the list never named goes too; the kept one stays.
            try phone.keep(try #require(KeptPlace(workspace: phone.drive, node: place.nodeId, version: place.versionId)), "named")
            let newer = try phone.place(place.nodeId)
            try phone.put(newer, "newer")
            try await cutOff(phone, try phone.place(place.nodeId), sealed, at: 1)
            try phone.store().dropUnfinished({ $0.item == place.item }, try phone.key(), coming: { _ in false }, readable: { _ in false })
            #expect(try phone.read(place) == "named")
            #expect(try phone.read(newer) == nil)
            #expect(phone.parts().map { $0.deletingLastPathComponent().lastPathComponent } == [other.versionId])
            // One the list never had, whole here: left behind, the next start would keep it.
            let unlisted = try phone.place()
            try phone.put(unlisted, "unlisted")
            try phone.store().dropUnfinished({ $0.item == unlisted.item }, try phone.key(), coming: { _ in false }, readable: { _ in false })
            _ = try phone.store().recover(try phone.key())
            #expect(try phone.read(unlisted) == nil)
            try phone.store().remove(other, try phone.key())
            #expect(!phone.has(phone.store().folder(other)))
        }
    }

    /* The server picks the object's id, and it is part of a file's name here. */
    // MARK: The lists in clear, moved

    private func clearLists(_ phone: Phone) throws -> KeptList {
        let place = try phone.place()
        return KeptList(entries: [phone.entry(place, "Old.txt")], folders: [Offline.KeptFolder(id: UUID().uuidString, name: "Old", workspaceId: phone.drive, keptAt: "2026-12-01T00:00:00Z")],
                        failures: ["x": Offline.KeepFailure(fileId: "x", folderId: "y", reason: "why", attempts: 1, retryAt: Date(timeIntervalSince1970: 1_800_000_000))])
    }

    /* Whatever step a phone goes off at. Fails if the lists in clear go before the sealed one is on the disk with them in it. */
    @Test func theOldListsGoAwayOnlyOnceTheSealedOneHoldsThemWhereverItStops() throws {
        try onPhone { phone in
            let before = try clearLists(phone)
            var steps = 0
            try phone.store { _ in steps += 1 }.begin(try phone.key(), old: { before }, drop: {})
            #expect(steps > 2)
            for stop in 0 ..< steps {
                try phone.clear()
                var old: KeptList? = before
                let key = try phone.key()
                #expect(throws: Stopped.self) { try phone.store(stopping(at: stop)).begin(key, old: { old }, drop: { old = nil }) }
                if old == nil { #expect(try phone.list() == before, "stopped at \(stop)") }
                try phone.store().begin(key, old: { old }, drop: { old = nil })
                #expect(try phone.list() == before && old == nil, "stopped at \(stop)")
            }
        }
    }

    /* Removed from the sealed list after a stop left the old ones behind: they are dropped, not read again. */
    @Test func whatWasRemovedSinceNeverComesBackOutOfTheOldLists() throws {
        try onPhone { phone in
            var old: KeptList? = try clearLists(phone)
            let key = try phone.key()
            #expect(throws: Stopped.self) { try phone.store { if $0 == "drop the old lists" { throw Stopped() } }.begin(key, old: { old }, drop: { old = nil }) }
            #expect(old != nil)
            try phone.store().change(key) { $0.entries = [] }
            try phone.store().begin(key, old: { old }, drop: { old = nil })
            #expect(try phone.list().entries.isEmpty && old == nil)
        }
    }

    /* A lost list is put together from the cards alone: one in clear that couldn't be deleted may still name what was removed since. */
    @Test func aLostListTakesNothingFromTheOldOnesThatAreStillHere() throws {
        try onPhone { phone in
            let place = try phone.place()
            // Still on the disk as well as handed over: from neither.
            try Offline.listEarly(phone.entry(try phone.place(), "removed.txt"))
            var old: KeptList? = try clearLists(phone)
            try phone.keep(place, "sealed")
            try FileManager.default.removeItem(at: phone.path("list"))
            let key = try phone.key()
            try phone.store().begin(key, old: { old }, drop: { old = nil })
            #expect(old != nil, "they stay while the sealed one can't be told")
            _ = try phone.store().recover(key)
            #expect(try phone.named() == [place] && phone.list().folders.isEmpty)
            try phone.store().begin(key, old: { old }, drop: { old = nil })
            #expect(try old == nil && phone.named() == [place])
        }
    }

    @Test func aFileWhoseFamilyWasLetGoOfWhileItCameDownIsntPut() throws {
        try onPhone { phone in
            let place = try phone.place()
            let (card, object) = try phone.seal("late.txt", Data("late".utf8))
            try object.write(to: try phone.store().partial(place, card.content))
            #expect(throws: Stopped.self) { _ = try phone.store().place(card, at: place, try phone.key(), phone.control(), check: { throw Stopped() }) }
            #expect(try phone.store().here().isEmpty)
        }
    }

    @Test func anObjectIdThatIsNoIdNamesNoFile() throws {
        try onPhone { phone in
            var content = try phone.seal("x", Data([1])).0.content
            content.objectId = "../../../list"
            #expect(throws: KeptDoubt.damaged) { try phone.store().partial(try phone.place(), content) }
        }
    }

    // MARK: What lands in the middle of a start

    /* What another thread found, read once it is through. */
    private final class Found: @unchecked Sendable {
        var error: (any Error)?
        var work: () throws -> Void
        init(_ work: @escaping () throws -> Void) { self.work = work }
    }

    /* On another thread, as a job's or a screen's is: were the start to hold the lock from one file to the next, this would wait for it. */
    private func meanwhile(_ phone: Phone, _ work: @escaping () throws -> Void) throws {
        let found = Found(work)
        let home = phone.home
        let done = DispatchSemaphore(value: 0)
        Thread.detachNewThread {
            Offline.$home.withValue(home) { do { try found.work() } catch { found.error = error } }
            done.signal()
        }
        try #require(done.wait(timeout: .now() + 10) == .success, "it had to wait for the start")
        if let error = found.error { throw error }
    }

    /* A start that `work` lands in, before its file number `at` or, as the last, before it writes the list. */
    @discardableResult
    private func startMeeting(_ phone: Phone, at: Int, within: @escaping (() throws -> Void) throws -> Bool = { try $0(); return true }, _ work: @escaping () throws -> Void) throws -> KeptStore.Recovered {
        var next = 0
        let key = try phone.key()
        let store = KeptStore(userId: phone.userId, within: within) { step in
            guard step == "next" else { return }
            defer { next += 1 }
            if next == at { try meanwhile(phone, work) }
        }
        let found = try store.recover(key, now: phone.later)
        #expect(next == 3)
        return found
    }

    @Test(arguments: 0 ... 2, [false, true]) func aFileKeptInTheMiddleOfAStartIsTheOneTheListNames(_ at: Int, _ newer: Bool) throws {
        try onPhone { phone in
            let other = try phone.place()
            // Here, and not in the list: what a start takes back.
            let old = try phone.place()
            let new = try phone.place(old.nodeId)
            try phone.keep(other, "other")
            try phone.put(old, "old")
            if newer { try FileManager.default.setAttributes([.modificationDate: Date(timeIntervalSinceNow: 3600)], ofItemAtPath: phone.file(old, "card").path) }
            try startMeeting(phone, at: at) { try phone.keep(new, "new") }
            #expect(try phone.named() == [other, new])
            #expect(try phone.read(new) == "new")
            #expect(try phone.read(other) == "other")
        }
    }

    @Test(arguments: 0 ... 2, [false, true]) func aFileRemovedInTheMiddleOfAStartStaysGone(_ at: Int, _ listed: Bool) throws {
        try onPhone { phone in
            let other = try phone.place()
            let gone = try phone.place()
            try phone.keep(other, "other")
            if listed { try phone.keep(gone, "gone") } else { try phone.put(gone, "gone") }
            let found = try startMeeting(phone, at: at) { try phone.store().remove(gone, try phone.key()) }
            #expect(found.adopted.isEmpty && found.unopened.isEmpty)
            #expect(try phone.named() == [other])
            #expect(phone.files() == ["card", "kept-key", "list", "object"])
        }
    }

    @Test(arguments: 0 ... 2, [false, true]) func aSignOutInTheMiddleOfAStartLeavesTheNextAccountsFilesAlone(_ at: Int, _ lost: Bool) throws {
        try onPhone { phone in
            let next = KeptStore(userId: UUID().uuidString.lowercased())
            let nextKey = try randomBytes(length: 32)
            let nextSettings = try settingsKeyCreate(userId: next.userId, accountKey: nextKey).envelope
            var ended = false
            let coming = try phone.place()
            let content = try phone.seal("x", Data([1])).0.content
            var part: URL?
            let folder = Offline.KeptFolder(id: UUID().uuidString.lowercased(), name: "Next", workspaceId: phone.drive, keptAt: "2026-12-22T10:00:00Z")
            try phone.keep(try phone.place(), "one")
            try phone.put(try phone.place(), "two")
            if lost { try FileManager.default.removeItem(at: phone.path("list")) }
            #expect(throws: CancellationError.self) {
                try startMeeting(phone, at: at, within: { if ended { return false }; try $0(); return true }) {
                    ended = true
                    try phone.clear()
                    try next.change(try next.makeKey(accountKey: nextKey, served: nextSettings)) { $0.folders = [folder] }
                    let made = try next.partial(coming, content)
                    try Data([1]).write(to: made)
                    try phone.age(made, days: 31)
                    part = made
                }
            }
            guard case .there(let list) = next.openList(try next.makeKey(accountKey: nextKey, served: nextSettings)) else { Issue.record("the next account's list is gone"); return }
            #expect(list.folders == [folder])
            #expect(phone.has(try #require(part)))
        }
    }

    /* A job that was still writing as the account left. */
    @Test func nothingIsKeptForAnAccountThatLeft() throws {
        try onPhone { phone in
            var ended = false
            let store = KeptStore(userId: phone.userId, within: { if ended { return false }; try $0(); return true })
            let place = try phone.place()
            let key = try phone.key()
            let (card, object) = try phone.seal("late.txt", Data("late".utf8))
            let part = try store.partial(place, card.content)
            try object.write(to: part)
            ended = true
            #expect(throws: CancellationError.self) { try store.place(card, at: place, key, phone.control()) }
            #expect(throws: CancellationError.self) { try store.record(phone.entry(place, "late.txt"), key) }
            #expect(throws: CancellationError.self) { try store.change(key) { $0.entries = [phone.entry(place, "late.txt")] } }
            #expect(phone.files() == ["kept-key", part.lastPathComponent])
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

extension OnFakeDrive {
    @Suite struct KeepWantedTests {
        /*
         * Removed or cancelled while what came down is put together: it is recorded nowhere and nothing of it stays, and the version
         * kept before is still the one that opens. Wanted, the same lands. Fails if a keep is put in its place or recorded without
         * asking (what somebody removed was back, after a stop in between too), or if what it had put together outlives it: also
         * where its pieces went under it.
         */
        @Test(arguments: [false, true]) func aKeepNobodyWantsAnyMoreLeavesNothing(keptBefore: Bool) async throws {
            let server = try FakeDrive()
            let phone = try KeptStoreTests.Phone(userId: server.session.userId, drive: server.workspace)
            try await Offline.$home.withValue(phone.home) {
                let vault = try await AttributesTests().readyVault(server)
                await vault.adopt(accountKey: phone.accountKey)
                _ = try phone.key()
                if keptBefore { try phone.keep(try phone.place(server.f), "version one") }
                try await vault.startKept()

                let item = try #require(await vault.item(server.f)), words = Data("ten bytes.".utf8)
                let plan = KeepPlan(nodeId: item.id, versionId: try #require(item.node.currentVersion?.id), name: item.name, chunkCount: 1, ranges: [:], url: "")
                let came = phone.home.appendingPathComponent("came", isDirectory: true)
                try FileManager.default.createDirectory(at: came, withIntermediateDirectories: true)
                try chunkEncrypt(content: try await vault.openVersion(item).content, index: 0, plaintext: words).write(to: came.appendingPathComponent("chunk-0"))

                let before = phone.files()
                func gone(_ from: URL, _ wanted: @escaping @Sendable () -> Bool, _ sourceLocation: SourceLocation = #_sourceLocation) async {
                    await #expect(throws: Offline.KeepEnded.self, sourceLocation: sourceLocation) { try await vault.assembleKeep(plan, from: from, wanted: wanted) }
                    #expect(Offline.entries().map(Offline.bytes) == (keptBefore ? [Data("version one".utf8)] : []), sourceLocation: sourceLocation)
                    #expect(phone.files() == before, sourceLocation: sourceLocation)
                }
                // Before it is in its place, which is where it is asked first.
                let card = phone.file(try #require(KeptPlace(item, family: nil)), "card"), placed = OSAllocatedUnfairLock(initialState: false)
                await gone(came) { placed.withLock { $0 = $0 || FileManager.default.fileExists(atPath: card.path) }; return false }
                #expect(!placed.withLock { $0 })
                // In its place, not yet recorded.
                let asked = OSAllocatedUnfairLock(initialState: 0)
                await gone(came) { asked.withLock { $0 += 1; return $0 == 1 } }
                // Its pieces taken under it.
                await gone(phone.home.appendingPathComponent("nothing", isDirectory: true)) { false }
                try await vault.assembleKeep(plan, from: came) { true }
                #expect(Offline.entries().map(Offline.bytes) == [words])
            }
        }
    }
}

import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

/*
 * Recent puts only the rows it shows in order (`NewestFirst`). It has to say what putting all of them in order would: a person
 * would see a file missing, another in its place, or the list shuffle between two looks.
 */
@Suite struct RecentsTests {
    /* The same numbers every time. */
    private struct Numbers: RandomNumberGenerator {
        var state: UInt64
        mutating func next() -> UInt64 {
            state &+= 0x9E37_79B9_7F4A_7C15
            var z = state
            z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
            z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
            return z ^ (z >> 31)
        }
    }

    private static func item(_ id: String, _ name: String, at updated: String?, in parent: String?, folder: Bool = false, drive: String = "own") -> Opened {
        let version = folder ? nil : VersionView(id: "v-\(id)", objectId: "o", contentKeyEnvelope: "", status: "ready", contentSuite: 3, chunkCount: 1, contentNonce: "",
                                                 plaintextSize: nil, ciphertextSize: nil, readyAt: nil)
        let node = NodeView(id: id, workspaceId: drive, parentId: parent, kind: folder ? "folder" : "file", keyEpoch: 1, parentKeyEpoch: 1, keyEnvelope: "", metadataVersion: 1,
                            metadataEnvelope: "", currentVersion: version, trashedAt: nil, changeSeq: 1, createdAt: nil, updatedAt: updated)
        return Opened(node: node, metadata: NodeMetadata(name: name, mime: nil, size: nil, modified: nil, attributes: [:]), nodeKey: nil)
    }

    /* All of them in Recent's order: by date, then name, then id. */
    private static func ordered(_ items: [(Opened, Date)]) -> [(Opened, Date)] {
        items.sorted { a, b in
            if a.1 != b.1 { return a.1 > b.1 }
            let names = a.0.name.localizedCompare(b.0.name)
            return names == .orderedSame ? a.0.id < b.0.id : names == .orderedAscending
        }
    }

    private static func dated(_ items: [Opened]) -> [(Opened, Date)] { items.map { ($0, $0.changed ?? .distantPast) } }

    /* Recent's rows with everything put in order first, as they were made before. */
    private static func rows(_ items: [Opened], _ limit: Int, _ parentOf: (String) -> String?) -> [Opened] {
        var held: [String: Opened] = [:]
        for item in items { held[item.id] = item }
        var kept: [String: Date] = [:]
        func keptAbove(_ id: String) -> String? {
            var walked: Set<String> = []
            var current = held[id]?.node.parentId ?? parentOf(id)
            while let at = current, walked.insert(at).inserted {
                if kept[at] != nil { return at }
                current = held[at]?.node.parentId ?? parentOf(at)
            }
            return nil
        }
        for (item, when) in ordered(dated(Array(held.values))) {
            if kept.count >= limit { break }
            if let above = keptAbove(item.id) {
                kept[above] = max(kept[above]!, when)
                continue
            }
            var newest = when
            if item.isFolder {
                kept[item.id] = when
                for id in Array(kept.keys) where id != item.id && keptAbove(id) == item.id { newest = max(newest, kept.removeValue(forKey: id)!) }
            }
            kept[item.id] = newest
        }
        return ordered(kept.map { (held[$0.key]!, $0.value) }).map { item, when in
            var row = item
            row.recentAt = when == .distantPast ? nil : when
            return row
        }
    }

    private static func said(_ rows: [Opened]) -> [String] { rows.map { "\($0.node.workspaceId)/\($0.id) \($0.name) \($0.recentAt?.timeIntervalSince1970 ?? -1)" } }

    /*
     * Drives of every shape: many or few items for one moment, some without a date, names alike but for case and accents, folders in
     * folders that changed too, some of them not among the items, and a family's folder with an id of the own drive's. Asked for a
     * few, for more than there are, and for all of them however many.
     */
    @Test func itSaysWhatPuttingAllInOrderWould() {
        let names = ["a.txt", "A.txt", "Ä.txt", "b 2.txt", "b 10.txt", "é.jpg", "e.jpg", "Z", "z", "ß", "ss", "1", "01", "日本.txt", ""]
        for seed in 0 ..< 100 {
            var numbers = Numbers(state: UInt64(seed))
            let moments = [1, 2, 5, 400].randomElement(using: &numbers)!
            let folders = (0 ..< Int.random(in: 1 ... 12, using: &numbers)).map { "folder\($0)" }
            var above: [String: String] = [:]
            for (n, id) in folders.enumerated() where n > 0 { above[id] = folders[Int.random(in: 0 ..< n, using: &numbers)] }
            var items: [Opened] = []
            func when() -> String? {
                if Int.random(in: 0 ..< 10, using: &numbers) == 0 { return nil }
                let n = Int.random(in: 0 ..< moments, using: &numbers)
                return String(format: "2026-12-%02dT%02d:%02d:00.000Z", 1 + n % 28, n % 24, n % 60)
            }
            for id in folders where Bool.random(using: &numbers) {
                items.append(Self.item(id, names.randomElement(using: &numbers)!, at: when(), in: above[id] ?? "top", folder: true))
            }
            for n in 0 ..< Int.random(in: 0 ... 700, using: &numbers) {
                let folder = Int.random(in: 0 ..< 3, using: &numbers) == 0 ? "top" : folders.randomElement(using: &numbers)!
                items.append(Self.item("file\(n)", names.randomElement(using: &numbers)!, at: when(), in: folder))
            }
            for n in 0 ..< 3 where Bool.random(using: &numbers) {
                items.append(Self.item("file\(n)", names.randomElement(using: &numbers)!, at: when(), in: "family", drive: "family"))
            }
            items.shuffle(using: &numbers)
            for limit in [1, 3, 60, items.count + 1, .max] {
                let recents = Recents(items, limit: limit) { above[$0] }
                #expect(Self.said(recents.rows) == Self.said(Self.rows(items, limit) { above[$0] }), "seed \(seed), \(limit) rows")
                #expect(Self.said(recents.latest) == Self.said(Self.ordered(Self.dated(items)).prefix(limit).map(\.0)), "seed \(seed), \(limit) latest")
            }
        }
    }

    /*
     * A folder made with all that is in it, in one moment: it stands for all of it, and what is beside it is still found behind them,
     * also where they come so that each is before those found so far and all are put in order at once.
     */
    @Test(arguments: [false, true]) func aFolderOfManyFromOneMomentHidesNothingBesideIt(reversed: Bool) {
        let now = "2026-12-24T10:00:00.000Z"
        var items = [Self.item("album", "Album", at: now, in: "top", folder: true)]
        for n in 0 ..< 3_000 { items.append(Self.item("in\(n)", "IMG \(10_000 + (reversed ? 2_999 - n : n)).jpg", at: now, in: "album")) }
        items.append(Self.item("beside", "Zebra.txt", at: now, in: "top"))
        items.append(Self.item("older", "Letter.txt", at: "2026-12-23T10:00:00.000Z", in: "top"))
        let recents = Recents(items, limit: 60) { _ in nil }
        #expect(recents.rows.map(\.id) == ["album", "beside", "older"])
        #expect(recents.latest.count == 60 && recents.latest.first?.id == "album")
    }
}

import Foundation
import Testing
@testable import HushOSKit

/*
 * The tags registry is one document every client of the workspace writes. A save that rebuilt it from
 * the fields this version knows would erase whatever a newer client keeps there (on the registry, on a
 * tag, beside the memberships) the moment someone tagged a file on this phone.
 */
struct TagRegistryTests {
    let work = "11111111-1111-4111-8111-111111111111"
    let home = "22222222-2222-4222-8222-222222222222"
    let fileA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
    let fileB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"

    var document: String {
        """
        {"version":2,"order":"manual",
         "tags":[{"id":"\(work)","name":"Work","colour":"blue","pinned":true},
                 {"id":"\(home)","name":"Home","colour":"teal","icon":"house"}],
         "items":{"\(work)":["\(fileA)"],"\(home)":["\(fileA)","\(fileB)"],"smart:recent":["\(fileB)"]}}
        """
    }

    /* What a save writes, as the next device reads it. */
    func saved(_ registry: TagRegistry) throws -> [String: Any] {
        try #require(try JSONSerialization.jsonObject(with: Data(try registry.json().utf8)) as? [String: Any])
    }

    func tag(_ document: [String: Any], _ id: String) throws -> [String: Any] {
        try #require((document["tags"] as? [[String: Any]])?.first { $0["id"] as? String == id })
    }

    func members(_ document: [String: Any], _ id: String) -> [String]? {
        (document["items"] as? [String: Any])?[id] as? [String]
    }

    /*
     * A slow read of the list comes back after a tag was added and saved: the saved list stays on screen, and the next read of
     * it lands. Each folder's list is its own. Fails if whatever answers last is shown (the new tag vanished until the next refresh).
     */
    @Test func anOlderReadNeverShowsOverANewerSave() throws {
        var lists = TagLists()
        var before = TagRegistry.empty
        _ = try before.add(name: "Beach")
        var saved = before
        _ = try saved.add(name: "Trips")
        lists.show(TagList(registry: saved, version: 4), in: "Area")
        lists.show(TagList(registry: before, version: 3), in: "area")
        #expect(lists["area"].tags.map(\.name) == ["Beach", "Trips"])
        lists.show(TagList(registry: before, version: 1), in: nil)
        #expect(lists[nil].tags.map(\.name) == ["Beach"])
        // Deleted elsewhere, at a later version: shown, and what was narrowed to it is let go of; the tag left still stands.
        lists.show(TagList(registry: before, version: 5), in: "area")
        let trips = try #require(saved.tags.last?.id)
        #expect(saved.standing(trips) == trips && lists["area"].standing(trips) == nil)
        #expect(lists["area"].standing(before.tags.first?.id) != nil && lists["area"].standing(nil) == nil)
        // Let go of, and the family's list read again from its start.
        lists.drop("AREA")
        lists.show(TagList(registry: before, version: 2), in: "area")
        #expect(lists["area"].tags.count == 1)
    }

    /* The list kept on this phone is looked at, never taken for read: whatever the server says then stands, an older or an empty list too. */
    @Test func theListKeptHereGivesWayToWhateverTheServerSays() throws {
        var kept = TagRegistry.empty
        _ = try kept.add(name: "Beach")
        var lists = TagLists()
        lists.showKept(kept)
        #expect(lists[nil].tags.map(\.name) == ["Beach"] && !lists.holds(nil))
        lists.show(TagList(registry: .empty, version: 0), in: nil)
        #expect(lists[nil].tags.isEmpty && lists.holds(nil))
        // Read already: the copy isn't put over it, nor taken away with a refusal.
        lists.showKept(kept)
        lists.dropKept()
        #expect(lists[nil].tags.isEmpty && lists.holds(nil))
        lists = TagLists()
        lists.showKept(kept)
        lists.dropKept()
        #expect(lists[nil].tags.isEmpty)
    }

    /*
     * Another device put the tag on more than the question said: nothing is removed, and the words give the number now. Fails
     * if a tag comes off items nobody was asked about.
     */
    @Test func aTagIsRemovedOnlyFromWhatTheQuestionCounted() throws {
        var registry = TagRegistry.empty
        let beach = try registry.add(name: "Beach").id
        for item in ["a", "b"] { try registry.assign(item, tagIds: [beach]) }
        #expect(throws: AuthError.message("“Beach” is on 2 items now. Nothing was removed.")) { try registry.remove(beach, count: 1) }
        #expect(registry.nodes(with: beach).count == 2)
        try registry.remove(beach, count: 2)
        #expect(registry.tags.isEmpty && registry.nodes(with: beach).isEmpty)
    }

    @Test func newTagsTakeTheFolderSwatchesInTurnAndOldPresetsAreKept() throws {
        var registry = try TagRegistry(json: Data(document.utf8))
        #expect(registry.tags.first { $0.id == work }?.colour == "blue")
        var colours: [String] = []
        for index in 0 ... TagRegistry.offered.count { colours.append(try registry.add(name: "Tag \(index)").colour) }
        // Two tags are there already, so the cycle starts at the third swatch and comes round.
        let expected = (0 ... TagRegistry.offered.count).map { TagRegistry.offered[($0 + 2) % TagRegistry.offered.count] }
        #expect(colours == expected)
        #expect(TagRegistry.offered.allSatisfy { $0.hasPrefix("#") && $0.count == 7 && $0 == $0.lowercased() })
        #expect(TagRegistry.colourName("#e488be") == "Pink")
        #expect(TagRegistry.colourName("teal") == "Teal")
        #expect(TagRegistry.colourName("#123456") == "Custom")
    }

    @Test func unknownFieldsSurviveAddRenameRemoveAndAssign() throws {
        var registry = try TagRegistry(json: Data(document.utf8))
        let added = try registry.add(name: "Taxes")
        try registry.rename(work, to: "Office")
        try registry.assign(fileB, tagIds: [work, added.id])
        registry.remove(home)
        let json = try saved(try TagRegistry(json: Data(try registry.json().utf8)))

        #expect(json["order"] as? String == "manual")
        #expect(try tag(json, work)["pinned"] as? Bool == true)
        #expect(members(json, "smart:recent") == [fileB])
        // The edits themselves.
        #expect(try tag(json, work)["name"] as? String == "Office")
        #expect(members(json, work) == [fileA, fileB])
        #expect(members(json, added.id) == [fileB])
        #expect((json["tags"] as? [[String: Any]])?.compactMap { $0["id"] as? String } == [work, added.id])
        #expect(members(json, home) == nil)
        #expect(json["version"] as? Int == 2)
    }

    @Test func aTagKeepsItsOwnUnknownFieldsUntilItIsRemoved() throws {
        var registry = try TagRegistry(json: Data(document.utf8))
        registry.recolour(home, to: "#00aa88")
        #expect(try tag(try saved(registry), home)["icon"] as? String == "house")
        #expect(try tag(try saved(registry), home)["colour"] as? String == "#00aa88")
        registry.remove(home)
        #expect((try saved(registry)["tags"] as? [Any])?.count == 1)
    }

    @Test func unassigningEmptiesOnlyThatTagAndKeepsTheOthersInOrder() throws {
        var registry = try TagRegistry(json: Data(document.utf8))
        // fileA stays in Home: it keeps its place ahead of fileB rather than moving to the end.
        try registry.assign(fileA, tagIds: [home])
        let json = try saved(registry)
        #expect(members(json, work) == nil)
        #expect(members(json, home) == [fileA, fileB])
        #expect(members(json, "smart:recent") == [fileB])
    }

    @Test func aRegistryFromANewerFormatIsRefusedRatherThanRewritten() {
        #expect(throws: AuthError.self) {
            try TagRegistry(json: Data(document.replacingOccurrences(of: #""version":2"#, with: #""version":3"#).utf8))
        }
    }

    @Test func anEmptyRegistrySavesTheWebsShape() throws {
        var registry = TagRegistry.empty
        let tag = try registry.add(name: "Work")
        try registry.assign(fileA, tagIds: [tag.id])
        let json = try saved(registry)
        #expect(Set(json.keys) == ["version", "tags", "items"])
        #expect(members(json, tag.id) == [fileA])
    }

    /*
     * The tag sheet read fileA carrying Work and Home; the person turned Home off. Meanwhile another member put a tag
     * of their own on fileA, so the list the save reads again has it. Only the person's change applies: Home comes off,
     * the other member's tag stays, Work stays. Fails if the sheet's whole selection is written over the fresh list.
     */
    @Test func aChoiceAppliesOnlyWhatThePersonChangedOverAnotherMembersTag() throws {
        var fresh = try TagRegistry(json: Data(document.utf8))
        let theirs = try fresh.add(name: "Receipts")
        try fresh.assign(fileA, tagIds: [work, home, theirs.id])
        try fresh.applyChoice(to: fileA, read: [work, home], chosen: [work])
        #expect(Set(fresh.tags(of: fileA).map(\.id)) == [work, theirs.id])
        // Turned on here, it is added; a tag removed from the list meanwhile is not brought back.
        try fresh.applyChoice(to: fileB, read: [home], chosen: [home, work, "gone"])
        #expect(Set(fresh.tags(of: fileB).map(\.id)) == [home, work])
    }
}

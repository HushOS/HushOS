import Testing
@testable import HushOSKit

/*
 * Kind, the order the web's sort.test.ts pins with the same names: folders first by name, then files
 * grouped by the core's kind order (alphabetical, Other last), names in natural order within a kind.
 */
@Suite struct SortKeyTests {
    private static func file(_ name: String) -> Opened { opened(name, version: "v-\(name)", name: name) }
    private static func folder(_ name: String) -> Opened { opened(name, name: name) }

    // Shuffled on purpose: one file of most kinds, three images, two of no known type, and a
    // folder whose name ends like an archive.
    private static let mixed: [Opened] = [
        file("clip.mov"), file("payload.bin"), file("b.png"), folder("Zeta"), file("budget.xlsx"), file("a10.PNG"),
        file("Report.pdf"), file("README"), file("main.rs"), folder("Shots.zip"), file("a2.jpg"), file("song.mp3"),
        file("notes.md"), file("deck.key"), file("backup.tar.gz"),
    ]

    @Test func kindPutsFoldersFirstThenGroupsFilesByKindWithNamesInNaturalOrderAndUnknownTypesLast() {
        #expect(SortKey.kind.sort(Self.mixed, ascending: true).map(\.name) == [
            "Shots.zip", "Zeta",
            "backup.tar.gz", // Archive
            "song.mp3", // Audio
            "main.rs", // Code
            "notes.md", // Document
            "a2.jpg", "a10.PNG", "b.png", // Image
            "Report.pdf", // PDF
            "deck.key", // Presentation
            "budget.xlsx", // Spreadsheet
            "clip.mov", // Video
            "payload.bin", "README", // Other
        ])
    }

    @Test func kindDescendingReversesTheKindsButKeepsFoldersFirstAndNamesAToZ() {
        #expect(SortKey.kind.sort(Self.mixed, ascending: false).map(\.name) == [
            "Shots.zip", "Zeta",
            "payload.bin", "README", // Other
            "clip.mov", "budget.xlsx", "deck.key", "Report.pdf",
            "a2.jpg", "a10.PNG", "b.png", // Image
            "notes.md", "main.rs", "song.mp3", "backup.tar.gz",
        ])
    }

    @Test func aSavedKeyStillReads() {
        // AppStorage keeps the raw value: what older builds saved must still read back beside Kind's.
        #expect(["name", "modified", "size", "kind"].map { SortKey(rawValue: $0) } == [.name, .modified, .size, .kind])
    }
}

import Testing
@testable import HushOSKit

/* Each picked file is placed on its own, by its position in the pick: two picks can share a name. */
struct UploadNamesTests {
    @Test func twoFreePicksOfOneNameLandUnderTwoNames() {
        var taken = ["Day 1", "Cover.jpg"]
        let placed = UploadNames.place(["Notes.txt", "Notes.txt"], existingFiles: ["Cover.jpg"], taken: &taken)
        #expect(placed == [.free("Notes.txt"), .free("Notes (2).txt")])
        #expect(taken == ["Day 1", "Cover.jpg", "Notes.txt", "Notes (2).txt"])
    }

    @Test func aDifferentCaseIsStillTheSameName() {
        var taken: [String] = []
        let placed = UploadNames.place(["notes.txt", "NOTES.TXT", "Notes.txt"], existingFiles: [], taken: &taken)
        #expect(placed == [.free("notes.txt"), .free("NOTES (2).TXT"), .free("Notes (3).txt")])
    }

    @Test func everyPickOfATakenNameIsItsOwnQuestion() {
        var taken = ["Notes.txt"]
        let placed = UploadNames.place(["Notes.txt", "Plan.txt", "notes.txt"], existingFiles: ["Notes.txt"], taken: &taken)
        #expect(placed == [.clash, .free("Plan.txt"), .clash])
    }

    @Test func aMovedNameSkipsNamesAlreadyThere() {
        // "Notes (2).txt" is in the folder, so the second pick of Notes.txt takes "(3)".
        var taken = ["Notes (2).txt"]
        let placed = UploadNames.place(["Notes.txt", "Notes.txt"], existingFiles: ["Notes (2).txt"], taken: &taken)
        #expect(placed == [.free("Notes.txt"), .free("Notes (3).txt")])
    }

    @Test func aFileMayShareItsNameWithAFolderThere() {
        var taken = ["Day 1"]
        let placed = UploadNames.place(["Day 1"], existingFiles: [], taken: &taken)
        #expect(placed == [.free("Day 1")])
    }

    /* A Mac writes "é" as two letters; what is there may have it as one. Compared by their bytes: Swift calls the two equal. */
    @Test func aNameInAnotherSpellingIsTheSameName() {
        let (composed, apart) = ("caf\u{e9}.txt", "cafe\u{301}.txt")
        var taken: [String] = []
        #expect(UploadNames.place([apart], existingFiles: [composed], taken: &taken) == [.clash])
        #expect(UploadNames.place([composed, apart], existingFiles: [], taken: &taken) == [.free(composed), .free("cafe\u{301} (2).txt")])
        guard case let .free(given) = UploadNames.place([apart], existingFiles: [], taken: &taken)[0] else { Issue.record("asked"); return }
        #expect(Array(given.utf8) == Array(apart.utf8))
    }

    /* The core's key, not Swift's lower case, which ends the first word in another letter than the second. */
    @Test func aNameIsComparedAsTheCoreComparesIt() {
        var taken: [String] = []
        #expect(UploadNames.place(["ΟΔΟΣ"], existingFiles: ["οδος"], taken: &taken) == [.clash])
        #expect(UploadNames.place(["οδος", "ΟΔΟΣ"], existingFiles: [], taken: &taken) == [.free("οδος"), .free("ΟΔΟΣ (2)")])
    }

    /* Thousands of picks, half of one name, and ones that take a number themselves. */
    @Test func manyPicksOfOneNameEachGetTheirOwn() {
        var taken: [String] = []
        let placed = UploadNames.place((0 ..< 5_000).map { $0.isMultiple(of: 2) ? "Photo.jpg" : "Photo (\($0)).jpg" }, existingFiles: [], taken: &taken)
        #expect(placed.count == 5_000 && Set(taken.map { $0.lowercased() }).count == 5_000)
    }

    @Test func freeNamesCountUpAndKeepTheExtension() {
        #expect(UploadNames.freeName("report.pdf", among: []) == "report.pdf")
        #expect(UploadNames.freeName("report.pdf", among: ["Report.PDF", "report (2).pdf"]) == "report (3).pdf")
        #expect(UploadNames.freeName("README", among: ["README"]) == "README (2)")
    }

    /* A name of 255 letters is cut for its number, or no try of it would be a name the core takes. */
    @Test func aNextFreeNameStaysWithinTheLimit() {
        let name = String(repeating: "😀", count: 251) + ".txt"
        #expect(UploadNames.freeName(name, among: [name]) == String(repeating: "😀", count: 247) + " (2).txt")
    }

    /*
     * Shared files are named one after another, and between two of them another upload starts, and lands. Fails if the next one gets
     * that one's name, if another folder's counts, or if a pass that is over still holds names.
     */
    @Test func whatIsAddedDuringAPassIsTaken() {
        var passes = NamePasses()
        let names = passes.begin(in: "files", taken: ["a.pdf"])
        names.hold(names: ["b.pdf"])
        #expect(names.next(name: "c.pdf") == "c.pdf")
        passes.added("d.pdf", to: "files")
        passes.added("e.pdf", to: "elsewhere")
        #expect(["a.pdf", "b.pdf", "c.pdf", "D.pdf", "e.pdf"].map { names.next(name: $0) } == ["a (2).pdf", "b (2).pdf", "c (2).pdf", "D (2).pdf", "e.pdf"])
        passes.end(names)
        passes.added("f.pdf", to: "files")
        #expect(names.next(name: "f.pdf") == "f.pdf")
    }
}

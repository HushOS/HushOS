import os

/*
 * How long a family folder takes, as intervals in Instruments' Points of Interest (docs/family-fast-open-design.md, section 5):
 * `Family rows`, from a family folder's screen to its rows handed to it; `Build family index`, one folder's feed read from
 * the start and opened; `Check family`, one family's check. They say how many and how it ended, never which family or folder.
 */
public enum FamilyMarks {
    static let marks = OSSignposter(subsystem: "com.hushos.app", category: .pointsOfInterest)

    /* How an opened folder's interval ends: its rows were in memory as it opened, they came, or it was left before they did. */
    private enum Ending: String { case held, came, left }

    /* The folders on screen that have no rows yet: a folder is opened once, however often its screen says so. */
    @MainActor private static var open: [String: OSSignpostIntervalState] = [:]

    /* A family folder's screen appeared, with `rows` items where they are in memory already. */
    @MainActor public static func opened(_ folder: String, rows: Int?) {
        let folder = folder.lowercased()
        guard open[folder] == nil else { return }
        open[folder] = marks.beginInterval("Family rows", id: marks.makeSignpostID())
        if let rows { end(folder, .held, rows) }
    }

    /* The folder's rows are in: none is an answer too, for an empty folder. */
    @MainActor public static func shown(_ folder: String, rows: Int) { end(folder.lowercased(), .came, rows) }

    @MainActor public static func left(_ folder: String) { end(folder.lowercased(), .left, 0) }

    @MainActor private static func end(_ folder: String, _ ending: Ending, _ rows: Int) {
        guard let state = open.removeValue(forKey: folder) else { return }
        marks.endInterval("Family rows", state, "\(ending.rawValue, privacy: .public), \(rows) rows")
    }
}

import Foundation
import HushOSCore

/*
 * Where each picked file's name lands in its destination folder, worked out per pick in
 * pick order, never by name: two picked files can share a name (chosen from different
 * folders), and each needs its own answer and its own name.
 */
public enum UploadNames {
    public enum Placement: Equatable, Sendable {
        /* Nothing of this name is there: it goes under this name, its own or the next free one. */
        case free(String)
        /* A file of this name (whatever its case) is there already, and the person is asked about it. */
        case clash
    }

    /* What two names are compared by: the core's `nameKey`, asked only where a name isn't plain ASCII. */
    public static func key(_ name: String) -> String { name.utf8.allSatisfy { $0 < 128 } ? name.lowercased() : nameKey(name: name) }

    /*
     * For each picked name, in order: a clash when a file of that name is in the folder, else
     * free. A free name an earlier pick already took gets the next "(n)" name instead, so two
     * picked files never land under one name; there is nothing there to replace, so it isn't
     * asked about. `taken` holds every name in the folder (files and folders) and comes back
     * with the free names added, for the kept-both names suggested next.
     */
    public static func place(_ names: [String], existingFiles: [String], taken: inout [String]) -> [Placement] {
        place(names.map { ($0, false) }, existingFiles: existingFiles, taken: &taken)
    }

    /* The same with Live Photos among them (`live`): one name for the picture and its video, asked about once if either is taken. */
    public static func place(_ picks: [(name: String, live: Bool)], existingFiles: [String], taken: inout [String]) -> [Placement] {
        let files = Set(existingFiles.map(key))
        let asked = picks.map { name, live in both(name, live).contains { files.contains(key($0)) } }
        // Only another pick moves a name on: a file may still share its name with a folder there.
        var picked: Set<String> = []
        // First what a Live Photo that is asked about would add: Replace keeps its name, so no other pick may have it.
        for (pick, isAsked) in zip(picks, asked) where isAsked {
            let adds = both(pick.name, pick.live).filter { !files.contains(key($0)) }
            picked.formUnion(adds.map(key))
            taken += adds
        }
        // Handed to the core once, at the first name that is another pick's.
        var given: FreeNames?
        return zip(picks, asked).map { pick, isAsked in
            if isAsked { return .clash }
            let (name, live) = pick
            let free: String
            if both(name, live).contains(where: { picked.contains(key($0)) }) {
                let held = given ?? FreeNames(taken: taken)
                given = held
                free = held.next(name, live: live)
            } else {
                free = name
                given?.hold(names: both(name, live))
            }
            picked.formUnion(both(free, live).map(key))
            taken += both(free, live)
            return .free(free)
        }
    }

    /* What goes into the folder under `name`: a Live Photo's video too. */
    public static func both(_ name: String, _ live: Bool) -> [String] { live ? [name, LivePhoto.videoName(beside: name)] : [name] }

    /*
     * "report.pdf" becomes "report (2).pdf", then "(3)", until the name is free (whatever its case), for a Live Photo's video
     * too: one rule for every app. For one name; many into one folder ask the core's `FreeNames`, which has what is taken once.
     */
    public static func freeName(_ name: String, live: Bool = false, among taken: [String]) -> String {
        live ? FreeNames(taken: taken).next(name, live: true) : nextName(name: name, taken: taken)
    }
}

/*
 * Names given out in a folder over a while, one file after another: whatever else is added to that folder meanwhile is taken too. One
 * that starts and lands in between is in no list that is asked for afterwards.
 */
public struct NamePasses {
    private var passes: [(folder: String, names: FreeNames)] = []
    public init() {}

    public mutating func begin(in folder: String, taken: [String]) -> FreeNames {
        let names = FreeNames(taken: taken)
        passes.append((folder, names))
        return names
    }

    public func added(_ name: String, to folder: String) {
        for pass in passes where pass.folder == folder { pass.names.hold(names: [name]) }
    }

    public mutating func end(_ names: FreeNames) { passes.removeAll { $0.names === names } }
}

extension FreeNames {
    /* The next free name, for a Live Photo one its video can have as well. */
    public func next(_ name: String, live: Bool) -> String { live ? nextWith(name: name, ending: LivePhoto.videoEnding) : next(name: name) }
}

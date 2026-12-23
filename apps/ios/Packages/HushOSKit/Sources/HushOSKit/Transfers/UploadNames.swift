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
        let files = Set(existingFiles.map(key))
        // Only another pick moves a name on: a file may still share its name with a folder there.
        var picked: Set<String> = []
        // Handed to the core once, at the first name that is another pick's.
        var given: FreeNames?
        return names.map { name in
            if files.contains(key(name)) { return .clash }
            let free: String
            if picked.contains(key(name)) {
                let held = given ?? FreeNames(taken: taken)
                given = held
                free = held.next(name: name)
            } else {
                free = name
                given?.hold(names: [name])
            }
            picked.insert(key(free))
            taken.append(free)
            return .free(free)
        }
    }

    /*
     * "report.pdf" becomes "report (2).pdf", then "(3)", until the name is free (whatever its case): one rule for every app.
     * For one name; many into one folder ask the core's `FreeNames`, which has what is taken once.
     */
    public static func freeName(_ name: String, among taken: [String]) -> String { nextName(name: name, taken: taken) }
}

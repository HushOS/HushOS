import Foundation

/*
 * Which of the own drive's folders a pull the server answered lists again: each one shown whose own row, or a row in it,
 * changed, and every one a withdrawal of the catalogue took off the screens, changed or not. A screen still on a withdrawn
 * folder (its list, the Move picker) waits on its listing, and nothing else lists it again: the pull after a lifted
 * suspension may change nothing at all.
 */
public enum FolderRelist {
    /* `shown`: each folder on screen with the ids of the rows it lists. */
    public static func after(_ touched: Set<String>, shown: [String: [String]], withdrawn: Set<String>) -> Set<String> {
        let changed = shown.filter { id, rows in touched.contains(id) || rows.contains(where: touched.contains) }.keys
        return withdrawn.union(changed)
    }
}

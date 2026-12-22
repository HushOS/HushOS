import Foundation

/*
 * Which folder each item was last seen in, on disk, so a process that just started finds one the system asks for by id alone.
 * Every process of ours shares the file: on a Mac each of Finder's locations has one of its own, and the app another. So a
 * change is made to what the file holds then, under a lock. Writing one process's own list over it loses the others' items,
 * which then open only once their folder is listed again.
 */
struct ParentIndex: Sendable {
    let file: URL
    /* Tests: each time the file is written. */
    var wrote: (@Sendable () -> Void)?

    func read() -> [String: String] {
        (try? Data(contentsOf: file)).flatMap { try? JSONDecoder().decode([String: String].self, from: $0) } ?? [:]
    }

    /* Another process wrote since `seen`: worth reading again. */
    func version() -> Date? { (try? FileManager.default.attributesOfItem(atPath: file.path))?[.modificationDate] as? Date }

    /* Whether it was written, or needed no writing. */
    func change(_ body: (inout [String: String]) -> Void) -> Bool {
        var done = false
        FileLock.withLock(file.path + ".lock") {
            let before = read()
            var now = before
            body(&now)
            guard now != before else { done = true; return }
            guard (try? JSONEncoder().encode(now).write(to: file, options: .atomic)) != nil else { return }
            done = true
            wrote?()
        }
        return done
    }
}

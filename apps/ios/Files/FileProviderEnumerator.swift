import FileProvider
import HushOSKit
import os

private let log = Logger(subsystem: "com.hushos.app.files", category: "enumerator")
/* Listing a folder, for Instruments' Points of Interest: timed alike before and after the shared crate (docs/client-design.md, section 8). */
private let marks = OSSignposter(subsystem: "com.hushos.app.files", category: .pointsOfInterest)

/* Files keeps an enumerator open across sign-ins, so each pass goes through the gate again rather than keeping a vault. */
final class FileProviderEnumerator: NSObject, NSFileProviderEnumerator {
    private let container: NSFileProviderItemIdentifier
    private let gate: FilesGate<Vault>

    init(container: NSFileProviderItemIdentifier, gate: FilesGate<Vault>) {
        self.container = container
        self.gate = gate
        super.init()
    }

    func invalidate() {}

    func enumerateItems(for observer: NSFileProviderEnumerationObserver, startingAt page: NSFileProviderPage) {
        Task {
            var asked: Vault?
            // A folder's listing, from the gate on: a cold one opens the workspace first. Each its own id, as Files may
            // ask for two folders at once. The working set and the Trash list nothing here.
            let folder = container != .workingSet && container != .trashContainer
            let listing = folder ? marks.beginInterval("List folder", id: marks.makeSignpostID()) : nil
            defer { if let listing { marks.endInterval("List folder", listing) } }
            do {
                let vault = try gate.open()
                asked = vault
                let rootId = try await vault.rootId()
                if !folder {
                    observer.finishEnumerating(upTo: nil)
                    return
                }
                let folderId = container == .rootContainer ? rootId : container.rawValue
                let children = try await vault.listChildren(of: folderId)
                var items: [FileProviderItem] = []
                for child in children.children {
                    if let opened = try await vault.heldItem(child.id) { items.append(FileProviderItem(opened, rootId: rootId)) }
                }
                log.notice("container \(self.container.rawValue, privacy: .public): \(children.children.count) children, \(items.count) items")
                try AppLock.shared.requireFilesAllowed()
                observer.didEnumerate(items)
                observer.finishEnumerating(upTo: nil)
            } catch {
                log.error("container \(self.container.rawValue, privacy: .public) failed: \(String(describing: type(of: error)), privacy: .public) \(String(describing: error), privacy: .private)")
                observer.finishEnumeratingWithError(FileProviderExtension.translate(await FileProviderExtension.said(error, of: container, asked)))
            }
        }
    }

    /* The Drive's change feed: the anchor is the change sequence Files has seen. */
    func enumerateChanges(for observer: NSFileProviderChangeObserver, from anchor: NSFileProviderSyncAnchor) {
        let since = Int(String(data: anchor.rawValue, encoding: .utf8) ?? "0") ?? 0
        Task {
            var asked: Vault?
            do {
                let vault = try gate.open()
                asked = vault
                let rootId = try await vault.rootId()
                guard let changes = try await vault.changes(since: since) else {
                    observer.finishEnumeratingWithError(NSFileProviderError(.syncAnchorExpired))
                    return
                }
                try AppLock.shared.requireFilesAllowed()
                // Deletions first: a folder trashed and a new one of the same name made in its place arrive in one
                // batch, and Files gives the newcomer a "2" if the old one still holds the name when it lands.
                if !changes.deleted.isEmpty { observer.didDeleteItems(withIdentifiers: changes.deleted.map { NSFileProviderItemIdentifier($0) }) }
                if !changes.updated.isEmpty { observer.didUpdate(changes.updated.map { FileProviderItem($0, rootId: rootId) }) }
                log.notice("changes since \(since): \(changes.updated.count) updated, \(changes.deleted.count) deleted, next \(changes.nextCursor)")
                observer.finishEnumeratingChanges(upTo: NSFileProviderSyncAnchor(String(changes.nextCursor).data(using: .utf8)!), moreComing: changes.hasMore)
            } catch {
                observer.finishEnumeratingWithError(FileProviderExtension.translate(await FileProviderExtension.said(error, of: .workingSet, asked)))
            }
        }
    }

    func currentSyncAnchor(completionHandler: @escaping (NSFileProviderSyncAnchor?) -> Void) {
        Task {
            guard let vault = try? gate.open() else { completionHandler(nil); return }
            let seq = (try? await vault.loadWorkspace().changeSeq) ?? 0
            completionHandler(NSFileProviderSyncAnchor(String(seq ?? 0).data(using: .utf8)!))
        }
    }
}

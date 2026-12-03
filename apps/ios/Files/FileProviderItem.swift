import FileProvider
import HushOSKit
import UniformTypeIdentifiers

/* A node as Files sees it: name, type, size and dates from the decrypted metadata. */
final class FileProviderItem: NSObject, NSFileProviderItem {
    private let opened: Opened
    private let rootId: String

    init(_ opened: Opened, rootId: String) {
        self.opened = opened
        self.rootId = rootId
    }

    var itemIdentifier: NSFileProviderItemIdentifier {
        opened.node.id == rootId ? .rootContainer : NSFileProviderItemIdentifier(opened.node.id)
    }

    var parentItemIdentifier: NSFileProviderItemIdentifier {
        guard opened.node.id != rootId, let parentId = opened.node.parentId, parentId != rootId else {
            return .rootContainer
        }
        return NSFileProviderItemIdentifier(parentId)
    }

    var filename: String { opened.node.id == rootId ? "HushOS" : opened.metadata.name }

    var contentType: UTType {
        if opened.node.kind == "folder" { return .folder }
        if let mime = opened.metadata.mime, let type = UTType(mimeType: mime) { return type }
        let ext = (opened.metadata.name as NSString).pathExtension
        return UTType(filenameExtension: ext) ?? .data
    }

    /* Everything Files can do with a node; the extension carries each out against the Drive API. */
    var capabilities: NSFileProviderItemCapabilities {
        if FilesDomain.readOnly { return opened.node.kind == "folder" ? [.allowsReading, .allowsContentEnumerating, .allowsEvicting] : [.allowsReading, .allowsEvicting] }
        // `allowsEvicting` is what lets Files offer "Remove Download" and, with pinning declared, "Keep Downloaded".
        return opened.node.kind == "folder"
            ? [.allowsReading, .allowsContentEnumerating, .allowsAddingSubItems, .allowsRenaming, .allowsReparenting, .allowsTrashing, .allowsDeleting, .allowsEvicting]
            : [.allowsReading, .allowsWriting, .allowsRenaming, .allowsReparenting, .allowsTrashing, .allowsDeleting, .allowsEvicting]
    }

    #if os(macOS)
    /*
     * The permissions Finder goes by. The system leaves the top folder open whatever this says, so a file can still be put
     * there: `createItem` says it isn't in HushOS, and leaving keeps it (FilesDomain.removeAll).
     */
    var fileSystemFlags: NSFileProviderFileSystemFlags {
        guard FilesDomain.readOnly else { return opened.node.kind == "folder" ? [.userReadable, .userWritable, .userExecutable] : [.userReadable, .userWritable] }
        return opened.node.kind == "folder" ? [.userReadable, .userExecutable] : [.userReadable]
    }
    #endif

    var documentSize: NSNumber? { opened.size.map { NSNumber(value: $0) } }

    var contentModificationDate: Date? { opened.modified }

    var creationDate: Date? { parseDate(opened.node.createdAt) }

    var itemVersion: NSFileProviderItemVersion {
        NSFileProviderItemVersion(
            contentVersion: (opened.node.currentVersion?.id ?? "none").data(using: .utf8)!,
            // What Finder may do is part of it: an item it already has is read again when that changes.
            metadataVersion: "\(opened.node.metadataVersion)\(FilesDomain.readOnly ? "-r" : "")".data(using: .utf8)!
        )
    }

}

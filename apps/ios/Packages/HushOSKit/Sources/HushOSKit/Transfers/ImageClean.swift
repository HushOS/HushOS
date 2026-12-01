import Foundation
import HushOSCore

/*
 * Sharing a photo without where it was taken (docs/editing-design.md, "As built: cleaned share
 * copies"), as the web's `lib/images/clean-copy.ts` does: Who can open this?'s Remove location and
 * camera details. The image goes through Convert's own path (ImageConvert.produce: ImageIO, the
 * core's WebP) in its own format at its own size, with everything but the colour profile removed
 * and the orientation drawn into the pixels, and is saved through the save path, signed as its
 * source is. Then either a new file beside it, "<name> (cleaned).<ext>" (the next free name on a
 * clash), which the sheet shares or links in its place, or a new version of the original after
 * which every earlier version is deleted, so the file shared holds none of them. Uploads are never
 * cleaned; only what the person asks for here.
 */
public enum ImageClean {
    public enum Mode: Sendable, Equatable { case copy, replace }

    public struct Plan: Sendable, Equatable {
        /* What the cleaned image is written as: its own format, JPEG for HEIC. */
        public let format: ImageFormat
        /* Replace and delete the original only where the format stays the same. */
        public let replaceable: Bool
    }

    private static let byMime: [String: String] = [
        "image/jpeg": "jpeg", "image/jpg": "jpeg", "image/pjpeg": "jpeg", "image/png": "png", "image/webp": "webp",
        "image/heic": "heic", "image/heif": "heic", "image/heic-sequence": "heic", "image/heif-sequence": "heic",
    ]
    private static let byExtension: [String: String] = [
        "jpg": "jpeg", "jpeg": "jpeg", "jpe": "jpeg", "png": "png", "webp": "webp", "heic": "heic", "heif": "heic",
    ]

    /*
     * Whether Remove location and camera details is offered for `item`, and how: JPEG, PNG and WebP
     * cleaned as themselves, HEIC as JPEG. Nil for folders, everything else (GIF, AVIF, BMP among
     * them, as on the web) and a file with no content. A typed kind decides; the name only without one.
     */
    public static func plan(_ item: Opened) -> Plan? {
        guard !item.isFolder, item.node.currentVersion != nil, item.node.parentId != nil else { return nil }
        let mime = item.metadata.mime?.lowercased().split(separator: ";").first.map { $0.trimmingCharacters(in: .whitespaces) }
        let kind: String?
        if let mime, !mime.isEmpty, mime != "application/octet-stream" {
            kind = byMime[mime]
        } else {
            kind = byExtension[(item.name as NSString).pathExtension.lowercased()]
        }
        switch kind {
        case "jpeg": return Plan(format: .jpeg, replaceable: true)
        case "png": return Plan(format: .png, replaceable: true)
        case "webp": return Plan(format: .webp, replaceable: true)
        case "heic": return Plan(format: .jpeg, replaceable: false)
        default: return nil
        }
    }

    /* "IMG_0001.HEIC" cleaned: "IMG_0001 (cleaned).jpg", the core's converted name of "IMG_0001 (cleaned).HEIC". */
    public static func cleanedName(_ name: String, format: ImageFormat) -> String {
        imageConvertedName(source: sourceForCopy(name), format: format, resized: false)
    }

    static func sourceForCopy(_ name: String) -> String {
        let ns = name as NSString
        let dot = ns.range(of: ".", options: .backwards).location
        let hasDot = dot != NSNotFound && dot > 0
        var base = (hasDot ? ns.substring(to: dot) : name).trimmingCharacters(in: .whitespaces)
        if base.isEmpty { base = "Image" }
        return "\(base) (cleaned)" + (hasDot ? ns.substring(from: dot) : "")
    }

    /*
     * The cleaning itself: Convert's conversion in the image's own format (`plan.format`), at its own
     * size, everything but the colour profile removed and the orientation drawn into the pixels.
     */
    static func cleaned(_ bytes: Data, format: ImageFormat, check: () throws -> Void = {}) throws -> ImageConvert.Converted {
        try ImageConvert.convert(bytes, format: format, longest: nil, strip: true, maxPixels: ImageConvert.limits.maxPixels, check: check)
    }

    /* "Maya Lee, Sam Park and anyone with a link could already have opened or kept it.", or nothing. */
    public static func alreadyOpened(_ names: [String], linked: Bool) -> String {
        let shown = names.count <= 3 ? names : Array(names.prefix(2)) + ["\(names.count - 2) others"]
        let parts = shown + (linked ? ["anyone with a link"] : [])
        guard let last = parts.last else { return "" }
        let subject = parts.count == 1 ? last : parts.dropLast().joined(separator: ", ") + " and " + last
        return "\(subject) could already have opened or kept it."
    }

    public static func staleWords(_ name: String) -> String {
        "“\(name)” changed since you opened it, so nothing was replaced or shared. Try again."
    }

    public static func purgeWords(_ name: String) -> String {
        "“\(name)” was saved without location and camera details, but its earlier versions couldn’t all be deleted, so nothing was shared. Delete them from Versions, then try again."
    }

    /* What the sheet shares now, and what becomes of it once the share or link is made, or isn't. */
    public struct Cleaned: Sendable {
        /* The new copy, or the original once replaced. */
        public let item: Opened
        let run: SaveRun?

        /* The share or link was made: the copy is kept and its run's record goes. */
        public func keep() async { if let run { _ = await TextSave.end(run) } }

        /*
         * The share or link wasn't made: the copy is deleted for good. A replaced original stays as it now
         * is (a version that landed is never rolled back, file-tools-design.md section 3).
         */
        public func drop() async { if let run { _ = await run.cancel() } }
    }

    /*
     * The vault's side: the file and its folder as listed now, the bytes cleaned, the save path, the
     * versions. A protocol so a stand-in can hold a file's versions in the tests.
     */
    protocol Drive: Sendable {
        func target(_ item: Opened) async throws -> (folder: Opened, file: Opened?)
        /* Reads `item` in a tool run and hands its bytes to `transform` (ImageClean.cleaned). */
        func clean(_ item: Opened, lease: ImagesPdf.Lease,
                   transform: @escaping @Sendable (Data, () throws -> Void) throws -> ImageConvert.Converted) async throws -> ImageConvert.Converted
        func sources(of item: Opened) async throws -> SaveSources
        func start(_ targets: [Opened], _ results: [PlannedResult]) async throws -> SaveRun
        func versions(of item: Opened) async throws -> [VersionListView]
        func discard(_ version: VersionListView, of item: Opened) async throws
    }

    /*
     * Makes the cleaned image and saves it as `mode` asks; returns what to share. Throws when
     * nothing may be shared: a cancel, a refusal (in words), a stale original, or earlier versions
     * that couldn't all be deleted. On a throw, any new file it made is gone again.
     */
    public static func make(vault: Vault, item: Opened, mode: Mode) async throws -> Cleaned {
        try await make(VaultCleanDrive(vault: vault), item: item, mode: mode)
    }

    static func make(_ drive: some Drive, item: Opened, mode: Mode) async throws -> Cleaned {
        guard let plan = plan(item), mode == .copy || plan.replaceable else { throw ImageConvertRefused(toolFailedMessage()) }
        if (item.size ?? 0) > ImageConvert.limits.maxBytes {
            throw ImageConvertRefused("“\(item.name)” is larger than 64 MB, too large to clean here.")
        }
        let (folder, listed) = try await drive.target(item)
        guard let file = listed else { throw DriveAPIError.notFound("This file isn’t in its folder any more.") }
        let startedFrom = item.node.currentVersion?.id
        let sources = try await drive.sources(of: file)
        try Task.checkCancellation()
        let run = try await drive.start([mode == .copy ? folder : file], [.fromSources(sourcesSize: file.size ?? 0, thumbnail: true)])
        let lease = ImagesPdf.Lease()
        defer { lease.release() }
        var ended = false
        do {
            let format = plan.format
            let converted = try await drive.clean(file, lease: lease) { bytes, check in try cleaned(bytes, format: format, check: check) }
            try Task.checkCancellation()
            switch mode {
            case .copy:
                let copy = try await run.file(converted.bytes, name: cleanedName(item.name, format: plan.format),
                                              mime: ImageConvert.mime(plan.format), sources: sources,
                                              thumbnail: converted.thumbnail, in: folder)
                lease.release()
                // Stopped while it uploaded: what landed goes, never handed over.
                try Task.checkCancellation()
                return Cleaned(item: copy, run: run)
            case .replace:
                let saved = try await run.version(converted.bytes, of: file, in: folder, startedFrom: startedFrom, sources: sources,
                                                  mime: ImageConvert.mime(plan.format), thumbnail: converted.thumbnail)
                lease.release()
                // The new version is kept whatever happens next: the run's record goes now.
                ended = true
                _ = await TextSave.end(run)
                switch saved {
                case .stale: throw ImageConvertRefused(staleWords(item.name))
                case .saved(let landed, let versionId):
                    return Cleaned(item: try await purgeEarlier(drive, landed, kept: versionId, name: item.name), run: nil)
                }
            }
        } catch {
            // What the run made goes (a copy); a version that landed stays, its run already ended.
            if !ended { _ = await run.cancel() }
            throw error
        }
    }

    /*
     * Deletes every version of the file but `kept` (the one the cleaning published), as Versions
     * deletes one, then reads the list again: only the cleaned version may be left.
     */
    static func purgeEarlier(_ drive: some Drive, _ landed: Opened, kept: String?, name: String) async throws -> Opened {
        let listed = try await drive.versions(of: landed)
        guard let current = listed.first(where: \.current), kept == nil || current.id == kept else {
            throw ImageConvertRefused(purgeWords(name))
        }
        for version in listed where version.id != current.id {
            try? await drive.discard(version, of: landed)
        }
        let left = try await drive.versions(of: landed)
        guard left.count == 1, left[0].id == current.id else { throw ImageConvertRefused(purgeWords(name)) }
        return landed
    }
}

/* The app's drive: the vault, Convert's own conversion, the save path. */
struct VaultCleanDrive: ImageClean.Drive {
    let vault: Vault

    func target(_ item: Opened) async throws -> (folder: Opened, file: Opened?) { try await vault.editTarget(item) }
    func clean(_ item: Opened, lease: ImagesPdf.Lease,
               transform: @escaping @Sendable (Data, () throws -> Void) throws -> ImageConvert.Converted) async throws -> ImageConvert.Converted {
        try await ImageConvert.produce(vault: vault, image: item, lease: lease, transform: transform)
    }
    func sources(of item: Opened) async throws -> SaveSources { try await vault.copySources(of: item) }
    func start(_ targets: [Opened], _ results: [PlannedResult]) async throws -> SaveRun {
        try await SaveRun.start(writer: vault, targets: targets, results: results)
    }
    func versions(of item: Opened) async throws -> [VersionListView] {
        try await vault.api.versions(of: item.id, workspaceId: item.node.workspaceId)
    }
    func discard(_ version: VersionListView, of item: Opened) async throws {
        try await vault.api.discardVersion(version.id, workspaceId: item.node.workspaceId)
    }
}

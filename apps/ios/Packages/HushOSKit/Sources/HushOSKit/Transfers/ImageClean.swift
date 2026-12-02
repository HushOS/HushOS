import Foundation
import HushOSCore
import ImageIO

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
        "image/heic": "heic", "image/heif": "heic",
    ]
    private static let byExtension: [String: String] = [
        "jpg": "jpeg", "jpeg": "jpeg", "jpe": "jpeg", "png": "png", "webp": "webp", "heic": "heic", "heif": "heic",
    ]

    /*
     * Whether Remove location and camera details is offered for `item`, and how: JPEG, PNG and WebP
     * cleaned as themselves, HEIC as JPEG. Nil for folders, everything else (GIF, APNG and HEIF
     * sequences, which move, AVIF and BMP, as on the web) and a file with no content or whose object
     * is missing. A typed kind decides; the name only without one. A file whose bytes move although
     * its type says still is refused when it is read (`cleaned`).
     */
    public static func plan(_ item: Opened) -> Plan? {
        guard !item.isFolder, let version = item.node.currentVersion, version.objectStatus != "missing",
              item.node.parentId != nil else { return nil }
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
        // All of it or nothing: a moving image (several pictures in one file) would come out as its first.
        if isAnimated(bytes) { throw ImageConvert.Refused(code: "animated") }
        // Nor a photo with a video beside it: the picture would come out, the video wouldn't.
        if isMotionPhoto(bytes) { throw ImageConvert.Refused(code: "motion") }
        return try ImageConvert.convert(bytes, format: format, longest: nil, strip: true, maxPixels: ImageConvert.limits.maxPixels, check: check)
    }

    /*
     * Whether the bytes hold more than one picture: the image editor's own check (ImageIO's frame count, a WebP's
     * animation flag or frames, a PNG's acTL; a walk past its bound answers yes), so cleaning and editing refuse alike.
     */
    static func isAnimated(_ bytes: Data) -> Bool {
        ImageEditing.isAnimated(bytes, source: CGImageSourceCreateWithData(bytes as CFData, [kCGImageSourceShouldCache: false] as CFDictionary))
    }

    /*
     * Whether a photo carries a video beside its picture: a motion photo as a Pixel or a Samsung phone writes one, a JPEG
     * with a short MP4 after it (named in its XMP, GCamera:MotionPhoto or the older MicroVideo set to 1, or marked by
     * Samsung's MotionPhoto_Data trailer), or a HEIF one with its video in a top-level mpvd box. The web's isMotionPhoto
     * (animated.ts) and Android's twin, held to the same fixtures (make_motion.py). Bounded by the bytes.
     */
    static func isMotionPhoto(_ data: Data) -> Bool {
        // Read in place: never a second copy of a photo up to 64 MB.
        data.withUnsafeBytes { raw in
            let bytes = raw.bindMemory(to: UInt8.self)
            if bytes.count >= 4, bytes[0] == 0xFF, bytes[1] == 0xD8 { return jpegMotion(bytes) }
            if bytes.count >= 12, ascii(bytes, 4, 4) == "ftyp" { return heifMotion(bytes) }
            return false
        }
    }

    private typealias Bytes = UnsafeBufferPointer<UInt8>

    private static func ascii(_ bytes: Bytes, _ at: Int, _ length: Int) -> String {
        guard at >= 0, at + length <= bytes.count else { return "" }
        return String(decoding: bytes[at ..< at + length], as: UTF8.self)
    }

    private static func u32(_ bytes: Bytes, _ at: Int) -> Int {
        guard at >= 0, at + 4 <= bytes.count else { return 0 }
        return Int(bytes[at]) << 24 | Int(bytes[at + 1]) << 16 | Int(bytes[at + 2]) << 8 | Int(bytes[at + 3])
    }

    private static let xmpSignature = Array("http://ns.adobe.com/xap/1.0/\0".utf8)
    private static let videoBrands: Set<String> = ["mp41", "mp42", "isom", "iso2", "iso4", "iso5", "iso6", "avc1", "qt  "]

    private static func jpegMotion(_ bytes: Bytes) -> Bool {
        var at = 2
        var scan = bytes.count
        while at + 4 <= bytes.count {
            guard bytes[at] == 0xFF else { break }
            let marker = bytes[at + 1]
            if marker == 0xFF { at += 1; continue }
            if marker == 0x01 || (0xD0 ... 0xD8).contains(marker) { at += 2; continue }
            if marker == 0xDA || marker == 0xD9 { scan = at; break }
            let length = Int(bytes[at + 2]) << 8 | Int(bytes[at + 3])
            let start = at + 4
            let end = min(at + 2 + length, bytes.count)
            if marker == 0xE1, end - start > xmpSignature.count, Array(bytes[start ..< start + xmpSignature.count]) == xmpSignature,
               xmpSaysMotion(String(decoding: bytes[start ..< end], as: UTF8.self)) {
                return true
            }
            if length < 2 { break }
            at += 2 + length
        }
        return find(bytes, Array("MotionPhoto_Data".utf8), from: scan) >= 0 || trailingVideo(bytes, from: scan)
    }

    private static func xmpSaysMotion(_ xmp: String) -> Bool {
        xmp.range(of: #"(?:MotionPhoto|MicroVideo)(?:="1"|>1<)"#, options: .regularExpression) != nil
    }

    private static func trailingVideo(_ bytes: Bytes, from: Int) -> Bool {
        let ftyp = Array("ftyp".utf8)
        var at = find(bytes, ftyp, from: max(from, 4))
        while at >= 0 {
            guard at + 8 <= bytes.count else { break }
            let size = u32(bytes, at - 4)
            if size >= 16, size <= 4096, videoBrands.contains(ascii(bytes, at + 4, 4)) { return true }
            at = find(bytes, ftyp, from: at + 1)
        }
        return false
    }

    private static func heifMotion(_ bytes: Bytes) -> Bool {
        var at = 0
        for _ in 0 ..< 64 {
            guard at + 8 <= bytes.count else { break }
            var size = u32(bytes, at)
            if ascii(bytes, at + 4, 4) == "mpvd" { return true }
            if size == 1 {
                guard at + 16 <= bytes.count, u32(bytes, at + 8) == 0 else { break }
                size = u32(bytes, at + 12)
            }
            if size < 8 { break }
            at += size
        }
        return false
    }

    private static func find(_ bytes: Bytes, _ needle: [UInt8], from: Int) -> Int {
        guard !needle.isEmpty, from >= 0, bytes.count >= needle.count else { return -1 }
        var at = from
        while at + needle.count <= bytes.count {
            guard let hit = bytes[at...].firstIndex(of: needle[0]) else { return -1 }
            if hit + needle.count > bytes.count { return -1 }
            if bytes[hit ..< hit + needle.count].elementsEqual(needle) { return hit }
            at = hit + 1
        }
        return -1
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

    public static func purgeUnsupportedWords(_ name: String) -> String {
        "“\(name)” was saved without location and camera details, but this server can’t yet delete its earlier versions safely, so nothing was deleted or shared. Whoever runs it needs to update HushOS."
    }

    public static func unknownVersionWords(_ name: String) -> String {
        "“\(name)” was saved without location and camera details, but HushOS couldn’t tell which version that is, so nothing was deleted or shared. Check Versions, then try again."
    }

    public static func animatedWords(_ name: String) -> String {
        "“\(name)” moves, and only its first frame would be kept, so it wasn’t cleaned or shared."
    }

    public static func motionWords(_ name: String) -> String {
        "“\(name)” is a motion photo, and its video would be lost, so it wasn’t cleaned or shared."
    }

    /* What the sheet shares now, and what becomes of it once the share or link is made, or isn't. */
    public struct Cleaned: Sendable {
        /* The new copy, or the original once replaced. */
        public let item: Opened
        /* The cleaned version as this save minted it: the share or link is held to it. */
        public let versionId: String
        let run: SaveRun?

        /* The share or link was made: the copy is kept and its run's record goes. */
        public func keep() async { if let run { _ = await TextSave.end(run) } }

        /*
         * The share or link wasn't made: the copy is deleted for good, and how that went comes back (nil with no copy),
         * so one that may still be there is said. A replaced original stays as it now is (a version that landed is
         * never rolled back, file-tools-design.md section 3).
         */
        public func drop() async -> SaveRunStopped? {
            guard let run else { return nil }
            return await run.cancel()
        }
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
        /* Deleted only while `whileCurrent` is the file's current version (409 `stale` otherwise). */
        func discard(_ version: VersionListView, of item: Opened, whileCurrent: String) async throws
    }

    /*
     * Makes the cleaned image and saves it as `mode` asks; returns what to share. `startedFrom` is
     * the version the sheet opened: what is read and what a replacement saves on top of, never one a
     * refresh brought in. Throws when nothing may be shared: a cancel, a refusal (in words), a moving
     * image, a stale original, a version that can't be told, or earlier versions that couldn't all be
     * deleted. On a throw, any new file it made is gone again.
     */
    public static func make(vault: Vault, item: Opened, mode: Mode, startedFrom: String) async throws -> Cleaned {
        try await make(VaultCleanDrive(vault: vault), item: item, mode: mode, startedFrom: startedFrom)
    }

    static func make(_ drive: some Drive, item: Opened, mode: Mode, startedFrom: String) async throws -> Cleaned {
        guard let plan = plan(item), mode == .copy || plan.replaceable else { throw ImageConvertRefused(toolFailedMessage()) }
        let (folder, listed) = try await drive.target(item)
        guard let file = listed else { throw DriveAPIError.notFound("This file isn’t in its folder any more.") }
        // What is about to be read, checked as it is listed now (never only as the sheet saw it): the version the sheet
        // opened, of a kind this cleans the same way, within the size; else nothing is read.
        guard file.node.currentVersion?.id == startedFrom else { throw ImageConvertRefused(staleWords(item.name)) }
        guard let listedPlan = Self.plan(file), listedPlan == plan else { throw ImageConvertRefused(staleWords(item.name)) }
        if (file.size ?? 0) > ImageConvert.limits.maxBytes {
            throw ImageConvertRefused("“\(item.name)” is larger than 64 MB, too large to clean here.")
        }
        let sources = try await drive.sources(of: file)
        try Task.checkCancellation()
        let run = try await drive.start([mode == .copy ? folder : file], [.fromSources(sourcesSize: file.size ?? 0, thumbnail: true)])
        // An upload that is past its last check still asks this before its completion is sent: a sheet closed meanwhile
        // sends none (a replacement never becomes current after it, a copy never lands).
        let open = StillOpen()
        run.hold { open.isOpen }
        return try await withTaskCancellationHandler {
            try await save(drive, run: run, item: item, file: file, folder: folder, plan: plan, sources: sources, mode: mode,
                           startedFrom: startedFrom)
        } onCancel: {
            open.close()
        }
    }

    private static func save(_ drive: some Drive, run: SaveRun, item: Opened, file: Opened, folder: Opened, plan: Plan,
                             sources: SaveSources, mode: Mode, startedFrom: String) async throws -> Cleaned {
        let lease = ImagesPdf.Lease()
        defer { lease.release() }
        var ended = false
        do {
            let format = plan.format
            // A moving image is refused in its own words (ImageConvert.words "animated", the same as animatedWords).
            let converted = try await drive.clean(file, lease: lease) { bytes, check in try cleaned(bytes, format: format, check: check) }
            try Task.checkCancellation()
            switch mode {
            case .copy:
                let minted = MintedVersion()
                let copy = try await run.file(converted.bytes, name: cleanedName(item.name, format: plan.format),
                                              mime: ImageConvert.mime(plan.format), sources: sources,
                                              thumbnail: converted.thumbnail, in: folder, minted: minted)
                lease.release()
                // Stopped while it uploaded: what landed goes, never handed over.
                try Task.checkCancellation()
                // Its version as minted, or the grant can't be held to it: the copy goes.
                guard let versionId = minted.id else { throw ImageConvertRefused(toolFailedMessage()) }
                return Cleaned(item: copy, versionId: versionId, run: run)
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
                    // Nothing is deleted on a guess about which version this save made.
                    guard let versionId else { throw ImageConvertRefused(unknownVersionWords(item.name)) }
                    try Task.checkCancellation()
                    return Cleaned(item: try await purgeEarlier(drive, landed, kept: versionId, name: item.name), versionId: versionId, run: nil)
                }
            }
        } catch {
            // What the run made goes (a copy); a version that landed stays, its run already ended.
            if !ended { _ = await run.cancel() }
            throw error
        }
    }

    /*
     * Deletes every version of the file but `kept` (the one this save minted) by the image editor's own purge
     * (`ImageSave.purge`): nothing unless the listing names `kept` current, and each deletion only while `kept` is still
     * current (`whileCurrent`), so a save or a restore since stops it at the server's first `stale`. A stop (the sheet
     * closed) ends it before the next deletion. The list is read again after: only `kept` may be left.
     */
    static func purgeEarlier(_ drive: some Drive, _ landed: Opened, kept: String, name: String) async throws -> Opened {
        let history = ImageSave.History(versions: { try await drive.versions(of: landed) },
                                        discard: { version, current in try await drive.discard(version, of: landed, whileCurrent: current) })
        let purged = await ImageSave.purge(keeping: kept, history: history, stillOn: { !Task.isCancelled })
        try Task.checkCancellation()
        if purged == .unsupported { throw ImageConvertRefused(purgeUnsupportedWords(name)) }
        guard purged == .deleted else { throw ImageConvertRefused(purgeWords(name)) }
        let left = try await drive.versions(of: landed)
        guard left.count == 1, left[0].id == kept, left[0].current else { throw ImageConvertRefused(purgeWords(name)) }
        return landed
    }
}

/* Whether the act that started a clean is still on: closed by its task's cancel, from any thread. */
final class StillOpen: @unchecked Sendable {
    private let lock = NSLock()
    private var open = true
    var isOpen: Bool { lock.withLock { open } }
    func close() { lock.withLock { open = false } }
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
    func discard(_ version: VersionListView, of item: Opened, whileCurrent: String) async throws {
        try await vault.discardVersion(version, of: item, whileCurrent: whileCurrent)
    }
}

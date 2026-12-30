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

    /* Remove location and camera details as it stands when Share or New link is pressed. */
    public enum Choice: Sendable, Equatable {
        case off, copy, replace
        public var mode: Mode? {
            switch self {
            case .off: nil
            case .copy: .copy
            case .replace: .replace
            }
        }
    }

    /*
     * Off only by the switch. A folder that stopped taking copies, or a file no longer known for a photo (renamed under the
     * open sheet), still asks for a cleaned one, which `ready` then refuses: the original is never what is shared instead.
     * Replacing needs the folder to allow it still (`mayReplace`).
     */
    public static func choice(_ item: Opened, on: Bool, mode: Mode, mayReplace: Bool) -> Choice {
        guard on else { return .off }
        return mode == .replace && plan(item)?.replaceable == true && mayReplace ? .replace : .copy
    }

    /* The file isn't as the sheet had it: `now` is what its folder lists, for the sheet to go on from, and why it stopped. */
    public struct Changed: WordedError {
        public let now: Opened
        public let message: String
        public var errorDescription: String? { message }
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

    public static let couldNotCheck = "HushOS couldn’t check who else could already have it."

    /* What was read, after saying it when that isn't all: an unanswered or failed lookup is never "nobody". */
    public static func whoHadIt(_ names: [String], linked: Bool, checked: Bool) -> String {
        let known = alreadyOpened(names, linked: linked)
        return checked ? known : [couldNotCheck, known].filter { !$0.isEmpty }.joined(separator: " ")
    }

    /*
     * The same of a family item: the family first, always named, then everyone outside it whoever shared it with them, on
     * the item or a folder above (FamilyWhoCanOpen.Reach); never this account's own shares alone. In My files the people
     * and links alone. A link past its end date counts: it opened this while it lasted.
     */
    public static func whoHadIt(_ reach: FamilyWhoCanOpen.Reach) -> String {
        whoHadIt([reach.everyone].compactMap { $0 } + reach.people.map(\.name), linked: reach.hadLink, checked: reach.complete)
    }

    public static let checkingWho = "Checking who could already have it."

    /* The option is on and the file can't be cleaned as it is now. */
    public static func cannotWords(_ name: String) -> String {
        "Nothing was shared: “\(name)” can’t be cleaned now. Turn the option off to share it with its details."
    }

    /* What became of a copy whose share or link wasn't made, or may have been. */
    public static func keptWords(_ copy: String) -> String { "“\(copy)” was changed or shared meanwhile, so it was kept." }
    public static func leftWords(_ copy: String) -> String { "“\(copy)” is still in the folder." }
    public static func unknownWords(_ copy: String) -> String { "“\(copy)” may have been shared, so it was kept. Check who can open it." }

    /*
     * Whether this person may replace a file and delete the original: only when every version it has, the current one
     * included, is theirs to delete. Otherwise the original would stay in the file's history after they were told it goes. Nil:
     * the server doesn't tell this account of every version, and never then.
     */
    public static func mayReplaceOriginal(_ versions: [VersionListView]?) -> Bool {
        guard let versions else { return false }
        return !versions.isEmpty && versions.allSatisfy(\.deletable)
    }

    public static func notYoursToReplaceWords(_ name: String) -> String {
        "Only a family manager can delete the original of “\(name)”. Save a new file instead."
    }

    public static func staleWords(_ name: String) -> String {
        "“\(name)” changed, so nothing was shared. Try again."
    }

    public static func purgeWords(_ name: String) -> String {
        "“\(name)” was cleaned but not shared: earlier versions are still there. Delete them in Versions, then try again."
    }

    /* The same for whoever may not delete them there either. */
    public static func purgeNotYoursWords(_ name: String) -> String {
        "“\(name)” was cleaned but not shared: earlier versions are still there."
    }

    public static func purgeUnsupportedWords(_ name: String) -> String {
        "“\(name)” was cleaned but not shared: this server can’t delete its earlier versions until it’s updated."
    }

    public static func unknownVersionWords(_ name: String) -> String {
        "“\(name)” was cleaned but not shared: HushOS couldn’t tell which version is new. Check Versions, then try again."
    }

    public static func animatedWords(_ name: String) -> String {
        "“\(name)” is animated, so it can’t be cleaned. Nothing was shared."
    }

    public static func motionWords(_ name: String) -> String {
        "“\(name)” is a motion photo, so it can’t be cleaned. Nothing was shared."
    }

    /* The copy may have been shared: kept, and said as that alone. */
    public struct MaybeShared: WordedError {
        public let message: String
        public var errorDescription: String? { message }
    }

    /* An original already replaced for a share that then waited for Review: what the next try shares, never replaced again. */
    public struct Replaced: Sendable, Equatable {
        public let item: Opened
        public let versionId: String
    }

    /* The account turned out changed on the way of a cleaned photo's share. `copy`: what to know of a copy that is still there. */
    struct AccountMoved: WordedError {
        let change: AccountChange
        let copy: String?
        let replaced: Replaced?
        var errorDescription: String? { [AccountChangedError(change: change).errorDescription, copy].compactMap { $0 }.joined(separator: " ") }
    }

    /* What a changed account stopped, for Review, whether it was met before anything was cleaned or after; nil for any other failure. */
    public static func changedAccount(_ error: any Error) -> (change: AccountChange, copy: String?, replaced: Replaced?)? {
        if let changed = error as? AccountChangedError { return (changed.change, nil, nil) }
        if let moved = error as? AccountMoved { return (moved.change, moved.copy, moved.replaced) }
        return nil
    }

    /*
     * What the sheet shares now. Its run ended as it landed, so nothing deletes a copy by its id any more (a stop, a
     * sign-out, the next launch's recovery): someone else in the folder may have saved to it or shared it since.
     */
    public struct Cleaned: Sendable {
        /* The new copy, or the original once replaced. */
        public let item: Opened
        /* The cleaned version as this save minted it: the share or link is held to it. */
        public let versionId: String
        /* Removes the copy while it is still as it was made; nil for a replaced original, which stays as it now is. */
        let remove: (@Sendable () async -> CopyRemoval)?

        /*
         * Shares or links what was cleaned (`grant`, held to its version), whose outcome decides what becomes of the copy:
         * - Made: it stays. A family folder's share that didn't reach its list is made too, and comes back to be said.
         * - Not made (refused, or stopped before it was sent): it goes, unless someone changed or shared it meanwhile; one
         *   that is still there is said.
         * - The account turned out changed: not made either, and said so that Review can go on from it (AccountMoved).
         * - No definite answer (GrantUnknown): it may have been made, so it stays, and that is said.
         * Runs where it is called from (the sheet's `grant` touches the screen).
         */
        public nonisolated(nonsending) func granting(_ grant: (Opened, String) async throws -> Void) async throws -> FamilySharesUnlisted? {
            do {
                try Task.checkCancellation()
                try await grant(item, versionId)
                return nil
            } catch let unlisted as FamilySharesUnlisted {
                return unlisted
            } catch let made as any GrantMade {
                throw made
            } catch let unknown as GrantUnknown {
                guard remove != nil else { throw unknown.reason }
                throw MaybeShared(message: ImageClean.unknownWords(item.name))
            } catch let changed as AccountChangedError {
                throw AccountMoved(change: changed.change, copy: await leftBehind(), replaced: remove == nil ? Replaced(item: item, versionId: versionId) : nil)
            } catch {
                throw await withdrawn(error)
            }
        }

        /* The copy removed while it is still as it was made, and why it wasn't shared, with what to know of one that stays. */
        func withdrawn(_ error: any Error) async -> any Error {
            guard let left = await leftBehind() else { return error }
            return ImageConvertRefused([ErrorWords.say(error), left].compactMap { $0 }.joined(separator: " "))
        }

        private func leftBehind() async -> String? {
            switch await remove?() {
            case .changed?: ImageClean.keptWords(item.name)
            case .left?: ImageClean.leftWords(item.name)
            case .gone?, nil: nil
            }
        }
    }

    /*
     * The vault's side: the file and its folder as listed now, the bytes cleaned, the save path, the
     * versions. A protocol so a stand-in can hold a file's versions in the tests.
     */
    protocol Drive: Sendable {
        func target(_ item: Opened) async throws -> (folder: Opened, file: Opened?)
        /* Thrown unless this account may share `item` as its family stands now (in My files: always). */
        func requireMayShare(_ item: Opened) async throws
        /* The same, handing back `item` as it is to be shared (Vault.openedToShareNow). */
        func openedToShare(_ item: Opened) async throws -> Opened
        /* Removes `copy` while it is still as it was saved into `folder`, `versionId` its one version, and nobody has a share or link on it. */
        func removeCopy(_ copy: Opened, whileOnly versionId: String, savedInto folder: String) async -> CopyRemoval
        /* Reads `item` in a tool run and hands its bytes to `transform` (ImageClean.cleaned). */
        func clean(_ item: Opened, lease: ImagesPdf.Lease,
                   transform: @escaping @Sendable (Data, () throws -> Void) throws -> ImageConvert.Converted) async throws -> ImageConvert.Converted
        func sources(of item: Opened) async throws -> SaveSources
        func start(_ targets: [Opened], _ results: [PlannedResult]) async throws -> SaveRun
        /* Every version the file has now; nil where the server doesn't tell of all of them. */
        func versionsNow(of item: Opened) async throws -> FileVersions?
        func history(of item: Opened) -> VersionHistory
    }

    /*
     * Before anyone is looked up and anything is made, and again once Replace and delete is confirmed: the photo as its
     * folder lists it now, still one this cleans, at the version the sheet opened, which this account may still share.
     */
    public static func ready(vault: Vault, item: Opened) async throws -> Opened { try await ready(VaultCleanDrive(vault: vault), item: item) }

    static func ready(_ drive: some Drive, item: Opened) async throws -> Opened {
        guard let now = try await drive.target(item).file else { throw DriveAPIError.notFound("This file isn’t in its folder any more.") }
        guard let plan = plan(now) else { throw Changed(now: now, message: cannotWords(now.name)) }
        guard now.node.currentVersion?.id == item.node.currentVersion?.id, plan == Self.plan(item) else { throw Changed(now: now, message: staleWords(now.name)) }
        try await drive.requireMayShare(now)
        return now
    }

    /*
     * Before "Replace and delete the original?" is asked: `ready`, every version this person's to delete, and the file's changes as
     * they are then. The answer is good for those alone (`make`). No changes without an answer, or where the server doesn't say: nothing
     * can be replaced then (`uncounted`), and asked again it is another question.
     */
    public static func asks(vault: Vault, item: Opened) async throws -> (item: Opened, changes: Int?) { try await asks(VaultCleanDrive(vault: vault), item: item) }

    static func asks(_ drive: some Drive, item: Opened) async throws -> (item: Opened, changes: Int?) {
        let now = try await ready(drive, item: item)
        let listed: FileVersions?
        do { listed = try await drive.versionsNow(of: now) } catch {
            if endsSession(error) || ErrorWords.isCancellation(error) { throw error }
            listed = nil
        }
        guard let found = listed else { return (now, nil) }
        guard mayReplaceOriginal(found.versions) else { throw ImageConvertRefused(notYoursToReplaceWords(now.name)) }
        return (now, found.changes)
    }

    public static let uncounted = "Couldn’t check its earlier versions."

    /*
     * One share or link with the option on, whole: the photo and the family checked (`ready`), who it is for (`before`),
     * the cleaned copy or replacement made, then `grant` on it. Nothing after a refusal or a stop, and never the original.
     * `replaced`: what an earlier try already replaced the original with, so nothing is cleaned or deleted again. `asked`: the
     * file's changes as `asks` gave them, for a replacement.
     */
    public static nonisolated(nonsending) func act<Checked: Sendable>(vault: Vault, item: Opened, mode: Mode, asked: Int?, replaced: Replaced? = nil, cleaning: (Bool) -> Void = { _ in },
                                                            before: () async throws -> Checked,
                                                            grant: (Checked, Opened, String) async throws -> Void) async throws
        -> (item: Opened, checked: Checked, unlisted: FamilySharesUnlisted?) {
        try await act(VaultCleanDrive(vault: vault), item: item, mode: mode, asked: asked, replaced: replaced, cleaning: cleaning, before: before, grant: grant)
    }

    static nonisolated(nonsending) func act<Checked: Sendable>(_ drive: some Drive, item: Opened, mode: Mode, asked: Int? = nil, replaced: Replaced? = nil, cleaning: (Bool) -> Void = { _ in },
                                                     before: () async throws -> Checked,
                                                     grant: (Checked, Opened, String) async throws -> Void) async throws
        -> (item: Opened, checked: Checked, unlisted: FamilySharesUnlisted?) {
        if let replaced {
            let now = try await drive.openedToShare(replaced.item)
            let checked = try await before()
            let unlisted = try await Cleaned(item: now, versionId: replaced.versionId, remove: nil).granting { try await grant(checked, $0, $1) }
            return (now, checked, unlisted)
        }
        let now = try await ready(drive, item: item)
        guard let startedFrom = now.node.currentVersion?.id else { throw ImageConvertRefused(toolFailedMessage()) }
        let checked = try await before()
        try Task.checkCancellation()
        cleaning(true)
        let cleaned: Cleaned
        do {
            cleaned = try await make(drive, item: now, mode: mode, startedFrom: startedFrom, asked: asked)
        } catch {
            cleaning(false)
            throw error
        }
        cleaning(false)
        let unlisted = try await cleaned.granting { target, version in try await grant(checked, target, version) }
        return (cleaned.item, checked, unlisted)
    }

    /*
     * Makes the cleaned image and saves it as `mode` asks; returns what to share. `startedFrom` is
     * the version the sheet opened: what is read and what a replacement saves on top of, never one a
     * refresh brought in. Throws when nothing may be shared: a cancel, a refusal (in words), a moving
     * image, a stale original, a version that can't be told, or earlier versions that couldn't all be
     * deleted. On a throw, any new file it made is gone again; a copy that landed is handed back even when
     * stopped meanwhile, for `granting` to remove.
     */
    static func make(_ drive: some Drive, item: Opened, mode: Mode, startedFrom: String, asked: Int? = nil) async throws -> Cleaned {
        guard let plan = plan(item), mode == .copy || plan.replaceable else { throw ImageConvertRefused(toolFailedMessage()) }
        let (folder, listed) = try await drive.target(item)
        guard let file = listed else { throw DriveAPIError.notFound("This file isn’t in its folder any more.") }
        // What is about to be read, checked as it is listed now (never only as the sheet saw it): the version the sheet
        // opened, of a kind this cleans the same way, within the size; else nothing is read.
        guard file.node.currentVersion?.id == startedFrom else { throw ImageConvertRefused(staleWords(item.name)) }
        guard let listedPlan = Self.plan(file) else { throw Changed(now: file, message: cannotWords(file.name)) }
        guard listedPlan == plan else { throw ImageConvertRefused(staleWords(item.name)) }
        if (file.size ?? 0) > ImageConvert.limits.maxBytes {
            throw ImageConvertRefused("“\(item.name)” is over 64 MB, too large to clean.")
        }
        // Before anything is saved: a replacement whose original can't be deleted is never made.
        if mode == .replace {
            guard let asked else { throw ImageConvertRefused(uncounted) }
            let listed = try await drive.versionsNow(of: file)
            guard mayReplaceOriginal(listed?.versions) else { throw ImageConvertRefused(notYoursToReplaceWords(item.name)) }
            // Held to the file as it was when they were asked.
            guard listed?.changes == asked else { throw ImageConvertRefused(staleWords(item.name)) }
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
                           startedFrom: startedFrom, asked: asked, open: open)
        } onCancel: {
            open.close()
        }
    }

    private static func save(_ drive: some Drive, run: SaveRun, item: Opened, file: Opened, folder: Opened, plan: Plan,
                             sources: SaveSources, mode: Mode, startedFrom: String, asked: Int?, open: StillOpen) async throws -> Cleaned {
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
                // Its version as minted, or the grant can't be held to it: the copy goes.
                guard let versionId = minted.id else { throw ImageConvertRefused(toolFailedMessage()) }
                // Landed and known: the run's record goes now, and with it every delete by the copy's id.
                ended = true
                let retired = await TextSave.end(run)
                let cleaned = Cleaned(item: copy, versionId: versionId,
                                      remove: { await drive.removeCopy(copy, whileOnly: versionId, savedInto: folder.id) })
                // Its record couldn't be let go of: never shared, or the next launch's recovery could delete what someone was given.
                guard retired else { throw await cleaned.withdrawn(ImageConvertRefused(toolFailedMessage())) }
                return cleaned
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
                    // Asked once more now the upload is done, however long it took: refused, the cleaned version stays and
                    // nothing is deleted or shared.
                    try await drive.requireMayShare(landed)
                    try Task.checkCancellation()
                    return Cleaned(item: try await purgeEarlier(drive, landed, kept: versionId, asked: asked, name: item.name, open: open), versionId: versionId, remove: nil)
                }
            }
        } catch {
            // What the run made goes (a copy); a version that landed stays, its run already ended.
            if !ended { _ = await run.cancel() }
            throw error
        }
    }

    /*
     * Deletes every version of the file but `kept` (the one this save minted), as the image editor does (`VersionHistory.purge`): all of
     * them in one request or none, and nothing once a save or a restore came since `asked`, or the sheet closed before it went. The
     * history is read again after: only `kept` may be left.
     */
    static func purgeEarlier(_ drive: some Drive, _ landed: Opened, kept: String, asked: Int?, name: String, open: StillOpen) async throws -> Opened {
        let history = drive.history(of: landed)
        let purged = await history.purge(keeping: kept, asked: asked, allowed: { open.isOpen })
        try Task.checkCancellation()
        switch purged {
        case .deleted: break
        case .unsupported: throw ImageConvertRefused(purgeUnsupportedWords(name))
        case .notYours: throw ImageConvertRefused(purgeNotYoursWords(name))
        case .changed, .left: throw ImageConvertRefused(purgeWords(name))
        }
        guard let now = try await history.now(), now.alone, now.currentVersionId == kept else { throw ImageConvertRefused(purgeWords(name)) }
        return landed
    }
}

/*
 * What became of a copy asked to be removed while still as it was made: gone (deleted, in the trash, or not there any
 * more), kept because someone changed or shared it meanwhile, or left (no permission, no answer, a server without the route).
 */
public enum CopyRemoval: Sendable, Equatable { case gone, changed, left }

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
    func requireMayShare(_ item: Opened) async throws { try await vault.requireMayShareNow(item) }
    func openedToShare(_ item: Opened) async throws -> Opened { try await vault.openedToShareNow(item) }
    func removeCopy(_ copy: Opened, whileOnly versionId: String, savedInto folder: String) async -> CopyRemoval {
        await vault.removeCopy(copy, whileOnly: versionId, savedInto: folder)
    }
    func clean(_ item: Opened, lease: ImagesPdf.Lease,
               transform: @escaping @Sendable (Data, () throws -> Void) throws -> ImageConvert.Converted) async throws -> ImageConvert.Converted {
        try await ImageConvert.produce(vault: vault, image: item, lease: lease, transform: transform)
    }
    func sources(of item: Opened) async throws -> SaveSources { try await vault.copySources(of: item) }
    func start(_ targets: [Opened], _ results: [PlannedResult]) async throws -> SaveRun {
        try await SaveRun.start(writer: vault, targets: targets, results: results)
    }
    func versionsNow(of item: Opened) async throws -> FileVersions? { try await vault.versionsNow(of: item.ref) }
    func history(of item: Opened) -> VersionHistory { .vault(vault, file: item) }
}

import Foundation
import HushOSCore
import os

/*
 * Photo details in Info (docs/editing-design.md, "As built: photo details in Info"): what a JPEG, PNG, WebP or HEIC says of
 * itself, read by the core (photo_info) by range, from the copy this phone keeps when there is one. Nothing is read before
 * the row that opens them is pressed, and nothing of it is kept: the screen holds the answer, and it goes with the screen.
 */
public enum PhotoDetails {
    public static let title = "Photo details"
    public static let none = "No photo details."
    public static let noOther = "No other photo details."
    public static let unreadPlace = "This photo may hold a location HushOS can’t read"
    public static let failed = "Photo details couldn’t be read."
    public static let openInMaps = "Open in Maps"
    public static let copyLocation = "Copy location"
    public static let copiedLocation = "Location copied"
    public static let openDestinationInMaps = "Open destination in Maps"
    public static let copyDestination = "Copy destination"
    public static let copiedDestination = "Destination copied"

    private static let types: Set<String> = ["image/jpeg", "image/png", "image/webp", "image/heic", "image/heif"]
    private static let extensions: Set<String> = ["jpg", "jpeg", "jpe", "png", "webp", "heic", "heif"]

    /* Whether Info offers them: a kind the core reads, by its type or else its name (the web's editableImage). */
    public static func offered(name: String, mime: String?) -> Bool {
        let mime = mime?.lowercased()
        if let mime, types.contains(mime) { return true }
        if let mime, mime.hasPrefix("image/"), mime != "image/jpg" { return false }
        guard let dot = name.lastIndex(of: "."), dot != name.startIndex else { return false }
        return extensions.contains(name[name.index(after: dot)...].lowercased())
    }

    public struct Row: Equatable, Identifiable, Sendable {
        public let label: String
        public let value: String
        public var id: String { label }
    }

    /* Only what the photo has, in the web's order. */
    public static func rows(_ info: PhotoInfo, locale: Locale = .current) -> [Row] {
        let size = info.width.flatMap { width in info.height.map { "\(width) × \($0)" } }
        return [("Taken", info.taken.flatMap { taken($0, offset: info.takenOffset, locale: locale) }), ("Camera", info.camera), ("Lens", info.lens),
                ("Exposure", info.exposure), ("Dimensions", size), ("Software", info.software), ("Author", info.author),
                ("Copyright", info.copyright), ("Caption", info.caption)]
            .compactMap { label, value in value.map { Row(label: label, value: $0) } }
    }

    /* What stands under the rows when the photo says nothing of itself: every image has a size. */
    public static func empty(_ info: PhotoInfo, rows: [Row]) -> String? {
        guard info.place == .none, info.destination == nil, rows.allSatisfy({ $0.label == "Dimensions" }) else { return nil }
        return rows.isEmpty ? none : noOther
    }

    /*
     * "30 Nov 2026, 16:20 (UTC+01:00)": the photo's own local time, never this phone's, with its offset when it has one. The
     * day as every date in the app, the time as the phone's own clock.
     */
    static func taken(_ written: String, offset: String?, locale: Locale) -> String? {
        let utc = TimeZone(secondsFromGMT: 0)!
        guard let at = try? Date(written, strategy: .iso8601.year().month().day().dateSeparator(.dash).dateTimeSeparator(.standard).time(includingFractionalSeconds: false)) else { return nil }
        var day = Date.FormatStyle.dateTime.day().month(.abbreviated).year().locale(Locale(identifier: "en_GB"))
        day.timeZone = utc
        var time = Date.FormatStyle(date: .omitted, time: .shortened, locale: locale)
        time.timeZone = utc
        return "\(at.formatted(day)), \(at.formatted(time))" + (offset.map { " (UTC\($0))" } ?? "")
    }

    /*
     * Apple Maps at a place, with a pin. Nil outside the earth: built from the core's checked numbers, never from text out of
     * the file. Nothing is asked of Maps before this is opened.
     */
    public static func mapsAddress(latitudeE6: Int32, longitudeE6: Int32) -> URL? {
        guard photoMapAddress(latitudeE6: latitudeE6, longitudeE6: longitudeE6) != nil else { return nil }
        let at = photoCoordinates(latitudeE6: latitudeE6, longitudeE6: longitudeE6).replacingOccurrences(of: " ", with: "")
        return URL(string: "https://maps.apple.com/?ll=\(at)&q=\(at)")
    }
}

/*
 * What one photo's details are read and shown under, taken before they are, as an open archive is held (ArchiveSessions): its
 * session, its family's folder or a share's, and, read from a copy kept as a family's, what was kept from that family. The
 * folder let go of, or proven a family's, or the copy removed, stops the read and is told through
 * `ArchiveSessions.familyClosed` by `identity`: the screen that holds this drops what it shows.
 */
public final class PhotoHold: Sendable {
    public let identity = UUID()
    let control = RunControl(watchdogMillis: toolWatchdogMillis(), clock: nil)
    private let scope: ArchiveSessions.Scope
    /* Its folder went, as `familyClosed` tells. */
    private let closed = OSAllocatedUnfairLock(initialState: false)
    /* The copy on this phone, open since this was made, for the one read: never held open past it, as its file may be deleted. */
    private let kept: OSAllocatedUnfairLock<KeptCopy?>

    public init(_ item: Opened, vault: Vault) async throws {
        let born = ArchiveSessions.generation
        let workspace = item.node.workspaceId
        let family = await vault.isFamilyWorkspace(workspace)
        let gate = vault.copyGate(familyWorkspace: family ? workspace : nil)
        let group = family ? await vault.familyGroup(of: workspace) : nil
        let copy = Offline.localCopy(of: item, family: group).flatMap { try? ArchiveSessions.keptCopy($0, family: group, workspace: workspace) }
        kept = OSAllocatedUnfairLock(initialState: copy?.0)
        scope = ArchiveSessions.Scope(gate: gate, workspace: workspace.lowercased(), node: item.id.lowercased(), family: family, kept: copy?.1)
        guard ArchiveSessions.track(archive: identity, born: born, close: { [control, closed] in
            closed.withLock { $0 = true }
            control.cancel()
        }) else { throw CancellationError() }
        if let refused = ArchiveSessions.admit(archive: identity, scope) { throw Self.said(refused) }
    }

    deinit { ArchiveSessions.untrack(archive: identity) }

    func takeCopy() -> KeptCopy? {
        kept.withLock { copy in
            defer { copy = nil }
            return copy
        }
    }

    /* Throws once what was read under it may not be shown: the family's words, or a cancel where the session ended. */
    public func stands() throws {
        if let refused = ArchiveSessions.refusal(scope) { throw Self.said(refused) }
        if closed.withLock({ $0 }) { throw FamilyFailure(message: FamilyWords.openAgain) }
    }

    private static func said(_ refused: ArchiveFailure) -> Error {
        refused == .closed ? CancellationError() : FamilyFailure(message: refused.message)
    }
}

extension Vault {
    /*
     * What `item`'s current version says of itself, read under `hold` and refused when that no longer stands, however the read
     * itself ended. The task cancelled (the screen closed, the session ended) stops the read and lets go of what it fetched.
     */
    public func photoInfo(of item: Opened, under hold: PhotoHold) async throws -> PhotoInfo {
        let read: Result<PhotoInfo, Error>
        do { read = .success(try await readPhotoInfo(of: item, under: hold)) } catch { read = .failure(error) }
        try hold.stands()
        return try read.get()
    }

    private func readPhotoInfo(of item: Opened, under hold: PhotoHold) async throws -> PhotoInfo {
        let control = hold.control
        defer { control.finish() }
        // Offline too: a family's only from what was kept as that family's, under its mark (`hold`).
        if let copy = hold.takeCopy() {
            return try await Self.reading(control) { try photoInfoLocal(source: copy, control: control) }
        }
        let refusals = SessionRefusals()
        let reader = try await toolReader(item, control: control, refusals: refusals)
        do {
            return try await Self.reading(control) { try HushOSCore.photoInfo(reader: reader) }
        } catch {
            if let refused = refusals.refused { throw refused }
            throw error
        }
    }

    /* On a thread of its own: the core's reads wait on the network or the disk, never on the cooperative pool. */
    static func reading<Read: Sendable>(_ control: RunControl, _ read: @escaping @Sendable () throws -> Read) async throws -> Read {
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (done: CheckedContinuation<Read, Error>) in
                let thread = Thread { done.resume(with: Result { try read() }) }
                thread.stackSize = 8 << 20
                thread.start()
            }
        } onCancel: {
            control.cancel()
        }
    }
}

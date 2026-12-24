import AVFoundation
import Foundation
import HushOSCore
import Photos

/*
 * A Live Photo goes up as two files of one folder, its picture and its video, which carry one number in their `photo` values
 * (docs/photos-design.md 5.2). They get one name, one answer to "already here", and go live together (`LivePhoto.mayFinish`).
 */
public struct PhotoHalf: Codable, Equatable, Sendable {
    public enum Part: String, Codable, Sendable { case picture, video }
    /* 16 random bytes as hex, the same in both halves. */
    public let pair: String
    public let part: Part

    public static func both() -> (picture: PhotoHalf, video: PhotoHalf) {
        let pair = (0 ..< 16).map { _ in String(format: "%02x", UInt8.random(in: 0 ... 255)) }.joined()
        return (PhotoHalf(pair: pair, part: .picture), PhotoHalf(pair: pair, part: .video))
    }

    var said: PhotoPair {
        switch part {
        case .picture: .liveStill(id: pair)
        case .video: .liveVideo(id: pair)
        }
    }
}

/* A queued transfer, which may be one half of a Live Photo. */
public protocol QueuedHalf {
    var id: UUID { get }
    var half: PhotoHalf? { get }
    var hasLanded: Bool { get }
}

public enum LivePhoto {
    /* The video's name beside its picture: `IMG_4021.HEIC` and `IMG_4021.mov`. */
    public static func videoName(beside picture: String) -> String {
        let name = picture as NSString
        return (name.pathExtension.isEmpty ? picture : name.deletingPathExtension) + videoEnding
    }
    static let videoEnding = ".mov"

    /*
     * Whether a half whose parts are all sent may go live. The picture goes first, once its video is ready too, and the video
     * after it: so one that can't be sent leaves the folder as it was, whatever they replace. `other`: where the other half is;
     * nil once it has landed and left the queue.
     */
    public static func mayFinish(_ part: PhotoHalf.Part, other: QueuedUpload.Stage?) -> Bool {
        switch other {
        case nil, .done: true
        case .finishing: part == .picture
        case .waiting, .sending, .failed: false
        }
    }

    /*
     * Whether `error` says that the video itself is the reason it can't come: it can't be read, or is over the server's limit.
     * No status alone says so: a 400 is as much a signature that didn't fit.
     * Then its picture goes without it. Named one by one, so that an answer nobody thought of never costs a photo its video:
     * anything else may still work out (Retry), or stops the picture as much.
     */
    public static func isLost(_ error: Error) -> Bool {
        switch error {
        case DriveAPIError.server(413, DriveAPIError.fileTooLarge): return true
        // Not for want of permission: the file is the app's own, so that only means the phone is locked.
        case let error as CocoaError: return [.fileNoSuchFile, .fileReadNoSuchFile, .fileReadCorruptFile, .fileReadUnknown].contains(error.code)
        case let error as PHPhotosError: return [.invalidResource, .missingResource, .requestNotSupportedForAsset].contains(error.code)
        default: return false
        }
    }

    /* The other half of `record`'s Live Photo among `records`, until it has landed. */
    public static func other<R: QueuedHalf>(of record: R, in records: [R]) -> R? {
        guard let half = record.half else { return nil }
        return records.first { $0.id != record.id && $0.half?.pair == half.pair && !$0.hasLanded }
    }

    /* Takes a record out of `records`, and the other half of its Live Photo with it: neither is left if the app ends right after. */
    public static func takeOut<R: QueuedHalf>(_ id: UUID, of records: inout [R]) -> [R] {
        guard let record = records.first(where: { $0.id == id }) else { return [] }
        let gone = [record] + [other(of: record, in: records)].compactMap { $0 }
        records.removeAll { record in gone.contains { $0.id == record.id } }
        return gone
    }

    /*
     * Gives up uploads already taken out of the queue. The queue is written first; again once their files are gone, if a full
     * phone refused it, or they would be back at the next start. Everything of all of them here ends before the server is told
     * of any: it may never answer, and the app may end meanwhile.
     */
    @MainActor public static func giveUp<R>(_ gone: [R], save: () -> Bool, endHere: @MainActor (R) async -> Void, tellServer: @MainActor (R) async -> Void) async {
        let saved = save()
        for record in gone { await endHere(record) }
        if !saved { _ = save() }
        for record in gone { await tellServer(record) }
    }

    /* Called by an upload once all its bytes are at the server: it lands when this returns, and is given up when it throws. */
    public typealias Ready = @Sendable () async throws -> Void

    /*
     * Both halves sent from here, not by the queue, as `mayFinish` says: the picture's bytes, then the video's, then the picture
     * lands, then the video. A video that stops before that stops the picture, unless it `isLost`. Returns what stopped the video
     * though the picture is there; nil when both are.
     */
    @MainActor public static func send(picture: (@escaping Ready) async throws -> Void, video: @escaping @MainActor (@escaping Ready) async throws -> Void) async throws -> (any Error)? {
        let (wanted, sayWanted) = AsyncStream.makeStream(of: Result<Void, any Error>.self)
        let (sent, saySent) = AsyncStream.makeStream(of: Result<Void, any Error>.self)
        let (landed, sayLanded) = AsyncStream.makeStream(of: Result<Void, any Error>.self)
        let clip = Task { () -> (any Error)? in
            do {
                try await first(of: wanted)
                try await video { saySent.yield(.success(())); try await first(of: landed) }
                return nil
            } catch {
                saySent.yield(isLost(error) ? .success(()) : .failure(error))
                return error
            }
        }
        do {
            try await picture { sayWanted.yield(.success(())); try await first(of: sent) }
        } catch {
            for say in [sayWanted, sayLanded] { say.yield(.failure(error)) }
            _ = await clip.value
            throw error
        }
        for say in [sayWanted, sayLanded] { say.yield(.success(())) }
        return await clip.value
    }

    private static func first(of answers: AsyncStream<Result<Void, any Error>>) async throws {
        for await answer in answers { return try answer.get() }
        throw CancellationError()
    }

    public static func withoutVideo(_ count: Int) -> String {
        count == 1 ? "1 Live Photo was added without its video." : "\(count) Live Photos were added without their videos."
    }

    /*
     * Whether the video may go with its picture. A picture without a place, while its video names one, is one whose place was
     * taken out on the way here: its video would put it back. A video that can't be read counts as naming one.
     */
    public static func videoMayGo(_ video: URL, with picture: URL) async -> Bool { await Self.video(video, tellsMoreThan: picture) == .no }

    enum Tells { case no, place, unread }
    static func video(_ video: URL, tellsMoreThan picture: URL) async -> Tells {
        if case .at = said(of: picture, as: "image/heic").place { return .no }
        if case .at = said(of: video, as: "video/quicktime").place { return .place }
        return await namesPlace(video)
    }

    private static func said(of file: URL, as mime: String) -> PhotoSaid {
        let control = RunControl(watchdogMillis: toolWatchdogMillis(), clock: nil)
        defer { control.finish() }
        let unread = photoUnread(name: file.lastPathComponent, mime: mime)
        guard let source = try? KeptCopy(url: file) else { return unread }
        return (try? photoRead(name: file.lastPathComponent, mime: mime, source: source, control: control)) ?? unread
    }

    /* As the system reads it: in the video itself, in one of its tracks, or in a track of its own that runs along. */
    private static func namesPlace(_ video: URL) async -> Tells {
        let asset = AVURLAsset(url: video)
        do {
            var items = try await asset.load(.metadata)
            for track in try await asset.load(.tracks) {
                items += try await track.load(.metadata)
                guard track.mediaType == .metadata else { continue }
                for format in try await track.load(.formatDescriptions) {
                    let kinds = CMMetadataFormatDescriptionGetIdentifiers(format) as? [String] ?? []
                    if kinds.contains(where: isPlace) { return .place }
                }
            }
            return items.contains { $0.commonKey == .commonKeyLocation || isPlace($0.identifier?.rawValue ?? "") } ? .place : .no
        } catch { return .unread }
    }

    private static func isPlace(_ kind: String) -> Bool {
        let kind = kind.lowercased()
        return ["location", "xyz", "loci", "gps"].contains(where: kind.contains)
    }
}

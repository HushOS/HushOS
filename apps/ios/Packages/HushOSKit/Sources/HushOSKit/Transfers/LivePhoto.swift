import AVFoundation
import Foundation
import HushOSCore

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
     * Whether `error` says that a Live Photo's video can never be sent: it can't be read, or it was refused for what it is. Then
     * its picture goes without it. Anything else may still work out (Retry), or stops the picture as much: both wait or fail together.
     */
    public static func isLost(_ error: Error) -> Bool {
        if Resumable.retryable(error) { return false }
        switch error {
        case DriveAPIError.server(let status, let said):
            let passing = [KeyChangeWait.gaveUp, KeyChangeWait.gaveUpOwn, DriveAPIError.uploadExpired, UploadSetback.unsureWords.localizedDescription]
            return (400 ..< 500).contains(status) && ![402, 413].contains(status) && !passing.contains(said)
        case let error as CocoaError: return error.isFileError && error.code != .fileWriteOutOfSpace && !(512 ..< 768).contains(error.code.rawValue)
        default: return false
        }
    }

    public static func withoutVideo(_ count: Int) -> String {
        count == 1 ? "1 Live Photo was added without its video." : "\(count) Live Photos were added without their videos."
    }

    /*
     * Whether the video may go with its picture. A picture without a place, while its video names one, is one whose place was
     * taken out on the way here: its video would put it back. A video that can't be read counts as naming one.
     */
    public static func videoMayGo(_ video: URL, with picture: URL) async -> Bool {
        if case .at = said(of: picture, as: "image/heic").place { return true }
        if case .at = said(of: video, as: "video/quicktime").place { return false }
        return await !namesPlace(video)
    }

    private static func said(of file: URL, as mime: String) -> PhotoSaid {
        let control = RunControl(watchdogMillis: toolWatchdogMillis(), clock: nil)
        defer { control.finish() }
        let unread = photoUnread(name: file.lastPathComponent, mime: mime)
        guard let source = try? KeptCopy(url: file) else { return unread }
        return (try? photoRead(name: file.lastPathComponent, mime: mime, source: source, control: control)) ?? unread
    }

    /* As the system reads it: in the video itself, in one of its tracks, or in a track of its own that runs along. */
    private static func namesPlace(_ video: URL) async -> Bool {
        let asset = AVURLAsset(url: video)
        do {
            var items = try await asset.load(.metadata)
            for track in try await asset.load(.tracks) {
                items += try await track.load(.metadata)
                guard track.mediaType == .metadata else { continue }
                for format in try await track.load(.formatDescriptions) {
                    let kinds = CMMetadataFormatDescriptionGetIdentifiers(format) as? [String] ?? []
                    if kinds.contains(where: isPlace) { return true }
                }
            }
            return items.contains { $0.commonKey == .commonKeyLocation || isPlace($0.identifier?.rawValue ?? "") }
        } catch { return true }
    }

    private static func isPlace(_ kind: String) -> Bool {
        let kind = kind.lowercased()
        return ["location", "xyz", "loci", "gps"].contains(where: kind.contains)
    }
}

import Foundation
import Photos
import UniformTypeIdentifiers

/*
 * This phone's own Photos library, for backup (docs/photos-design.md 3.4): the files behind each photo as they are, nothing
 * converted. Hidden photos, shared albums and what a computer once put there aren't listed.
 *
 * A photo is up to three to backup, each with an id of its own: as Photos shows it now, its original where it was edited, and the
 * other file of a picture taken as RAW with JPEG. The first keeps the plain id, so a photo that is edited after it was sent is the
 * same one with other bytes, and its original is found in HushOS by its fingerprint.
 */
public actor PhoneLibrary: PhotoLibrary {
    /* What HushOS may see. `some`: only what the person picks there, so nothing new is ever among them. */
    public enum Access: Sendable { case all, some, none, unasked }
    public static var access: Access { access(PHPhotoLibrary.authorizationStatus(for: .readWrite)) }
    /* The phone's own question, asked once in the app's life. */
    public static func ask() async -> Access { access(await PHPhotoLibrary.requestAuthorization(for: .readWrite)) }
    private static func access(_ status: PHAuthorizationStatus) -> Access {
        switch status {
        case .authorized: .all
        case .limited: .some
        case .notDetermined: .unasked
        default: .none
        }
    }

    public let era = "photos"
    public let source = "photos"
    /* Photos dates every change of a photo. */
    public let exact = true
    private let changes = Changes()
    /* What was read of each photo, at the mark it had: the files behind one take Photos a while to name, and there may be 50,000. */
    private var read: [String: (mark: String?, photos: [PickedPhoto])] = [:]
    private var marks: (at: Int, all: [String: String]) = (-1, [:])
    /* Those whose files Photos hadn't named yet when it was last asked for all of them. */
    private var unnamed: [String] = []

    /* Whether an original may come down from iCloud now. */
    private var may: @Sendable () -> Bool = { false }

    public init() {}

    public func loads(_ may: @escaping @Sendable () -> Bool) async { self.may = may }

    /* Photos gives an app the place, whichever photos it lets it see. */
    public func whole() async -> Bool { true }

    public func unlisted() async -> [PhotoRef] { unnamed.flatMap(Its.names) }

    public func photos() async throws -> [PickedPhoto] {
        guard [.all, .some].contains(Self.access) else { throw PhotosClosed() }
        let at = changes.count
        let options = PHFetchOptions()
        options.includeHiddenAssets = false
        // Of a burst Photos lists only the one it shows, and the others are photos too.
        options.includeAllBurstAssets = true
        options.includeAssetSourceTypes = .typeUserLibrary
        let assets = PHAsset.fetchAssets(with: options)
        var now: [String: String] = [:], next: [String: (mark: String?, photos: [PickedPhoto])] = [:], all: [PickedPhoto] = [], without: [String] = []
        for index in 0 ..< assets.count {
            if index.isMultiple(of: 500) { try Task.checkCancellation() }
            autoreleasepool {
                let asset = assets.object(at: index), id = asset.localIdentifier, mark = Self.mark(asset)
                now[id] = mark
                let its = if let mark, let before = read[id], before.mark == mark { before.photos } else { Self.picked(asset) }
                // One whose files Photos hasn't named yet is looked at again.
                if its.isEmpty { without.append(id) } else { next[id] = (mark, its) }
                all += its
            }
        }
        (read, marks, unnamed) = (next, (at, now), without)
        return all
    }

    public func mark(of photo: PhotoRef) async -> String? {
        let (id, which) = Its.of(photo.id)
        // One question for all of them, for as long as nothing in the library changed.
        let mark = if marks.at == changes.count { marks.all[id] } else { Self.asset(id).flatMap(Self.mark) }
        // The camera's own file never changes; it stands as long as the photo is there.
        return which == .now ? mark : mark.map { _ in "original" }
    }

    public func read(_ photo: PhotoRef, into take: @escaping @Sendable (Data) throws -> Void) async throws {
        let resource = try Self.resource(photo)
        let options = PHAssetResourceRequestOptions()
        let reading = Reading(take), may = may
        // One that is only in iCloud comes down for it, and only while the phone may use the network: asked again as it comes.
        options.isNetworkAccessAllowed = may()
        options.progressHandler = { _ in if !may() { reading.over(NoNetwork()) } }
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (done: CheckedContinuation<Void, any Error>) in
                reading.begin(done) {
                    PHAssetResourceManager.default().requestData(for: resource, options: options, dataReceivedHandler: reading.took) { reading.over($0) }
                }
            }
        } onCancel: { reading.over(CancellationError()) }
    }

    /* Only a video's, which may be too large to be read from its start each time. One that is only in iCloud has none. */
    public func file(of photo: PhotoRef) async throws -> PhotoFile? {
        let (id, which) = Its.of(photo.id)
        guard let asset = Self.asset(id) else { throw NoSuchPhoto() }
        guard asset.mediaType == .video, photo.role.isEmpty else { return nil }
        let options = PHVideoRequestOptions()
        options.version = which == .now ? .current : .original
        options.deliveryMode = .highQualityFormat
        options.isNetworkAccessAllowed = false
        return await withCheckedContinuation { done in
            PHImageManager.default().requestAVAsset(forVideo: asset, options: options) { video, _, _ in
                // A slow-motion video as it plays is put together from pieces: there is no file of it.
                guard let url = (video as? AVURLAsset)?.url, let file = try? FileHandle(forReadingFrom: url) else { return done.resume(returning: nil) }
                try? file.close()
                done.resume(returning: PhotoFile(url: url, keeps: video))
            }
        }
    }

    // MARK: Photos' own

    /* Only what `photos` would list: asked for by its id Photos gives one that was hidden since, too. */
    private static func asset(_ id: String) -> PHAsset? {
        let options = PHFetchOptions()
        options.includeAllBurstAssets = true
        return PHAsset.fetchAssets(withLocalIdentifiers: [id], options: options).firstObject.flatMap { $0.isHidden || !$0.sourceType.contains(.typeUserLibrary) ? nil : $0 }
    }
    /* Nil for one Photos has no date of: it is read each time. */
    private static func mark(_ asset: PHAsset) -> String? { asset.modificationDate.map { String($0.timeIntervalSinceReferenceDate.bitPattern, radix: 16) } }
    private static func resource(_ photo: PhotoRef) throws -> PHAssetResource {
        let (id, which) = Its.of(photo.id)
        guard let asset = asset(id) else { throw NoSuchPhoto() }
        let all = PHAssetResource.assetResources(for: asset)
        guard let at = Its.file(all.map(\.type), which, video: photo.role == PhotoRef.video) else { throw NoSuchPhoto() }
        return all[at]
    }
    private static func picked(_ asset: PHAsset) -> [PickedPhoto] {
        let files = PHAssetResource.assetResources(for: asset).map { one in
            let size: Int? = if #available(iOS 27, macOS 27, *) { one.dataSize } else { nil }
            return Its.File(type: one.type, name: one.originalFilename, kind: UTType(one.uniformTypeIdentifier), size: size.map(UInt64.init))
        }
        return Its.photos(asset.localIdentifier, files, live: asset.mediaSubtypes.contains(.photoLive), taken: asset.creationDate ?? asset.modificationDate)
    }

    /* Counts what changes in the library, from the first to ask on. */
    private final class Changes: NSObject, PHPhotoLibraryChangeObserver, @unchecked Sendable {
        private let lock = NSLock()
        private var its = 0
        private var hears = false
        var count: Int {
            lock.withLock {
                if !hears { PHPhotoLibrary.shared().register(self); hears = true }
                return its
            }
        }
        func photoLibraryDidChange(_ change: PHChange) { lock.withLock { its += 1 } }
    }

    private struct NoNetwork: Error {}

    /* One request, over once: by Photos, by whoever takes the bytes, or by the task that asked. */
    private final class Reading: @unchecked Sendable {
        private let lock = NSLock()
        private let take: @Sendable (Data) throws -> Void
        private var done: CheckedContinuation<Void, any Error>?
        private var request: PHAssetResourceDataRequestID?
        private var ended: (any Error)??
        init(_ take: @escaping @Sendable (Data) throws -> Void) { self.take = take }

        func begin(_ done: CheckedContinuation<Void, any Error>, _ ask: () -> PHAssetResourceDataRequestID) {
            if let ended = lock.withLock({ if self.ended == nil { self.done = done }; return self.ended }) { return done.resume(with: ended.map { .failure($0) } ?? .success(())) }
            let id = ask()
            if lock.withLock({ request = id; return ended != nil }) { PHAssetResourceManager.default().cancelDataRequest(id) }
        }
        @Sendable func took(_ data: Data) {
            if lock.withLock({ ended != nil }) { return }
            do { try take(data) } catch { over(error) }
        }
        func over(_ error: (any Error)?) {
            let (done, id): (CheckedContinuation<Void, any Error>?, PHAssetResourceDataRequestID?) = lock.withLock {
                guard ended == nil else { return (nil, nil) }
                ended = .some(error)
                defer { self.done = nil }
                return (self.done, error == nil ? nil : request)
            }
            if let id { PHAssetResourceManager.default().cancelDataRequest(id) }
            if let error { done?.resume(throwing: error) } else { done?.resume() }
        }
    }
}

/* Which files of a photo there are to back up, by what Photos says of each. Apart from the library, which no test has. */
enum Its: Equatable {
    case now, original, raw

    struct File { let type: PHAssetResourceType, name: String, kind: UTType?, size: UInt64? }

    private static let ofOriginal = " original", ofRaw = " raw"
    static func of(_ id: String) -> (String, Its) {
        if id.hasSuffix(ofOriginal) { (String(id.dropLast(ofOriginal.count)), .original) } else if id.hasSuffix(ofRaw) { (String(id.dropLast(ofRaw.count)), .raw) } else { (id, .now) }
    }

    /* Every name a photo of Photos' may be listed under. */
    static func names(of id: String) -> [PhotoRef] { ["", ofOriginal, ofRaw].map { PhotoRef(id: id + $0) } }

    /* Where that file is among them; nil for one that isn't there. */
    static func file(_ types: [PHAssetResourceType], _ which: Its, video: Bool) -> Int? {
        let wanted: [PHAssetResourceType] = switch (which, video) {
        case (.now, false): [.fullSizePhoto, .fullSizeVideo, .photo, .video]
        case (.original, false): [.photo, .video]
        // An edit of only the picture leaves the video as it was taken.
        case (.now, true): [.fullSizePairedVideo, .pairedVideo]
        case (.original, true): [.pairedVideo]
        case (.raw, _): video ? [] : [.alternatePhoto]
        }
        for one in wanted { if let at = types.firstIndex(of: one) { return at } }
        return nil
    }

    static func photos(_ id: String, _ files: [File], live: Bool, taken: Date?) -> [PickedPhoto] {
        let types = files.map(\.type)
        guard let first = file(types, .original, video: false) ?? file(types, .now, video: false) else { return [] }
        let name = files[first].name
        let edited = file(types, .now, video: false) != first || live && types.contains(.fullSizePairedVideo)
        func photo(_ which: Its) -> PickedPhoto? {
            guard let at = file(types, which, video: false) else { return nil }
            let its = files[at], video = file(types, which, video: true)
            // An edit is called FullSizeRender in Photos: it has the photo's name, with the ending of what it is.
            let ending = which == .now && at != first ? its.kind?.preferredFilenameExtension : nil
            let both = live && which != .raw ? video.flatMap { files[$0].size }.flatMap { more in its.size.map { $0 + more } } : nil
            return PickedPhoto(photo: PhotoRef(id: id + (which == .original ? ofOriginal : which == .raw ? ofRaw : "")),
                               name: which == .raw ? its.name : ending.map { "\((name as NSString).deletingPathExtension).\($0.uppercased())" } ?? name,
                               mime: its.kind?.preferredMIMEType, size: its.size, modified: taken,
                               video: !live || which == .raw ? nil : video.map { .beside(mime: files[$0].kind?.preferredMIMEType) } ?? .missing, edited: which == .now && edited,
                               whole: both, original: which == .now && !edited ? PhotoRef(id: id + ofOriginal) : nil)
        }
        return [edited && file(types, .original, video: false) != nil ? photo(.original) : nil, photo(.now), photo(.raw)].compactMap { $0 }
    }
}

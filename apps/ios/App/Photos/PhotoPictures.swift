import HushOSCore
import HushOSKit
import ImageIO
import UIKit

/*
 * The small pictures the timeline shows, decoded: about three screens of them at the most, and those on the screen alone once
 * the system asks for memory. A photo's picture is fetched once its row is open (`Vault.photo`): the index is only a copy.
 */
@MainActor
final class PhotoPictures {
    struct Key: Hashable, Sendable {
        let id: String, version: String
        init(_ photo: Photo) { (id, version) = (photo.id, photo.versionId) }
    }
    enum Held { case picture(UIImage), none }

    /* Another came, or it turned out there is none: for the page, and for the row under an open photo. */
    var came: ((Key) -> Void)?
    var cameToRow: (() -> Void)?
    /* Who asked last: the page goes off the screen only after the photo over it has asked for its own. */
    private weak var asker: AnyObject?
    weak var store: DriveStore?
    private var held: [Key: Held] = [:]
    private var stay = PhotosHeld<Key>()
    private var asks = PhotoAsks<Key>(atOnce: 32)
    /* A tile's side in pixels. */
    private var side: CGFloat = 390
    private var timer: Task<Void, Never>?
    /* Which session's pictures these are: an answer to an earlier one's counts for nothing. */
    private var life = 0

    init() {
        NotificationCenter.default.addObserver(forName: UIApplication.didReceiveMemoryWarningNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.keepOnlyShown() }
        }
    }

    subscript(_ photo: Photo) -> Held? { photo.thumbnail ? held[Key(photo)] : Held.none }

    /* What is on the screen, and what is just beside it: in place of what was asked for before. */
    func show(_ photos: [Photo], beside: [Photo], side: CGFloat? = nil, for asker: AnyObject) {
        self.asker = asker
        if let side { self.side = side }
        let (keys, near) = (photos.filter(\.thumbnail).map(Key.init), beside.filter(\.thumbnail).map(Key.init))
        stay.show(keys, beside: near)
        asks.want(keys + near)
        begin()
    }

    /* The page isn't on the screen: nothing more is fetched for it. */
    func hide(for asker: AnyObject) {
        guard self.asker === asker else { return }
        stay.hide()
        asks.want([])
        timer?.cancel()
    }

    /* The network is back. */
    func again() {
        asks.again()
        begin()
    }

    func leave() {
        life += 1
        (held, stay) = ([:], PhotosHeld())
        asks.forget()
        timer?.cancel()
    }

    private func keepOnlyShown() { for key in stay.onlyShown() { held[key] = nil } }

    private func begin() {
        guard let store, let session = store.beginSession() else { return }
        let begun = asks.begin(now: .now) { held[$0] != nil }
        if !begun.isEmpty { Task { [ids = begun.map(\.id), vault = store.vault] in await vault.wantPhotos(ids) } }
        for key in begun {
            Task { [life, side] in
                let answer = await Self.fetch(key, side: side, in: session, store)
                guard life == self.life, store.current(session) else { return }
                switch answer {
                case .came(let held): keep(key, held)
                case .notYet: asks.notYet(key, now: .now)
                case .failed: asks.failed(key, now: .now)
                }
                begin()
            }
        }
        timer?.cancel()
        guard let due = asks.due else { return }
        timer = Task {
            try? await Task.sleep(until: due)
            if !Task.isCancelled { begin() }
        }
    }

    private func keep(_ key: Key, _ picture: Held) {
        asks.came(key)
        held[key] = picture
        for gone in stay.came(key) { held[gone] = nil }
        came?(key)
        cameToRow?()
    }

    private enum Answer: Sendable { case came(Held), notYet, failed }

    private static func fetch(_ key: Key, side: CGFloat, in session: DriveStore.Session, _ store: DriveStore) async -> Answer {
        do {
            let answer: (row: Bool, data: Data?)? = try await store.inSession(session) { vault in
                guard case .there(let item) = await vault.photo(key.id, version: key.version) else { return (false, nil) }
                return (true, try await vault.thumbnail(of: item))
            }
            guard let answer else { return .failed }
            guard answer.row else { return .notYet }
            guard let data = answer.data else { return .came(.none) }
            return .came(await decoded(data, side: side).map(Held.picture) ?? .none)
        } catch {
            return .failed
        }
    }

    /* No larger than its tile, and ready to be drawn. */
    @concurrent private static func decoded(_ data: Data, side: CGFloat) async -> UIImage? {
        guard let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary),
              let of = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let width = of[kCGImagePropertyPixelWidth] as? CGFloat, let height = of[kCGImagePropertyPixelHeight] as? CGFloat, min(width, height) > 0 else { return nil }
        // The tile shows its middle, so the shorter side fills it.
        let longest = (side * max(width, height) / min(width, height)).rounded(.up)
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true, kCGImageSourceThumbnailMaxPixelSize: min(longest, max(width, height)),
        ]
        return CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary).map { UIImage(cgImage: $0) }
    }
}

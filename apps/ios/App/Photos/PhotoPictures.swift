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
    /* A tile's side in pixels when its picture was made; one much larger needs another, and shows this one until it comes. */
    private var sides: [Key: CGFloat] = [:]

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
    func show(_ photos: [Photo], beside: [Photo], side: CGFloat? = nil, fetching: Bool = true, for asker: AnyObject) {
        self.asker = asker
        // The row's stand in for the open photo until it is there: never the smallest tiles' own.
        self.side = side ?? max(self.side, 390)
        let (keys, near) = (photos.filter(\.thumbnail).map(Key.init), beside.filter(\.thumbnail).map(Key.init))
        // The row is short, and the page is looked at again after it: its own stay.
        stay.show(keys, beside: near, fewest: side == nil ? 60 : 24)
        asks.fetching = fetching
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
        (held, sides, stay) = ([:], [:], PhotosHeld())
        asks.forget()
        timer?.cancel()
    }

    private func keepOnlyShown() { drop(stay.onlyShown()) }
    private func drop(_ keys: Set<Key>) { for key in keys { (held[key], sides[key]) = (nil, nil) } }
    private func fits(_ key: Key) -> Bool {
        guard case .picture? = held[key] else { return held[key] != nil }
        return (sides[key] ?? 0) * 1.3 >= side
    }

    private func begin() {
        guard let store, let session = store.beginSession() else { return }
        let begun = asks.begin(now: .now, held: fits)
        if !begun.isEmpty { Task { [ids = begun.map(\.id), vault = store.vault] in await vault.wantPhotos(ids) } }
        for key in begun {
            Task { [life, side, here = !asks.fetching] in
                let answer = await Self.fetch(key, side: side, here: here, in: session, store)
                guard life == self.life, store.current(session) else { return }
                switch answer {
                case .came(let held): keep(key, held, side: side)
                case .away: asks.isAway(key)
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

    private func keep(_ key: Key, _ picture: Held, side: CGFloat) {
        asks.came(key)
        (held[key], sides[key]) = (picture, side)
        drop(stay.came(key))
        came?(key)
        cameToRow?()
    }

    private enum Answer: Sendable { case came(Held), away, notYet, failed }

    /* `here`: only what is kept on this phone. */
    private static func fetch(_ key: Key, side: CGFloat, here: Bool, in session: DriveStore.Session, _ store: DriveStore) async -> Answer {
        do {
            let answer: (row: Bool, data: Data?)? = try await store.inSession(session) { vault in
                guard case .there(let item) = await vault.photo(key.id, version: key.version) else { return (false, nil) }
                return (true, here ? try await vault.keptThumbnail(of: item) : try await vault.thumbnail(of: item))
            }
            guard let answer else { return .failed }
            guard answer.row else { return .notYet }
            guard let data = answer.data else { return here ? .away : .came(.none) }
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

import Foundation
import HushOSCore
import HushOSKit
import Observation

/* The photos as they are drawn: in order, as they were when it was asked for. */
struct PhotosNow: Sendable {
    /* All of the drive was looked at by then, and read. */
    let settled: Bool
    let timeline: PhotoTimeline
    let months: [PhotoMonth]
    let count: Int
}

/* The photos of one drawing by their place, a page of them at a time as they are asked for: about ten screens. */
@MainActor
final class PhotoPages {
    let now: PhotosNow
    private var pages: [Int: [Photo]] = [:]
    private static let page = 120

    init(_ now: PhotosNow) { self.now = now }

    func photo(_ at: Int) -> Photo? {
        guard at >= 0, at < now.count else { return nil }
        let (page, inPage) = at.quotientAndRemainder(dividingBy: Self.page)
        if pages[page] == nil {
            if pages.count > 8 { pages = [:] }
            pages[page] = now.timeline.photos(first: UInt32(page * Self.page), count: UInt32(Self.page))
        }
        guard let some = pages[page], inPage < some.count else { return nil }
        return some[inPage]
    }
}

/*
 * This account's photos as the app holds them: the keeper of their index while the server has Photos switched on, how far it
 * is, and what the page draws. One vault's at a time; a session's end takes them with it.
 */
@MainActor @Observable
final class PhotosStore {
    /*
     * Whether Photos has its tab. As this server said last, until it says it again: the tabs don't jump at every start. It is
     * the server's setting and nothing of the account's, so a sign-out leaves it (`remembered`: the last server that had it on).
     */
    private(set) var on: Bool
    @ObservationIgnored private var server: String
    private static var remembered: String? {
        get { UserDefaults.standard.string(forKey: "photosServer") }
        set { UserDefaults.standard.set(newValue, forKey: "photosServer") }
    }
    /* How many stand in a row, everybody's alike; it goes with the account. */
    var size = PhotoSize.kept { didSet { if size != oldValue { PhotoSize.kept = size } } }
    /* All of them stand on the screen at once, where nothing scrolls. */
    var whole = false
    private(set) var keeper: PhotoKeeper?
    private(set) var progress: PhotoProgress?
    private(set) var now: PhotosNow?
    /* The drive couldn't be read when it was last asked, so more may be missing than what waits its turn. */
    var unanswered = false
    @ObservationIgnored let pictures = PhotoPictures()
    /* The index all of the drive was once looked at for. It isn't settled while that is done again, but an empty page stays one. */
    @ObservationIgnored private weak var looked: PhotoIndex?
    @ObservationIgnored private var asking: Task<Void, Never>?
    /* The server hasn't said whether they are on, or not since this vault began. */
    @ObservationIgnored private var owed = true
    /* One drawing at a time, and the newest once more after it. */
    @ObservationIgnored private var drawings: OneAtATime!
    @ObservationIgnored private var zone = TimeZone.autoupdatingCurrent

    init(server: String) {
        (self.server, on) = (server, Self.remembered == server)
        drawings = OneAtATime { [weak self] in await self?.drawOnce() }
    }

    private func say(_ now: Bool) {
        on = now
        if now { Self.remembered = server } else if Self.remembered == server { Self.remembered = nil }
    }

    enum Shows { case photos, reading, none, failed }

    /* None, not read yet, and couldn't be read are three things: nobody is told they have no photos before all of them were looked at. */
    var shows: Shows {
        if let now, now.count > 0 { return .photos }
        if now?.settled == true { return .none }
        return unanswered ? .failed : .reading
    }

    /* Another session, of this server: nothing of the last one's photos stays. */
    func leave(for server: String) {
        (self.server, on) = (server, Self.remembered == server)
        asking?.cancel()
        let left = keeper
        (keeper, progress, now, asking, owed, unanswered) = (nil, nil, nil, nil, true, false)
        (size, whole) = (.kept, false)
        pictures.leave()
        Task { await left?.stop() }
    }

    /* Whenever the server was reached: asks it once, and again after a time it didn't answer. */
    func follow(_ vault: Vault) {
        guard owed, asking == nil else { return }
        asking = Task {
            let told: @Sendable (PhotoProgress?) -> Void = { [weak self] progress in
                Task { @MainActor in self?.heard(progress) }
            }
            // As this phone kept them, before the server is asked: that may take as long as it likes.
            if let kept = try? await vault.keptPhotos(told) {
                say(true)
                await show(kept)
            }
            var answered = false
            do {
                try await vault.keepPhotos(told)
                answered = true
            } catch {}
            await show(vault.photoKeeper)
            guard !Task.isCancelled else { return }
            if answered || keeper != nil { say(keeper != nil) }
            asking = nil
            owed = !answered
        }
    }

    private func show(_ keeper: PhotoKeeper?) async {
        guard !Task.isCancelled, keeper !== self.keeper else { return }
        self.keeper = keeper
        forget()
        // Told before it was shown here; what it says from now on comes after this.
        let progress = await keeper?.index?.progress()
        if self.keeper === keeper, self.progress == nil || keeper == nil { self.progress = progress }
    }

    /* Nil: the drive was refused, or is another one, and none of its photos is drawn any more. */
    private func heard(_ now: PhotoProgress?) {
        guard keeper != nil else { return }
        progress = now
        if now == nil { forget() }
    }

    private func forget() {
        now = nil
        pictures.leave()
    }

    /*
     * What there is now, in order, for the page while it is on the screen: again at every change. The changes of a first look
     * through a large drive come faster than a slow phone draws it, so a drawing under way is finished and shown, never begun anew.
     */
    func draw(zone: TimeZone) async {
        self.zone = zone
        await drawings.run()
    }

    private func drawOnce() async {
        guard let index = await keeper?.index else { return }
        // As it was said before the drawing: that has it all.
        let next = await Self.timeline(of: index, zone: zone, settled: looked === index || progress?.isWhole == true)
        // A session may have ended meanwhile, or the drive been refused.
        guard let keeper, await keeper.index === index, self.keeper === keeper else { return }
        now = next
        if next.settled { looked = index }
    }

    @concurrent private static func timeline(of index: PhotoIndex, zone: TimeZone, settled: Bool) async -> PhotosNow {
        let timeline = photoTimeline(spaces: [PhotoSpace(index: index, ownOnly: false)], zone: PhotoZones.of(zone))
        return PhotosNow(settled: settled, timeline: timeline, months: timeline.months(), count: Int(timeline.count()))
    }

    /* The app leaves the screen, and may be stopped there. */
    func keepNow() async { await keeper?.keepNow() }
}

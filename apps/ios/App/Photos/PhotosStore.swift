import Foundation
import HushOSCore
import HushOSKit
import Observation

/* The photos as they are drawn: in order, as they were when it was asked for. */
struct PhotosNow: Sendable {
    /* All of the drive was looked at by then. */
    let settled: Bool
    let timeline: PhotoTimeline
    let months: [PhotoMonth]
    let count: Int
}

/*
 * This account's photos as the app holds them: the keeper of their index while the server has Photos switched on, how far it
 * is, and what the page draws. One vault's at a time; a session's end takes them with it.
 */
@MainActor @Observable
final class PhotosStore {
    /*
     * Whether Photos has its tab. As this server said last, until it says it again: the tabs don't jump at every start. It is
     * the server's setting and nothing of the account's.
     */
    private(set) var on = UserDefaults.standard.bool(forKey: "photosOn") {
        didSet { if on != oldValue { UserDefaults.standard.set(on, forKey: "photosOn") } }
    }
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

    enum Shows { case photos, reading, none, failed }

    /* None, not read yet, and couldn't be read are three things: nobody is told they have no photos before all of them were looked at. */
    var shows: Shows {
        if let now, now.count > 0 { return .photos }
        if now?.settled == true { return .none }
        return unanswered ? .failed : .reading
    }

    /* Another session, or none: nothing of the last one's photos stays. */
    func leave() {
        asking?.cancel()
        let left = keeper
        (keeper, progress, now, asking, owed, unanswered) = (nil, nil, nil, nil, true, false)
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
                on = true
                await show(kept)
            }
            var answered = false
            do {
                try await vault.keepPhotos(told)
                answered = true
            } catch {}
            await show(vault.photoKeeper)
            guard !Task.isCancelled else { return }
            if answered || keeper != nil { on = keeper != nil }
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

    /* What there is now, in order, for the page while it is on the screen: again at every change, one at a time. */
    func draw(zone: TimeZone) async {
        guard let index = await keeper?.index, !Task.isCancelled else { return }
        let next = await Self.timeline(of: index, zone: zone, looked: looked === index)
        // One begun later may have come first, and a session may have ended meanwhile.
        guard !Task.isCancelled, await keeper?.index === index, !Task.isCancelled else { return }
        now = next
        if next.settled { looked = index }
    }

    @concurrent private static func timeline(of index: PhotoIndex, zone: TimeZone, looked: Bool) async -> PhotosNow {
        let settled = looked || index.progress().settled
        let timeline = photoTimeline(spaces: [PhotoSpace(index: index, ownOnly: false)], zone: PhotoZones.of(zone))
        return PhotosNow(settled: settled, timeline: timeline, months: timeline.months(), count: Int(timeline.count()))
    }

    /* The app leaves the screen, and may be stopped there. */
    func keepNow() async { await keeper?.keepNow() }
}

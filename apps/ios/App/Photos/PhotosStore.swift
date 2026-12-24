import HushOSCore
import HushOSKit
import Observation

/*
 * This account's photos as the app holds them: the keeper of their index while the server has Photos switched on, and how far
 * it is. One vault's at a time; a session's end takes them with it.
 */
@MainActor @Observable
final class PhotosStore {
    /* Nil: Photos isn't switched on here, or nothing is known of it yet. */
    private(set) var keeper: PhotoKeeper?
    private(set) var progress: PhotoProgress?
    @ObservationIgnored private var asking: Task<Void, Never>?
    /* The server hasn't said whether they are on, or not since this vault began. */
    @ObservationIgnored private var owed = true

    /* Another session, or none: nothing of the last one's photos stays. */
    func leave() {
        asking?.cancel()
        let left = keeper
        (keeper, progress, asking, owed) = (nil, nil, nil, true)
        Task { await left?.stop() }
    }

    /* Whenever the server was reached: asks it once, and again after a time it didn't answer. */
    func follow(_ vault: Vault) {
        guard owed, asking == nil else { return }
        asking = Task {
            let told: @Sendable (PhotoProgress?) -> Void = { [weak self] progress in
                Task { @MainActor in if self?.keeper != nil { self?.progress = progress } }
            }
            // As this phone kept them, before the server is asked: that may take as long as it likes.
            if let kept = try? await vault.keptPhotos(told) { await show(kept) }
            var answered = false
            do {
                try await vault.keepPhotos(told)
                answered = true
            } catch {}
            await show(vault.photoKeeper)
            guard !Task.isCancelled else { return }
            asking = nil
            owed = !answered
        }
    }

    private func show(_ keeper: PhotoKeeper?) async {
        guard !Task.isCancelled, keeper !== self.keeper else { return }
        self.keeper = keeper
        // Told before it was shown here; what it says from now on comes after this.
        let progress = await keeper?.index?.progress()
        if self.keeper === keeper, self.progress == nil || keeper == nil { self.progress = progress }
    }

    /* The app leaves the screen, and may be stopped there. */
    func keepNow() async { await keeper?.keepNow() }
}

import HushOSKit
import SwiftUI

/* Whether an update is owed (AppUpdate), for the screens to follow. */
@MainActor @Observable
final class UpdateOwed {
    static let shared = UpdateOwed()
    /* Moves whenever what is on disk may have changed; `held` is read again then. */
    private var changes = 0 { didSet { held = [:] } }
    /* As it is on disk, read once: every row on a screen may ask. */
    @ObservationIgnored private var held: [String: Bool] = [:]

    private init() {
        NotificationCenter.default.addObserver(forName: AppUpdate.changed, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.changes += 1 }
        }
    }

    func of(_ origin: String) -> Bool {
        _ = changes
        if let known = held[origin] { return known }
        let owed = AppUpdate.owed(origin)
        held[origin] = owed
        return owed
    }

    /* The app starts or comes to the front: Files or Save to HushOS may have heard it meanwhile, and the server is asked again. */
    func look(_ origin: String) async {
        changes += 1
        await AppUpdate.ask(origin)
    }
}

/*
 * The whole app while the server no longer serves this version of it: the way to the update, and to what is kept on this phone.
 * Nobody is signed out unasked, and nothing kept or waiting to upload is touched. It goes once the app is updated or the server answers.
 */
struct UpdateView: View {
    @Environment(DriveStore.self) private var store
    @Environment(AppModel.self) private var model
    @State private var signingOut = false

    private var waiting: Int { store.unsentHere + BackgroundTransfers.shared.records.count { $0.kind == .upload && $0.state != .done && $0.state != .failed } }
    private var kept: Bool {
        _ = store.offlineVersion
        return !Offline.entries().isEmpty || !Offline.keptFolders().isEmpty || !store.unopened.unnamed.isEmpty
    }

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: Alpine.Space.s3) {
                Spacer()
                Text("Update HushOS").font(Theme.Text.titleLarge).foregroundStyle(Alpine.ink).accessibilityAddTraits(.isHeader)
                Text("This version no longer works.").font(.body).foregroundStyle(Alpine.inkMuted)
                if waiting > 0 {
                    Text(waiting == 1 ? "1 upload waits for the update." : "\(waiting) uploads wait for the update.")
                        .font(.body).foregroundStyle(Alpine.inkMuted)
                }
                Spacer()
                Button { UIApplication.shared.open(AppUpdate.page) } label: { Text("Update").frame(maxWidth: .infinity) }
                    .buttonStyle(PrimaryCapsuleStyle())
                if kept { NavigationLink { OnThisPhoneView().environment(store) } label: { quiet("On this phone") }.buttonStyle(.plain) }
                Button { signingOut = true } label: { quiet("Sign out") }.buttonStyle(.plain)
            }
            .signOutQuestion($signingOut, model: model, store: store)
            .padding(.horizontal, Alpine.Space.s8).padding(.bottom, Alpine.Space.s8)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
            .background(Alpine.ground.ignoresSafeArea())
            .toolbarVisibility(.hidden, for: .navigationBar)
            .task { await store.recoverKept() }
        }
    }

    private func quiet(_ words: LocalizedStringKey) -> some View {
        Text(words).font(.body.weight(.semibold)).foregroundStyle(Alpine.primary)
            .frame(maxWidth: .infinity, minHeight: Theme.control).contentShape(Rectangle())
    }
}

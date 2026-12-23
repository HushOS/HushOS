import SwiftUI

/* In a list's place while the server refuses this account's drive (DriveStore.unloaded), as in Home's when Recent couldn't be read. */
struct UnloadedView: View {
    @Environment(DriveStore.self) private var store
    /* What Try again reads here, when it isn't only the drive's own lists (`loadAgain`). */
    var again: (() async -> Void)?
    @State private var trying = false

    init(again: (() async -> Void)? = nil) { self.again = again }

    var body: some View {
        EmptyStateView(title: "Couldn’t load your files") {
            Button("Try again") {
                trying = true
                Task {
                    if let again { await again() } else { await store.loadAgain() }
                    trying = false
                }
            }
            .buttonStyle(PrimaryCapsuleStyle())
            .disabled(trying)
        }
    }
}

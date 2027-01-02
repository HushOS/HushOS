import HushOSCore
import HushOSKit
import SwiftUI

/*
 * Photos (docs/photos-design.md 4.1): every photo and video in My files by the month it was taken in. It draws from the index this
 * phone keeps, so it is there at once and without a network; a photo opens once its own row has.
 */
struct PhotosView: View {
    @Environment(DriveStore.self) private var store
    @State private var zone = TimeZone.autoupdatingCurrent
    @State private var viewing: Opened?
    /* Where the open one stands, and in which drawing of them. */
    @State private var among: (photos: PhotoPages, at: Int)?
    /* The photo tapped last: one tapped before it opens nothing any more. */
    @State private var tapped: String?
    /* Those this page is opening, and which file each is once that is read: each once, however often it is tapped. */
    @State private var opening: [String: NodeRef?] = [:]
    @State private var showingPhotos = false
    @State private var showingImporter = false

    private var photos: PhotosStore { store.photos }
    private var shows: PhotosStore.Shows { photos.shows }

    private struct Due: Equatable { let keeper: ObjectIdentifier?, revision: UInt64?, whole: Bool?, zone: String }
    private var due: Due { Due(keeper: photos.keeper.map(ObjectIdentifier.init), revision: photos.progress?.revision, whole: photos.progress?.isWhole, zone: zone.identifier) }

    var body: some View {
        NavigationStack {
            page
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(Alpine.ground)
                .screenChrome(title: "Photos", root: true) { if shows == .photos { add; sizes } }
                .uploadFlow(into: store.rootId, fromPhotos: true, importer: $showingImporter, photos: $showingPhotos)
                .fileViewer($viewing, of: among?.photos, at: among?.at ?? 0, store: store)
        }
        // While the page is on the screen it follows the index, one drawing at a time.
        .task(id: due) { await photos.draw(zone: zone) }
        .onChange(of: store.offline) { _, offline in if !offline { photos.pictures.again() } }
        .onReceive(NotificationCenter.default.publisher(for: .NSSystemTimeZoneDidChange)) { _ in zone = .current }
        .onReceive(NotificationCenter.default.publisher(for: .NSSystemClockDidChange)) { _ in zone = .current }
    }

    @ViewBuilder private var page: some View {
        switch shows {
        case .photos:
            if let now = photos.now {
                PhotoGrid(now: now, pictures: photos.pictures, size: Binding { photos.size } set: { photos.size = $0 }, covered: viewing != nil, onOpen: open, onWhole: { photos.whole = $0 }) {
                    if store.offline { OfflineCapsule().padding(.horizontal, Alpine.Space.s4).padding(.vertical, Alpine.Space.s2) }
                }
                .ignoresSafeArea()
                .onAppear { photos.pictures.store = store }
            }
        case .reading: Squares()
        case .none:
            words("No photos yet") {
                Button { showingPhotos = true } label: { Label("Upload photos", systemImage: "photo.badge.plus").frame(maxWidth: .infinity) }
                    .buttonStyle(PrimaryCapsuleStyle()).frame(maxWidth: 280).disabled(store.rootId == nil)
            }
        case .failed:
            words("Photos couldn’t be loaded") {
                Button("Try again") { Task { photos.unanswered = false; await store.sync() } }.buttonStyle(SecondaryCapsuleStyle())
            }
        }
    }

    private func words(_ title: String, @ViewBuilder action: @escaping () -> some View) -> some View {
        ScrollView {
            VStack(spacing: Alpine.Space.s4) {
                if store.offline { OfflineCapsule() }
                EmptyStateView(title: title, actions: action).padding(.top, Alpine.Space.s8)
            }
            .padding(.horizontal, Alpine.Space.s4)
        }
    }

    private var sizes: some View {
        Menu {
            Button { photos.size.larger.map { photos.size = $0 } } label: { Label("Larger photos", systemImage: "plus.magnifyingglass") }.disabled(photos.size.larger == nil)
            Button { photos.size.smaller.map { photos.size = $0 } } label: { Label("Smaller photos", systemImage: "minus.magnifyingglass") }.disabled(photos.size.smaller == nil)
        } label: { HeaderIcon(symbol: "ellipsis") }
            .accessibilityLabel("More")
    }

    private var add: some View {
        Button { showingPhotos = true } label: { HeaderIcon(symbol: "plus") }
            .accessibilityLabel("Upload photos").disabled(store.rootId == nil)
    }

    /* Opened as the tree has it now, never on the index's word. */
    private func open(_ at: Int, _ now: PhotosNow) {
        guard viewing == nil, let photo = now.timeline.photos(first: UInt32(at), count: 1).first else { return }
        tapped = photo.id
        // Tapped again while it comes: its answer is the last one's again.
        if let coming = opening[photo.id] {
            if let coming { store.tapped.again(coming) }
            return
        }
        opening.updateValue(nil, forKey: photo.id)
        Task {
            defer { opening.removeValue(forKey: photo.id) }
            guard let session = store.beginSession(),
                  let row = try? await store.inSession(session, { await $0.photo(photo.id, version: photo.versionId) }) else { return }
            switch row {
            case .there(var item):
                opening[photo.id] = item.ref
                // Another page fetches it, or keeps it on this phone: it opens once it is here, as it stands by then.
                while store.opening[item.ref] != nil {
                    try? await Task.sleep(for: .milliseconds(100))
                    guard tapped == photo.id, store.current(session) else { return }
                    if store.opening[item.ref] != nil { continue }
                    guard case .there(let now)? = try? await store.inSession(session, { await $0.photo(photo.id, version: nil) }) else { return }
                    item = now
                }
                guard tapped == photo.id, store.current(session) else { return }
                // An older copy opened offline is shown the newest here, long after this ended.
                await Opener.open(item, store: store, wanted: { tapped == photo.id && viewing == nil }) { shown in
                    among = (PhotoPages(now), at)
                    viewing = shown
                }?.value
            // The index hears of it in a moment: it leaves the page, or has its new picture there.
            case .gone: break
            case .unread: store.notify("Couldn’t open this. Try again.")
            }
        }
    }
}

/* Where photos will be, while nothing is known yet. */
private struct Squares: View {
    var body: some View {
        GeometryReader { room in
            let columns = max(3, Int(((room.size.width + 2) / 130).rounded()))
            LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 2), count: columns), spacing: 2) {
                ForEach(0 ..< columns * 8, id: \.self) { _ in Alpine.rule.aspectRatio(1, contentMode: .fill) }
            }
            .padding(.top, Alpine.Space.s12)
        }
        .clipped()
        .accessibilityElement()
        .accessibilityLabel("Loading photos")
    }
}

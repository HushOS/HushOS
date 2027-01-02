import HushOSKit
import QuickLook
import SwiftUI

/*
 * Opening a file (DESIGN.md): images, videos, PDFs, Markdown, text and tables are drawn by the app, and
 * Apple's QuickLook, which previews more kinds than we could, shows the rest, with HushOS around
 * it. The header has Done, the name, Edit where it applies, Share and More (the same item menu as a
 * long-press); the foot says who can open it, with Send a copy. Swipe across, or tap the left or right edge (not over a zip or a table), for the previous or next file. An earlier version
 * opens in the same viewer with a banner saying which it is, and Restore.
 */
struct FileViewer: View {
    @Environment(DriveStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let items: [Opened]
    /* Of `items`, the pictures and videos: the row has no other files. */
    private let beside: [Int]
    var version: VersionListView? = nil
    /* The versions on screen it is one of, as they are now. */
    var versions = VersionsOnScreen()
    var versionNote: String? = nil
    var onRestore: (() -> Void)? = nil
    /* The earlier version is asked for, and may be read under other keys than the list it came from had: that list as it is then. */
    var onAsked: DriveStore.VersionsAsked? = nil
    @State private var current: Opened
    /* Who can open a family item, as Info loads it (nil until loaded, and for anything else). */
    @State private var familyWho: FamilyWhoCanOpen.Answer?
    @State private var familyTries = 0
    @State private var url: URL?
    /* The copies of what was shown, by their files: they stay for the way back, and go as the viewer closes. */
    @State private var copies: [URL: CopyUse] = [:]
    /* The copy whose picture is on screen (drawnHere's key): until then what stood in for it stays. */
    @State private var pictured: String?
    /* The copy drawn as a table (drawnHere's key). */
    @State private var gridOf: String?
    @State private var failed = false
    /* Why, in words: the server's own reason when it answered. */
    @State private var failure = ""
    /* It failed as nobody answered, and this phone has an older copy of it; and that copy was asked for. */
    @State private var olderHere = false
    @State private var askingOlder: Task<Void, Never>?
    @State private var attempt = 0
    /* The player of the video that came down (VideoPlayer.swift), and where on the window a picture has its place. */
    @State private var video: VideoPlaying?
    @State private var videoHere = VideoHere()
    @State private var between = CGRect.zero
    @State private var action: NodeAction?
    /* The text editor over the file on screen (TextEditorScreen). */
    @State private var editing: Opened?
    /* The file on screen (id and version) that the app's own image or PDF view couldn't read: QuickLook shows it instead. */
    @State private var unreadable: String?
    /* Which file and version `url` is the copy of, and whether the app draws it (ViewerDrawing), set with `url`. */
    @State private var fetched: (key: String, kind: ViewerDrawing.Kind?)?
    /* How far the content follows a finger swiping across it (SwipeAcross), or comes in from after a swipe. */
    @State private var dragX: CGFloat = 0
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    /* The image editor over the file on screen (ImageEditorScreen). */
    @State private var imageEditing: Opened?
    /* The file on screen (id and version) whose bytes are an image the editor takes (ImageEditing.kind): offered Edit. */
    @State private var readAsImage: String?
    /* Read, and neither. */
    @State private var notText: String?
    @State private var notImage: String?
    /* Unsaved changes to its picture are on this phone: Edit gives them back whatever the file holds by now. */
    @State private var pictureKept: (key: String, kept: Bool)?
    /* Edit was tapped on this file while that was still being looked up: the editor opens once it is known. */
    @State private var editAsked: String?
    /* Moved on when something asks the viewer to go (a link): the editor asks about its changes, then closes. */
    @State private var leaveAsked = 0
    /* The file on screen (id and version) read as text although its name says nothing: offered Edit too. */
    @State private var readAsText: String?
    /* The file on screen, once a loaded listing of its folder showed it: only then can that listing say it's gone. */
    @State private var seenListed: NodeRef?
    /* The share that held each file here when one last did, and whether a copy was kept. Only that share's end ends the file. */
    @State private var seenShared: [NodeRef: NodeRef] = [:]
    /* Those a share still holds, by the shares as listed at `seen`. */
    @State private var sharedNow: (seen: Int, files: Set<NodeRef>)?
    @State private var shareEnded = false
    @State private var openedAt = ContinuousClock.now
    @State private var left = false
    /*
     * The Photos page's, from its place among all of them: they are gone through by position, and only the one looked at is
     * opened. Else nil, and it is `items` that is gone through.
     */
    @State private var timeline: PhotoPages?
    @State private var stands: Int
    /* The one on screen while it isn't `current`: slid past in the row, or its row still being opened. Only its small picture shows. */
    @State private var passing: Int?
    /* What the one of the timeline that is slid past is called, once its row was read. */
    @State private var passingName: String?
    @State private var smalls = SmallPictures()
    /* A picture came: the row and the page look again. */
    @State private var came = 0
    /* The first file is there; the row comes after it. */
    @State private var begun = false
    @State private var zoomed = false
    @State private var width: CGFloat = 1
    @Environment(\.verticalSizeClass) private var heightClass

    init(items: [Opened], start: Opened, version: VersionListView? = nil, versions: VersionsOnScreen = VersionsOnScreen(), versionNote: String? = nil, onRestore: (() -> Void)? = nil, onAsked: DriveStore.VersionsAsked? = nil, timeline: PhotoPages? = nil, at: Int = 0) {
        let all = items.isEmpty ? [start] : items
        self.items = all
        beside = timeline == nil && version == nil ? all.indices.filter { [.image, .video].contains(ItemKind.of(all[$0])) } : []
        self.version = version
        self.versions = versions
        self.versionNote = versionNote
        self.onAsked = onAsked
        self.onRestore = onRestore
        _current = State(initialValue: start)
        _timeline = State(initialValue: timeline)
        _stands = State(initialValue: at)
    }

    private var index: Int { passing ?? (timeline == nil ? current.page(in: items) ?? 0 : stands) }
    private var count: Int { timeline?.now.count ?? items.count }

    /* A zip's current version opens as its list (ArchiveScreen); an earlier version still comes down to QuickLook. */
    private var isArchive: Bool { version == nil && ArchiveEntries.handles(name: current.name, mime: current.metadata.mime) }
    /* What is on screen takes taps up to the page's sides. */
    private var toEdges: Bool { isArchive || (gridOf != nil && gridOf == drawnHere?.key) }

    var body: some View {
        NavigationStack {
            page
                .navigationBarTitleDisplayMode(.inline)
                .toolbar { toolbar }
                .toolbarVisibility(barsShown ? .automatic : .hidden, for: .navigationBar, .bottomBar)
                .persistentSystemOverlays(barsShown ? .automatic : .hidden)
        }
        // A mark's check started in the viewer is the viewer's to show (the mark leaves once the writer is added).
        .contactHost(.viewer, store: store)
    }

    /* The system's bars: Done, the name, Edit, Share and More above; who can open it and Send a copy below. */
    @ToolbarContentBuilder private var toolbar: some ToolbarContent {
        ToolbarItem(placement: .cancellationAction) {
            Button {
                // An editor work left without its screen (DriveStore.editorWork) goes with the viewer.
                store.editorWork.release(key: current.ref)?.box.forget()
                store.imageWork.release(key: current.ref)?.box.forget()
                dismiss()
            } label: { HeaderWord(text: "Done") }
        }
        ToolbarItem(placement: .principal) { title }
        if version == nil {
            ToolbarItemGroup(placement: .topBarTrailing) {
                // Text and code, for whoever may change the file: an owner, an editor of the share, a
                // family folder this phone may write. Never an earlier version.
                // Sliding along the row, or for the moment a photo's row takes, the buttons stay as they are and do nothing.
                if editable || imageEditable {
                    Button(action: edit) { HeaderIcon(symbol: "pencil") }
                        .accessibilityLabel(EditorWords.edit)
                }
                if store.capabilities(of: current).share {
                    Button { if passing == nil { action = .share(current) } } label: { HeaderIcon(symbol: "person.badge.plus") }
                        .accessibilityLabel("Share")
                }
                Menu { if passing == nil { NodeMenu(item: current, action: $action).menuItems() } } label: { HeaderIcon(symbol: "ellipsis") }
                    .accessibilityLabel("More")
            }
            ToolbarItem(placement: .bottomBar) {
                HStack(spacing: Alpine.Space.s2) {
                    Group {
                        if let granter = received?.share.granter {
                            SharerLine(item: current, name: granter.name.isEmpty ? granter.email : granter.name, id: granter.id).foregroundStyle(Alpine.inkMuted)
                        } else {
                            access.lineLimit(1)
                        }
                    }
                    .font(Theme.Text.footnote)
                    .task(id: "who-\(current.pageKey)-\(familyTries)-\(store.sessionKey.hashValue)") { familyWho = nil; familyWho = await store.familyWhoCanOpen(current) }
                    if familyWho == .incomplete { Button("Try again") { familyTries += 1 }.font(Theme.Text.footnote).foregroundStyle(Alpine.primary) }
                    Spacer(minLength: 0)
                }
                .opacity(passing == nil ? 1 : 0).accessibilityHidden(passing != nil)
                .padding(.horizontal, Alpine.Space.s2)
            }
            // A zip's list and a table run to the edges, so the side strips are off over them: the previous and next file are
            // here instead, or paging onto a zip would leave no way on but Done.
            if toEdges, passing == nil, count > 1 {
                ToolbarItem(placement: .bottomBar) {
                    Button { step(-1) } label: { HeaderIcon(symbol: "chevron.left") }
                        .accessibilityLabel("Previous file")
                }
                ToolbarItem(placement: .bottomBar) {
                    Button { step(1) } label: { HeaderIcon(symbol: "chevron.right") }
                        .accessibilityLabel("Next file")
                }
            }
            ToolbarItem(placement: .bottomBar) {
                Button { if passing == nil { action = .sendCopy(current) } } label: { HeaderIcon(symbol: "square.and.arrow.up") }
                    .accessibilityLabel("Send a copy")
            }
        }
    }

    private var page: some View {
        VStack(spacing: 0) {
            // Nothing of the file that is open is said of one slid past; what it says keeps its height, or the picture would jump.
            FileVerdict(item: current, version: version, versions: versions, namedBelow: received?.share.granter.id)
                .opacity(passing == nil ? 1 : 0).accessibilityHidden(passing != nil)
                .modifier(WithVideo(shown: barsShown, tapped: { playing?.change { $0.tapped() } }))
            ZStack {
                ZStack {
                    content
                    if waiting { standIn.allowsHitTesting(false) }
                }
                // The swipe moves the page and fades nothing in it: a picture ready while it moved cross-faded with its
                // thumbnail, both half gone over the ground, and the page turned pale. Grouped, or what is in it would
                // take the move itself, without its animation, and jump.
                .transaction(value: dragX) { $0.animation = nil }
                .geometryGroup()
                .offset(x: dragX)
                // Not over an archive's list or a table: rows and cells run to the edges, and a tap there must open them.
                if version == nil, count > 1, passing != nil || !toEdges { edges }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .onGeometryChange(for: CGFloat.self, of: \.size.width) { width = max(1, $0) }
            // Not while a video plays alone on the screen: it comes back to where it stood.
            .onGeometryChange(for: CGRect.self, of: { $0.frame(in: .global) }) { if barsShown { between = $0 } }
            // Beside a few words too.
            .contentShape(Rectangle())
            // A swipe across goes to the previous or next file, as the strips do (ViewerSwipe: a quarter of the width or a flick).
            .gesture(SwipeAcross(rule: swipeRule))
            VStack(spacing: 0) {
                if let playing, playing.length > 0 { VideoBar(video: playing) } else if hasBar { Color.clear.frame(height: VideoBar.height) }
                previews
                if version != nil { versionFoot }
            }
            .modifier(WithVideo(shown: barsShown, tapped: { playing?.change { $0.tapped() } }))
        }
        .background {
            if let playing {
                VideoPicture(video: playing, standing: between, zoomed: { zoomed = $0 }) { if let key = drawnHere?.key, pictured != key { pictured = key } }
                    .offset(x: dragX).ignoresSafeArea()
            }
        }
        // Under the keyboard too: an archive's password field shrinks the page while the keyboard is up, and as it goes
        // the space it leaves showed the cover's own white until the page grew back (the band under the password card).
        .background(Alpine.ground.ignoresSafeArea())
        .nodeActionSheets(action: $action, store: store, beside: false)
        .fullScreenCover(item: $editing) { file in
            TextEditorScreen(item: file, leaveAsked: leaveAsked, onStay: { store.dropRoute() }, onSaved: { landed in
                // Saved over the file on screen: the viewer shows that version, read again.
                guard landed.id == current.id, landed.ref == current.ref else { return }
                current = landed
                attempt += 1
            }).environment(store)
        }
        // The image editor over the file on screen (an image of at most 64 MB this person may change, its current version).
        .fullScreenCover(item: $imageEditing) { file in
            ImageEditorScreen(item: file, leaveAsked: leaveAsked, onStay: { store.dropRoute() }, onSaved: { landed in
                guard landed.id == current.id, landed.ref == current.ref else { return }
                current = landed
                attempt += 1
            }).environment(store)
        }
        // Somewhere else was asked for (a link, a notification, Info's Folder row): get out of its way.
        .onChange(of: store.route) { _, link in
            if link != nil, editing == nil, imageEditing == nil { dismiss() }
        }
        // While the editor is open a link is held at the store (DriveStore.route) and the editor asked first (with
        // changes, Discard or Keep editing); the viewer goes once it has closed, the link released then.
        .onChange(of: store.editorLeaveAsked) { _, _ in
            if editing != nil || imageEditing != nil { leaveAsked += 1 }
        }
        // Keyed on the session's vault too: a new session (the same account signed in again from Files) cancels a copy
        // under way, and the copy starts again under the new one rather than waiting on a cancelled one.
        .task(id: "\(current.pageKey)-\(attempt)-\(ObjectIdentifier(store.vault).hashValue)") {
            // What is drawn next is as large as it is, whatever this one was zoomed to.
            (url, pictured, zoomed) = (nil, nil, false)
            if isArchive { return }
            // Paged past before it came down: the next page's task is the one that counts. A newer version the vault learned
            // comes down instead, and the viewer shows that row.
            do {
                let use = try await store.fetch(current, version: version, renewed: onAsked, adopted: { current = $0 }), copy = use.file
                // Closed, or paged past, as it came: it goes with this.
                try Task.checkCancellation()
                copies.updateValue(use, forKey: copy)?.letGo()
                // What the app draws itself, decided before the copy is shown: an animated image stays with QuickLook.
                var kind = ViewerDrawing.kind(name: current.name, mime: current.metadata.mime)
                if kind == .image, await Task.detached(operation: { ViewerDrawing.animated(at: copy) }).value { kind = nil }
                try Task.checkCancellation()
                (fetched, url) = ((sniffKey(current), kind), copy)
            } catch {
                guard let words = ErrorWords.say(error, otherwise: "Try again.") else { return }
                (failure, failed) = (words, true)
                olderHere = version == nil && Offline.olderCopy(of: current, family: store.keptID(current).groupId, after: error) != nil
                // Shown before it came down, for a picture kept here (`Opener.open`): that its share ended is found out now. What is unsaved stays.
                if version == nil { _ = await store.endedWithShare(current, after: error) }
            }
            // A file of no kind it knows whose bytes read as text (an extensionless README): offered Edit, as the web's
            // viewer does after its sniff. The editor reads and checks it again for itself.
            if let url, version == nil, !TextEditing.opens(current), ItemKind.of(current) == nil, (current.size ?? 0) <= TextEditing.limit {
                let key = sniffKey(current)
                // Read no further than the editor would take, whatever size the row says (or doesn't).
                let text = await Task.detached { TextEditing.readsAsText(fileAt: url) }.value
                if sniffKey(current) == key { if text { readAsText = key } else { notText = key } }
            }
            // An image the editor takes, by its bytes (not its name): offered Edit. The editor reads and checks it again.
            if let url, version == nil, !TextEditing.opens(current), (current.size ?? 0) <= ImageEditing.maxBytes {
                let key = sniffKey(current)
                let kind = await Task.detached { ImageEditing.kind(fileAt: url) }.value
                if sniffKey(current) == key { if kind != nil { readAsImage = key } else { notImage = key } }
            }
        }
        // A family's file that failed while its family wasn't open yet (a new session's vault, before the family is checked
        // again): asked again once the family has been shown anew. The fetch lists the file's folder itself when the vault
        // doesn't hold its row (Vault.holdForCopy), so the retry doesn't wait on the screens' listings.
        .onChange(of: familyShown) { _, _ in
            if failed { again() }
        }
        .onChange(of: listedHere, initial: true) { _, id in
            if let id { seenListed = id }
        }
        // Moved or deleted elsewhere: an editor with the person's text stays over it (Save as a copy keeps it).
        .onChange(of: movedAway) { _, gone in
            if gone, editing == nil, imageEditing == nil { dismiss() }
        }
        .onChange(of: received == nil ? nil : current.ref, initial: true) { _, shared in store.sharedOnScreen = shared }
        .onAppear {
            store.viewerOpen = true
            // What the tap fetched is this viewer's from here on.
            if let fetched = store.tapped.take(current.ref) { copies.updateValue(fetched, forKey: fetched.file)?.letGo() }
            // Back though it seemed closed, its copies went: fetched again.
            if left { (left, attempt) = (false, attempt + 1) }
            // Covered by a whole screen and back: its player ended with onDisappear.
            showVideo(videoPage)
            if timeline != nil { store.photos.pictures.cameToRow = { came += 1 } }
        }
        .onChange(of: current.pageKey) { leaveOlder() }
        .onDisappear {
            leaveOlder()
            // Closed. An editor over it, or an earlier version opened from its sheets, covers it and gives it back.
            if editing == nil, imageEditing == nil, action == nil {
                for copy in copies.values { copy.letGo() }
                (copies, left) = ([:], true)
                // Nor what came down of one that failed here.
                TemporaryCopies.brokeOff(nil)
            }
            (store.sharedOnScreen, store.viewerOpen) = (nil, false)
            showVideo(.init(copy: url, video: false, shown: false))
            if timeline != nil {
                store.photos.pictures.cameToRow = nil
                store.photos.pictures.hide(for: smalls)
            }
        }
        // Left, slid past or let go of: its sound ends with it. One this iPhone can't play says so.
        .onChange(of: videoPage) { _, page in showVideo(page) }
        .onChange(of: playing?.failed) { _, failed in if failed == true, let key = drawnHere?.key { unreadable = key } }
        // Drawn, not only fetched: the row's pictures never come before it.
        .onChange(of: passing == nil && !waiting && (url != nil || failed || isArchive), initial: true) { _, there in if there { begun = true } }
        .onChange(of: store.photos.now.map { ObjectIdentifier($0.timeline) }, initial: true) { _, _ in follow(store.photos.now) }
        .task(id: passing) { await readName() }
        .onChange(of: passing == nil && dragX == 0) { _, still in if still { follow(store.photos.now) } }
        // Its share ended: the person's text in an open editor stays, as when the file was moved. Looked at again when something
        // kept left this phone, which may be how that is known.
        .task(id: "shared-\(current.pageKey)-\(store.mountsSeen)-\(store.offlineVersion)") {
            await lookWhetherShared()
        }
        // A family's end takes everything with it, an open editor and its text included, whatever moved before. Not an editor that
        // went on to a copy in the person's own files, or of a family that only can't be checked: it stays over this viewer, which
        // goes when it closes.
        .onChange(of: familyGone) { _, gone in
            guard gone, !editorStays else { return }
            editing = nil
            imageEditing = nil
            dismiss()
        }
        // Presented again after an unfold or a resize tore the screens down (DriveStore.editorWork): the editor that was
        // open over this file comes back with its text, cursor and scroll.
        .onAppear {
            if !presentHeldEditor(), !presentHeldImageEditor() { resumeEditor() }
        }
        .onChange(of: editable || imageEditable) { resumeEditor() }
        .task(id: "\(sniffKey(current))-\(imageEditing == nil)") {
            let (key, file, vault) = (sniffKey(current), current, store.vault)
            pictureKept = nil
            if editAsked != key { editAsked = nil }
            let kept = await DraftLane.read { await vault.holdsPicture(of: file) }
            guard sniffKey(current) == key else { return }
            pictureKept = (key, kept)
            if editAsked == key, editable || imageEditable { edit() }
        }
        // Or its file can't be changed any more, which only the shares' list or the family's check says.
        .onChange(of: returning) { resumeEditor() }
        // What the editor held goes on when its own screen has gone (TextEditorScreen's onDisappear), never when
        // this viewer is covered by it: a link released then reaches .onChange(of: store.route) above.
        .onChange(of: editing == nil) { _, closed in
            if closed, removed || store.route != nil { dismiss() }
        }
        .onChange(of: imageEditing == nil) { _, closed in
            if closed, removed || store.route != nil { dismiss() }
        }
    }

    /* Its copy is still coming down, or its picture isn't drawn yet. */
    private var waiting: Bool {
        if passing != nil || isArchive || (failed && url == nil) { return false }
        guard let url else { return true }
        return !asDocument(url) && drawnHere.map { [.image, .video].contains($0.kind) && pictured != $0.key } ?? false
    }

    /* The video on screen, once its copy is there. */
    private var playing: VideoPlaying? {
        guard passing == nil, let video, !video.stopped, video.url == url, drawnHere?.kind == .video else { return nil }
        return video
    }

    /* The header, the row and the foot, which go while a video plays (VideoControls). */
    private var barsShown: Bool { playing?.controls.shown ?? true }

    /* A video's controls have their place before it is there, or its picture would move as they come. */
    private var hasBar: Bool {
        if let passing { return small(passing).video }
        return ItemKind.of(current) == .video && !failed && unreadable != sniffKey(current)
    }

    private var videoPage: VideoHere.Page { .init(copy: url, video: drawnHere?.kind == .video, shown: passing == nil) }

    private func showVideo(_ page: VideoHere.Page) {
        let next = videoHere.next(page, at: video?.at ?? 0)
        guard next != .stays else { return }
        video?.stop()
        zoomed = false
        guard case .comes(let copy, let at) = next else { return }
        let made = VideoPlaying(url: copy, mime: current.metadata.mime, at: at, as: video)
        (video, pictured) = (made, nil)
        Task { await made.load() }
    }

    /*
     * Whether the copy opens as a Markdown document, whatever else its name says. Past the limit, QuickLook shows it as raw
     * text. The limit is the opened file's own size: an earlier version's isn't the current one's.
     */
    private func asDocument(_ url: URL) -> Bool {
        guard MarkdownDocument.handles(name: current.name, mime: current.metadata.mime) else { return false }
        return (try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize).map { $0 <= MarkdownDocument.limit } ?? false
    }

    private var standInPicture: UIImage? {
        // The timeline may still have the picture of the version before.
        if let photo = timeline?.photo(index), photo.versionId.lowercased() == current.node.currentVersion?.id.lowercased(), let picture = small(index).picture { return picture }
        if let data = store.thumbnailData(for: current) { return UIImage(data: data) }
        if timeline != nil, current.hasPicture { DispatchQueue.main.async { store.thumbnail(for: current) } }
        return nil
    }

    /* What stands in while it waits: a picture's thumbnail where the picture will be, its progress after a moment; else the file's mark. */
    @ViewBuilder private var standIn: some View {
        if version == nil, [.image, .video].contains(ItemKind.of(current)), let small = standInPicture {
            Image(uiImage: small).resizable().scaledToFit().frame(maxWidth: .infinity, maxHeight: .infinity)
                .accessibilityLabel(current.name)
                .overlay(alignment: .bottom) { if url == nil { LateProgress(value: store.opening[current.ref] ?? 0).id(current.pageKey).padding(Alpine.Space.s8) } }
        } else {
            VStack(spacing: Alpine.Space.s3) {
                FileMark(item: current, box: 72)
                Text(current.name).font(Theme.Text.headline).foregroundStyle(Alpine.ink).multilineTextAlignment(.center)
                ProgressView(value: store.opening[current.ref] ?? 0).tint(Alpine.primary).frame(maxWidth: 200)
            }
            .padding(Alpine.Space.s8)
        }
    }

    /* What the file shows as: a zip's list, Markdown, QuickLook, or why it couldn't open. */
    @ViewBuilder private var content: some View {
        if let passing {
            Passing(small: small(passing))
        } else if isArchive {
            // A zip opens as the list of what is inside it, read by range; it is never fetched whole to a file.
            ArchiveScreen(item: current, tries: attempt, adopted: { current = $0 }, older: version == nil ? .init(here: olderThanArchive, open: openOlder, asking: askingOlder != nil) : nil)
                // A view of its own per file: paging from one zip to another never carries its failure,
                // listing or download rows over (a newer row of the same file keeps its id, and its view).
                .id(current.ref)
        } else if let url {
            if asDocument(url) {
                MarkdownView(url: url)
            } else if let (key, kind) = drawnHere, kind == .image {
                // Drawn here, not by QuickLook (in another process, where a swipe never reaches the app): PagedContent.swift.
                // A failure is held for the file and version this copy is of, never whatever is on screen when it lands.
                ZoomableImageView(url: url, name: current.name, zoomed: { zoomed = $0 }, drawn: { if pictured != key { pictured = key } }, failed: { unreadable = key })
            } else if let (key, kind) = drawnHere, kind == .video {
                if let playing { VideoStage(video: playing, name: current.name, drawn: pictured == key).id(ObjectIdentifier(playing)) }
            } else if let (key, kind) = drawnHere, kind == .pdf {
                PDFPagesView(url: url, failed: { unreadable = key })
            } else if let (key, kind) = drawnHere, kind == .text {
                TextReader(url: url, name: current.name, mime: current.metadata.mime, table: { gridOf = key }, failed: { unreadable = key })
            } else if ItemKind.of(current) == .video, unreadable == sniffKey(current) {
                EmptyStateView(title: "This video can’t be played") {
                    // What it hands on is the file as it is now.
                    if version == nil { Button("Open in another app") { OpenIn.present(current, store: store) }.buttonStyle(PrimaryCapsuleStyle()) }
                }
            } else {
                QuickLookView(url: url).ignoresSafeArea(edges: .horizontal)
            }
        } else if failed {
            EmptyStateView(title: "“\(current.name)” couldn’t be opened",
                           message: store.offline ? "You’re offline. Files kept on this phone still open." : failure) {
                Button("Try again", action: again).buttonStyle(PrimaryCapsuleStyle())
                if olderHere { Button("Open older version", action: openOlder).buttonStyle(SecondaryCapsuleStyle()).disabled(askingOlder != nil) }
            }
            .scrollsWhenTall()
        }
    }

    private func again() { failed = false; attempt += 1 }

    /* The archive couldn't be listed: whether the server is out of reach and this phone keeps an older version. */
    private func olderThanArchive() async -> Bool {
        let (item, group) = (current, store.keptID(current).groupId)
        guard Offline.outdatedCopy(of: item, family: group) != nil, let silence = await store.unanswered(item) else { return false }
        return Offline.olderCopy(of: item, family: group, after: silence) != nil
    }

    /* Over this page, which keeps Edit for unsaved changes. Not once it was left, paged on from (`leaveOlder`), or an editor was opened. */
    private func openOlder() {
        askingOlder = Task {
            await Opener.older(current, store: store, stands: { !Task.isCancelled && !store.editorOpen }, again: again)
            if !Task.isCancelled { askingOlder = nil }
        }
    }

    /* Edit: the editor for what the file is, or for its picture's changes kept here, which come first. */
    private func edit() {
        guard passing == nil, editing == nil, imageEditing == nil else { return }
        // Work an unfold left waiting is taken back first: a new editor never opens over it.
        if presentHeldEditor() || presentHeldImageEditor() { return }
        guard let image = KeptFirst.opensImage(text: editable, kept: keptHere) else { return editAsked = sniffKey(current) }
        editAsked = nil
        // From here a link waits for the editor (DriveStore.route) instead of replacing the screens under it.
        store.editorOpen = true
        if image { imageEditing = current } else { editing = current }
    }

    private func leaveOlder() {
        askingOlder?.cancel()
        askingOlder = nil
    }

    /*
     * The editor whose work an unfold or a resize left waiting (DriveStore.editorWork), presented again over the file it
     * was editing (the viewer pages there when it lists it; a rebuilt viewer starts on the file it was first opened on).
     * Work for a file this person can no longer edit (a family removed, a share revoked) is emptied instead, and its
     * close finished (DriveStore.parkedEditorDropped); access that couldn't be confirmed keeps it, with saves stopped.
     */
    @discardableResult private func presentHeldEditor() -> Bool {
        guard editing == nil,
              let (key, work) = store.editorWork.waiting(owner: store.vault, access: { _, work in store.editAccess(work) },
                                                         dropped: { store.parkedEditorDropped($0) }) else { return false }
        turn(to: key, work.file)
        store.editorOpen = true
        editing = work.file
        return true
    }

    /* The editor that was open as the app locked, opened again over its file; it takes its draft by itself (TextEditorScreen.load). */
    private func resumeEditor() {
        guard editing == nil, imageEditing == nil, let at = store.resumeEditor, at.ref == current.ref else { return }
        switch returning {
        case .wait: return
        case .open: break
        case .say, .nothing:
            store.resumeEditor = nil
            store.sayKept(at, DriveStore.editorAway)
            return
        }
        store.editorOpen = true
        // It takes what the lock put away by itself (ImageEditorScreen.load), and this with it.
        if at.image {
            imageEditing = current
        } else {
            editing = current
        }
    }

    /* What becomes of the editor that was open as the app locked, by what is known of its file now. */
    private var returning: EditAccess.Return {
        guard let at = store.resumeEditor, at.ref == current.ref else { return .wait }
        return store.editAccess(file: current, grant: at.grant, unsaved: at.unsaved, ends: at.ends)
            .returning(editable: at.image ? imageEditable : editable, fits: fits(image: at.image), unsaved: at.unsaved,
                       stored: at.image && version == nil, editTools: store.capabilities(of: current).editTools)
    }

    /* Whether the file is one that editor takes, or that isn't known yet: another device may have put something else there since. */
    private func fits(image: Bool) -> Bool {
        guard (current.size ?? 0) <= (image ? ImageEditing.maxBytes : TextEditing.limit) else { return false }
        if image { return !TextEditing.opens(current) && notImage != sniffKey(current) }
        return TextEditing.opens(current) || ItemKind.of(current) == nil && notText != sniffKey(current)
    }

    /* The file an editor comes back over: one of these, or the photo of the timeline that was swiped to since the viewer opened. */
    private func turn(to key: NodeRef, _ file: Opened) {
        if let page = items.first(where: { $0.ref == key }) {
            current = page
        } else if let timeline {
            current = file
            if let at = timeline.now.timeline.indexOf(id: file.id) { stands = Int(at) }
        }
    }

    /*
     * The image editor whose work an unfold or a resize left waiting (DriveStore.imageWork), presented again over its
     * file, as the text editor's is. Work for a file this person can no longer edit is emptied and its close finished.
     */
    @discardableResult private func presentHeldImageEditor() -> Bool {
        guard editing == nil, imageEditing == nil,
              let (key, work) = store.imageWork.waiting(owner: store.vault, access: { _, work in store.imageAccess(work) },
                                                        dropped: { work in
                                                            work.box.forget()
                                                            store.editorClosed()
                                                        }) else { return false }
        turn(to: key, work.file)
        store.editorOpen = true
        imageEditing = work.file
        return true
    }

    /* Whether the file shown is still shared, by the list that counts; it closes and says so once it isn't. */
    private func lookWhetherShared() async {
        let (seen, item) = (store.mountsSeen, current)
        // It was kept, and that is how its end was found out, whatever share it was opened through.
        if store.keptGone(item.ref, since: openedAt) { return closeEnded(item, through: seenShared[item.ref]) }
        let listed = sharedNow?.seen == seen
        if !listed || seenShared[item.ref] == nil {
            // Every file here: one swiped to later may be out of its share by then. The one shown may have left `items`,
            // or joined them since the shares were listed.
            let files = ((listed ? [] : items.filter { $0.ref != item.ref }) + [item]).filter { !store.isFamily($0) && !store.isOwn($0) }
            guard !files.isEmpty else { return }
            let held = await store.sharesHolding(files)
            guard !Task.isCancelled else { return }
            seenShared.merge(held) { $1 }
            sharedNow = (seen, Set(held.keys).union(listed ? sharedNow?.files ?? [] : []))
        }
        guard let share = seenShared[item.ref], sharedNow?.files.contains(item.ref) == false,
              await store.shareEnded(share, holding: item.ref) != nil, !Task.isCancelled else { return }
        closeEnded(item, through: share)
    }

    private func closeEnded(_ item: Opened, through share: NodeRef?) {
        // What was kept is told of as it is removed (DriveStore.sayUnshared), which comes first; and an editor that stays says so itself,
        // not again over the copy it went on to save.
        if !shareEnded, !editorSaysEnded(item) { store.sayShareEnded(item, through: share) }
        shareEnded = true
        if editing == nil, imageEditing == nil { dismiss() }
    }

    /* Whether an editor opened here still has a file this person may keep open (its current one); work whose file is lost goes. */
    private var editorStays: Bool {
        let text = store.editorWork.held(key: current.ref, owner: store.vault, access: { _, work in store.editAccess(work) }, dropped: { $0.box.forget() })
        let image = store.imageWork.held(key: current.ref, owner: store.vault, access: { _, work in store.imageAccess(work) }, dropped: { $0.box.forget() })
        return text != nil || image != nil
    }

    /* Whether an editor open over `item`, kept for what is unsaved in it, says that its share ended (EditorWords.ended). */
    private func editorSaysEnded(_ item: Opened) -> Bool {
        store.editorWork.held(key: item.ref, owner: store.vault).map { store.editAccess($0) } == .ended
            || store.imageWork.held(key: item.ref, owner: store.vault).map { store.imageAccess($0) } == .ended
    }

    private func sniffKey(_ item: Opened) -> String { "\(item.pageKey)-\(item.node.currentVersion?.id ?? "")" }

    /* Whether the file on screen offers Edit: text by its name and type, small enough, and this person may change it. */
    private var editable: Bool {
        version == nil && (TextEditing.opens(current) || readAsText == sniffKey(current)) && (current.size ?? 0) <= TextEditing.limit
            && store.capabilities(of: current).editTools
    }

    /*
     * Whether the file on screen offers the image editor: its bytes are a JPEG, PNG, WebP or HEIC (read once it came
     * down), at most 64 MB, its current version, and this person may change it (the text editor's rule).
     */
    private var imageEditable: Bool {
        ImageEditing.offersEdit(image: readAsImage == sniffKey(current), size: current.size, earlierVersion: version != nil,
                                editTools: store.capabilities(of: current).editTools, kept: keptHere == true)
    }

    /* Whether unsaved changes to a picture are kept here for the file on screen; nil until that was looked for. */
    private var keptHere: Bool? { pictureKept.flatMap { $0.key == sniffKey(current) ? $0.kept : nil } }

    /* How many times the file's family was shown (FamilySync's checks): nil for a file in no family. */
    private var familyShown: Int? {
        guard store.isFamily(current), let groupId = store.familyAreaGroups[current.node.workspaceId.lowercased()] else { return nil }
        return store.familyRefreshed[groupId] ?? 0
    }

    /* The file on screen's id while its folder's loaded listing shows it. */
    private var listedHere: NodeRef? {
        guard let listed = store.folders[current.node.parentId ?? ""], listed.contains(where: { $0.ref == current.ref }) else { return nil }
        return current.ref
    }

    /*
     * Whether the file on screen is confirmed gone: its folder's loaded listing showed it and a
     * loaded listing no longer does (moved to the Trash or elsewhere from the menu), or its family was
     * removed, forked or refused. A listing that never showed it (a folder not listed, a cached
     * listing older than the file, paged to) says nothing, nor does a folder whose listing was merely
     * let go of (a rotation's failure clears them), nor a family whose state isn't known yet.
     */
    private var removed: Bool { movedAway || familyGone || shareEnded }

    /* Moved or deleted by someone (its folder's listing no longer shows it): the editor, if open, keeps its text. */
    private var movedAway: Bool {
        guard version == nil else { return false }
        return seenListed == current.ref && store.folders[current.node.parentId ?? ""] != nil && listedHere == nil
    }

    /* Its family removed, forked or refused, or this app refused: nothing of it stays on screen but an editor with unsaved changes, where it hasn't ended (`editorStays`). */
    private var familyGone: Bool {
        guard version == nil else { return false }
        guard store.isFamily(current), let groupId = store.familyAreaGroups[current.node.workspaceId.lowercased()],
              let state = store.familyStates[groupId] else { return false }
        // Not for want of an answer: what is open stays then.
        return FamilyReleases.letsGo(state)
    }

    private var titled: String { passing.map { timeline == nil ? items[$0].name : passingName ?? current.name } ?? current.name }

    /* The name, and under an earlier version's, which it is. */
    private var title: some View {
        VStack(spacing: 1) {
            Text(titled).font(Theme.Text.callout.weight(.semibold)).foregroundStyle(Alpine.ink).lineLimit(1)
            if let version {
                Text(["Earlier version", changedLabel(parseDate(version.createdAt))].compactMap { $0 }.joined(separator: " · "))
                    .font(.caption).foregroundStyle(Alpine.inkMuted).lineLimit(1)
            }
        }
        .padding(.horizontal, Alpine.Space.s2)
    }

    /* Narrow strips at the sides: the previous and next file in the folder. Drawn above QuickLook, which keeps its own taps. */
    private var edges: some View {
        HStack {
            strip("Previous file") { step(-1) }
            Spacer()
            strip("Next file") { step(1) }
        }
    }

    private func strip(_ label: String, _ run: @escaping () -> Void) -> some View {
        Rectangle().fill(Color.white.opacity(0.001)).frame(width: 32).frame(maxHeight: .infinity)
            .contentShape(Rectangle())
            .highPriorityGesture(TapGesture().onEnded(run))
            .accessibilityElement().accessibilityLabel(label).accessibilityAddTraits(.isButton)
            .accessibilityAction { run() }
    }

    /* The copy on screen when the app draws it itself (so a swipe across it pages): its file and version, and as what. */
    private var drawnHere: (key: String, kind: ViewerDrawing.Kind)? {
        guard let fetched, let kind = fetched.kind,
              ViewerDrawing.draws(fetched: fetched.key, showing: sniffKey(current), unreadable: unreadable) else { return nil }
        return (fetched.key, kind)
    }

    private var swipeRule: SwipeRule {
        SwipeRule(files: zoomed ? 1 : count, version: version != nil, archive: passing == nil && isArchive, moved: { dragX = $0 }, lifted: swiped, cancelled: settle)
    }

    /* A swipe lifted: on to the file it went towards, coming in from where the finger left this one, or back in place. */
    private func swiped(dx: CGFloat, dy: CGFloat, velocity: CGFloat, width: CGFloat) {
        let by = ViewerSwipe.step(dx: dx, dy: dy, velocity: velocity, width: width)
        guard by != 0 else { return settle() }
        step(by)
        guard !reduceMotion else { dragX = 0; return }
        // From the right after a swipe left: placed there first, then moved in on the next turn of the run loop, so
        // the move starts from there and not from where the finger lifted.
        var placed = Transaction()
        placed.disablesAnimations = true
        withTransaction(placed) { dragX = dx + CGFloat(by) * width }
        DispatchQueue.main.async { withAnimation(.snappy(duration: 0.22)) { dragX = 0 } }
    }

    private func settle() {
        if reduceMotion { dragX = 0 } else { withAnimation(.snappy(duration: 0.2)) { dragX = 0 } }
    }

    private func step(_ by: Int) {
        go(to: ((index + by) % count + count) % count)
    }

    /* The one at `next` opens. One of the timeline is opened as the tree has it now, never on the index's word; one that is gone leaves the page in a moment, and the photo before it stays. */
    private func go(to next: Int) {
        zoomed = false
        guard let timeline else {
            // The last file's copy goes in the same turn: what stands in for this one is its first frame.
            (current, url, pictured, passing, failed, familyWho) = (items[next], nil, nil, nil, false, nil)
            return
        }
        passing = next
        Task {
            let item = await row(of: next, in: timeline)
            guard passing == next else { return }
            if let item {
                let same = item.pageKey == current.pageKey
                if same, item.node.currentVersion?.id == current.node.currentVersion?.id {
                    // Back on the one that is open: its copy stays, since nothing would fetch it again.
                    (current, stands) = (item, next)
                } else {
                    (current, stands, url, pictured, failed, familyWho) = (item, next, nil, nil, false, nil)
                    if same { attempt += 1 }
                }
            }
            passing = nil
        }
    }

    private func row(of place: Int, in timeline: PhotoPages) async -> Opened? {
        guard let id = timeline.photo(place)?.id, let session = store.beginSession(),
              case .there(let item)? = try? await store.inSession(session, { await $0.photo(id, version: nil) }), store.current(session) else { return nil }
        return item
    }

    private func readName() async {
        guard let timeline, let passing else { return passingName = nil }
        if let name = await row(of: passing, in: timeline)?.name, !Task.isCancelled { passingName = name }
    }

    /* The photos as they are now, once nothing moves: the one on screen stays, wherever it stands by then. */
    private func follow(_ now: PhotosNow?) {
        guard let timeline, let now, now.timeline !== timeline.now.timeline, passing == nil, dragX == 0 else { return }
        guard let at = now.timeline.indexOf(id: current.id) else { return }
        (self.timeline, stands) = (PhotoPages(now), Int(at))
    }

    // MARK: The row of small pictures under a photo

    /* None beside another kind of file, for one picture alone, or on a low screen, where the photo needs the height. */
    @ViewBuilder private var previews: some View {
        if version == nil, heightClass != .compact {
            let some = beside
            let total = timeline?.now.count ?? some.count
            if total > 1, let here = timeline == nil ? some.firstIndex(of: index) : index {
                if begun, !zoomed {
                    // The row asks for its pictures as it lays itself out, which SwiftUI doesn't see: looked at here, one that comes draws it again.
                    let _ = (max(0, here - 6) ..< min(total, here + 7)).map { small(timeline == nil ? some[$0] : $0) }
                    PreviewRow(at: min(CGFloat(total - 1), max(0, CGFloat(here) - dragX / width)), count: total, drawing: timeline.map(ObjectIdentifier.init),
                               small: { small(timeline == nil ? some[$0] : $0) }, shows: ask,
                               passes: { place in
                                   let next = timeline == nil ? some[place] : place
                                   (zoomed, passing, pictured) = (false, next, nil)
                               },
                               rests: { place in
                                   let next = timeline == nil ? some[place] : place
                                   if next != index || passing != nil { rest(on: next) }
                               })
                } else {
                    Color.clear.frame(height: PreviewPlaces.height)
                }
            }
        }
    }

    /* Back on the one that is open already, there is nothing to open. */
    private func rest(on next: Int) {
        if timeline == nil ? items[next].ref == current.ref : next == stands { passing = nil } else { go(to: next) }
    }

    private func small(_ place: Int) -> SmallPicture {
        _ = came
        if let timeline {
            guard let photo = timeline.photo(place) else { return SmallPicture() }
            switch store.photos.pictures[photo] {
            case .picture(let image): return SmallPicture(picture: image, video: photo.video)
            case PhotoPictures.Held.none?: return SmallPicture(none: true, video: photo.video)
            case nil: return SmallPicture(video: photo.video)
            }
        }
        let item = items[place]
        let video = ItemKind.of(item) == .video
        guard let data = store.thumbnailData(for: item) else {
            guard item.hasPicture else { return SmallPicture(none: true, video: video) }
            DispatchQueue.main.async { store.thumbnail(for: item) }
            return SmallPicture(video: video)
        }
        return SmallPicture(picture: smalls.picture(data, of: "\(item.pageKey)@\(item.node.currentVersion?.id ?? "")") { came += 1 }, video: video)
    }

    /* The timeline's are asked for together: those on the screen from the middle out, then as many beside them. */
    private func ask(_ shown: Range<Int>) {
        guard let timeline else { return }
        let middle = (shown.lowerBound + shown.upperBound) / 2
        let beside = (shown.upperBound ..< shown.upperBound + shown.count / 2).map { $0 } + (shown.lowerBound - shown.count / 2 ..< shown.lowerBound).reversed()
        store.photos.pictures.show(shown.sorted { abs($0 - middle) < abs($1 - middle) }.compactMap(timeline.photo), beside: beside.compactMap(timeline.photo), for: smalls)
    }

    /* An earlier version: which it is, and Restore. */
    private var versionFoot: some View {
        HStack(spacing: Alpine.Space.s3) {
            VStack(alignment: .leading, spacing: 2) {
                Text("Earlier version").font(Theme.Text.callout.weight(.semibold)).foregroundStyle(Alpine.ink)
                if let versionNote { Text(versionNote).font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted) }
            }
            Spacer(minLength: 0)
            if let onRestore { Button("Restore", action: onRestore).buttonStyle(PrimaryCapsuleStyle()) }
        }
        .padding(Alpine.Space.s3).padding(.leading, Alpine.Space.s1)
        .background(Alpine.surface, in: RoundedRectangle(cornerRadius: 26, style: .continuous))
        .alpineRaised(RoundedRectangle(cornerRadius: 26, style: .continuous))
        .padding(.horizontal, Alpine.Space.s4).padding(.bottom, Alpine.Space.s2)
    }

    /* The share the file on screen came through, whose sharer the foot names. */
    private var received: ShareMount? {
        guard !store.isFamily(current), !store.isOwn(current) else { return nil }
        return store.mounts.first { $0.share.workspaceId == current.node.workspaceId }
    }

    /* Who can open it, on the foot's one line in ink; an open link adds the small link icon, as rows do. */
    private var access: Text {
        // A family item: everyone it reaches, as Info says it; never the family alone while that may not be all.
        if store.isFamily(current) {
            switch familyWho {
            case .lines(let lines)?: return Text(lines.joined(separator: ", ")).foregroundStyle(Alpine.inkMuted)
            case .incomplete?: return Text(FamilyWhoCanOpen.incomplete).foregroundStyle(Alpine.inkMuted)
            case nil: return Text("")
            }
        }
        // Not known yet whose it is: nothing, never "Only you" about someone else's file.
        guard store.owner(of: current) != .unknown else { return Text("") }
        guard store.isOwn(current) else {
            return Text("Shared with you").foregroundStyle(Alpine.inkMuted)
        }
        // A folder above lets somebody in: everyone, whoever it is shared with itself included.
        if let parent = current.node.parentId, store.sharedAncestor(from: parent) != nil, let who = store.whoCanOpenWithYou(current) {
            return AccessText.line(who, link: store.sharedWith(current.id, item: current)?.link == true, colour: Alpine.ink)
        }
        if let line = store.accessLine(for: current) {
            return AccessText.line(line.link ?? line.text, link: line.link != nil, colour: Alpine.ink)
        }
        return Text("Only you").foregroundStyle(Alpine.inkMuted)
    }
}

/* One slid past: its small picture, as large as the file will be. */
private struct Passing: View {
    let small: SmallPicture

    var body: some View {
        ZStack {
            Color.clear
            if let picture = small.picture { Image(uiImage: picture).resizable().scaledToFit().accessibilityHidden(true) }
        }
    }
}

/* A list's small pictures for the row, decoded as they come to it and let go of when memory runs short. */
@MainActor
final class SmallPictures {
    private let held = NSCache<NSString, UIImage>()
    private var asked: Set<String> = []

    init() { held.countLimit = 40 }

    func picture(_ data: Data, of key: String, came: @escaping () -> Void) -> UIImage? {
        if let picture = held.object(forKey: key as NSString) { return picture }
        guard asked.insert(key).inserted else { return nil }
        Task {
            let picture = await Task.detached { UIImage(data: data)?.preparingForDisplay() }.value
            asked.remove(key)
            guard let picture else { return }
            held.setObject(picture, forKey: key as NSString)
            came()
        }
        return nil
    }
}

/* QuickLook as a view, not a modal: our header and foot stay around it. */
struct QuickLookView: UIViewControllerRepresentable {
    let url: URL

    func makeCoordinator() -> Coordinator { Coordinator(url: url) }

    func makeUIViewController(context: Context) -> QLPreviewController {
        let controller = QLPreviewController()
        controller.dataSource = context.coordinator
        return controller
    }

    func updateUIViewController(_ controller: QLPreviewController, context: Context) {
        if context.coordinator.url != url {
            context.coordinator.url = url
            controller.reloadData()
        }
    }

    final class Coordinator: NSObject, QLPreviewControllerDataSource {
        var url: URL
        init(url: URL) { self.url = url }
        func numberOfPreviewItems(in controller: QLPreviewController) -> Int { 1 }
        func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> QLPreviewItem { url as NSURL }
    }
}

/*
 * Opening a file from a list: a small ring sits on its row while it comes down (it isn't
 * a transfer), then the viewer opens with the folder's other files a tap away. A file that
 * can't come down says why in a notice, in the same words as Android.
 */
@MainActor
enum Opener {
    /* What it gives back ends once it opened, or didn't. `wanted`: asked as it is about to be shown. */
    @discardableResult static func open(_ tapped: Opened, store: DriveStore, wanted: @escaping () -> Bool = { true }, show: @escaping (Opened) -> Void) -> Task<Void, Never>? {
        // Taken at the tap: an answer that comes once that session ended, or the app locked, opens nothing and says nothing.
        guard let session = store.beginSession() else { return nil }
        if store.opening[tapped.ref] != nil {
            store.tapped.again(tapped.ref)
            return nil
        }
        let tap = store.tapped.tap(tapped.ref)
        return Task {
            defer { store.tapped.ended(tapped.ref, tap) }
            let item = await store.newest(tapped)
            guard store.stands(session) else { return }
            // Unsaved changes to its picture come first, whatever is in the file by now: the viewer has Edit, and brings the file down itself.
            let vault = store.vault
            let kept = await KeptFirst.opensAtOnce(item.ref, editTools: store.capabilities(of: item).editTools, waiting: store.resumeEditor) { await vault.holdsPicture(of: item) }
            guard store.stands(session) else { return }
            // A zip is never fetched whole: the viewer reads its list and the entries asked for by range.
            if ArchiveEntries.handles(name: item.name, mime: item.metadata.mime) {
                // One kept and replaced since: whether the server answers says which copy there is to read.
                if !kept, Offline.outdatedCopy(of: item, family: store.keptID(item).groupId) != nil {
                    let error = await store.unanswered(item)
                    guard store.stands(session) else { return }
                    if let error, openOlder(item, tap, after: error, in: session, store: store, wanted: wanted, show: show) { return }
                }
                return shown(item, nil, tap, in: session, store: store, wanted: wanted, show: show)
            }
            do {
                let copy = try await kept ? nil : store.fetch(item)
                shown(item, copy, tap, in: session, store: store, wanted: wanted, show: show)
            } catch {
                // Signed out or locked while it came down: its name isn't said to whoever is here now.
                guard store.stands(session) else { return }
                // An answer is final: only a download nobody answered may open an older copy. And it can fail that way though
                // the server answers (the file's store is another machine), so the server is asked about the file itself.
                if Offline.olderCopy(of: item, family: store.keptID(item).groupId, after: error) != nil {
                    let silence = await store.unanswered(item)
                    guard store.stands(session) else { return }
                    if let silence, openOlder(item, tap, after: silence, in: session, store: store, wanted: wanted, show: show) { return }
                }
                if await store.endedWithShare(item, after: error) { return }
                guard store.stands(session) else { return }
                refused(item, error, store: store)
            }
        }
    }

    /* Only of the last tap, and never behind the lock screen; the page that opens for it takes a use of its own of the copy. */
    private static func shown(_ item: Opened, _ copy: CopyUse?, _ tap: Int, in session: DriveStore.Session, store: DriveStore, wanted: () -> Bool, show: (Opened) -> Void) {
        guard store.stands(session), wanted(), store.tapped.opens(item.ref, copy, tap) else { return }
        show(item)
        // The list it was tapped in may be gone, and its page with it.
        if copy != nil {
            Task { [tapped = store.tapped] in
                try? await Task.sleep(for: .seconds(10))
                tapped.letGo(tap)
            }
        }
    }

    /* From the page of a file that couldn't come down: its older copy, or `again` once the server answers. Nothing unless the page `stands`. */
    static func older(_ item: Opened, store: DriveStore, stands: () -> Bool, again: @escaping () -> Void) async {
        guard let session = store.beginSession() else { return }
        let tap = store.tapped.tap(item.ref)
        defer { store.tapped.ended(item.ref, tap) }
        let silence = await store.unanswered(item)
        guard store.stands(session), stands() else { return }
        if let silence, openOlder(item, tap, after: silence, in: session, store: store, wanted: { true }, show: { _ in again() }) { return }
        again()
    }

    private static func refused(_ item: Opened, _ error: Error, store: DriveStore) {
        if store.offline {
            store.notify("You’re offline. Files kept on this phone still open.")
        } else if store.endsThisSession(error) {
            // The session alert says it. (A late 401 of a session no longer in use says nothing of the one in use.)
        } else if let words = ErrorWords.say(error, otherwise: "Try again.") {
            store.notify("Couldn’t open “\(item.name)”. " + words)
        }
    }

    /*
     * Offline, a kept file replaced since: the copy this phone still has opens, by its record, under a line saying it is an
     * older version. Nothing is edited from it, so nothing made from it is saved over the version this phone hasn't got.
     * Back online that version takes its place.
     */
    private static func openOlder(_ item: Opened, _ tap: Int, after error: Error, in session: DriveStore.Session, store: DriveStore, wanted: @escaping () -> Bool, show: @escaping (Opened) -> Void) -> Bool {
        guard let entry = Offline.olderCopy(of: item, family: store.keptID(item).groupId, after: error) else { return false }
        // Another was tapped since: that one opens, and nothing is said of this one.
        guard store.tapped.isLast(tap) else { return true }
        return KeptOpener.open(entry, store: store, session: session) { close in
            let error = await store.unanswered(item)
            guard store.stands(session) else { return }
            if let error {
                // Still not reached: the older copy stays, and so does its line. Any answer ends it.
                if Offline.olderCopy(of: item, family: store.keptID(item).groupId, after: error) == nil { close { refused(item, error, store: store) } }
                return
            }
            do {
                let copy = try await ArchiveEntries.handles(name: item.name, mime: item.metadata.mime) ? nil : store.fetch(item)
                guard store.stands(session) else { return }
                close { shown(item, copy, tap, in: session, store: store, wanted: wanted, show: show) }
            } catch {
                guard store.stands(session) else { return }
                close { refused(item, error, store: store) }
            }
        }
    }
}

/* A kept file opened by its record alone, in its own viewer (KeptCopyViewer). */
@MainActor
enum KeptOpener {
    /* Closes the page a kept copy is on, then runs what is handed to it; neither when the person closed it already. */
    typealias Close = @MainActor (@escaping @MainActor () -> Void) -> Void

    /*
     * `newest`: given for an older copy, and run once the phone is back online. `session`: the one the tap was in, when the
     * server was asked since. `older`: such a copy too, with nothing newer to be had. False when its copy isn't on this phone, or
     * that session ended or the app locked.
     */
    @discardableResult
    static func open(_ entry: Offline.Entry, store: DriveStore, session begun: DriveStore.Session? = nil, older: Bool = false, newest: (@MainActor (_ close: @escaping Close) async -> Void)? = nil) -> Bool {
        guard Offline.isHere(entry), let top = TextPrompt.topController(),
              let session = begun ?? store.beginSession(), store.stands(session) else { return false }
        let host = UIHostingController(rootView: AnyView(EmptyView()))
        let close: Close = { [weak host] then in
            guard let host, host.presentingViewController != nil, !host.isBeingDismissed else { return }
            host.dismiss(animated: true, completion: then)
        }
        var later: (@MainActor () async -> Void)?
        if let newest { later = { await newest(close) } }
        host.rootView = AnyView(KeptCopyViewer(entry: entry, session: session, older: older, newest: later).environment(store).tint(Alpine.primary))
        // Over the app, not in place of it: .fullScreen takes the main view off screen, and with it the loop that asks the
        // server for changes, so a page saying "offline" never learnt it was back online.
        host.modalPresentationStyle = .overFullScreen
        top.present(host, animated: true)
        return true
    }
}

/*
 * A kept file by its offline record alone: a zip as its list, read from the kept file by range into memory, anything else in
 * Quick Look, which reads only files (Offline.openedCopy), under the viewer's header. Closes when what is kept goes from this
 * phone, whichever process took it.
 */
private struct KeptCopyViewer: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(DriveStore.self) private var store
    let entry: Offline.Entry
    /* The session it was opened in: this page is over the app, not in it, so it closes itself when that ends. */
    let session: DriveStore.Session
    let older: Bool
    /* Set for a copy older than the file is now: tried when the phone is back online, to put the newer one here. */
    let newest: (@MainActor () async -> Void)?
    /* The copy Quick Look shows, once it is there. */
    @State private var shown: CopyUse?
    /* The copy on its way to another app (Send a copy), and whether that is being made. */
    @State private var sending: CopyUse?
    @State private var copying = false
    private var isArchive: Bool { ArchiveEntries.handles(name: entry.name, mime: entry.mime) }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                if newest != nil || older {
                    OfflineCapsule(text: older ? "This is an older version." : "You’re offline. This is an older version.").padding(.horizontal, Alpine.Space.s4).padding(.vertical, Alpine.Space.s2)
                }
                if isArchive {
                    ArchiveScreen(kept: entry)
                } else if let shown {
                    QuickLookView(url: shown.file)
                } else {
                    ProgressView().tint(Alpine.primary).frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
            .background(Alpine.ground.ignoresSafeArea())
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button { dismiss() } label: { HeaderWord(text: "Done") }
                }
                ToolbarItem(placement: .principal) {
                    Text(entry.name).font(Theme.Text.callout.weight(.semibold)).foregroundStyle(Alpine.ink).lineLimit(1)
                }
                // The way on for one HushOS can't show (or one the person wants elsewhere): the kept file itself,
                // as a drive row's Send a copy hands on its own.
                ToolbarItem(placement: .primaryAction) {
                    Button(action: send) { HeaderIcon(symbol: "square.and.arrow.up") }
                        .accessibilityLabel("Send a copy")
                        // Not beside the copy the page itself waits for: it is the same one.
                        .disabled(copying || !isArchive && shown == nil)
                }
            }
            .sheet(isPresented: Binding(get: { sending != nil }, set: { if !$0 { sent() } })) {
                if let sending { ActivityView(sheet: HandedCopy.sheet(sending) { sent() }) }
            }
        }
        .task {
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(1))
                if !Offline.isKept(entry.keptID) || !store.current(session) {
                    sent()
                    return dismiss()
                }
            }
        }
        .task(id: store.offline) { if !store.offline, store.current(session) { await newest?() } }
        .onDisappear {
            shown?.letGo()
            shown = nil
        }
        .task {
            guard !isArchive, shown == nil else { return }
            let (copy, full) = await self.copy()
            guard !Task.isCancelled, store.current(session) else { return }
            if let copy { return shown = copy }
            store.notify(notOpened(full))
            dismiss()
        }
    }

    private func sent() {
        sending?.letGo()
        sending = nil
    }

    private func notOpened(_ full: PhoneFull?) -> String { "Couldn’t open “\(entry.name)”. \(full?.errorDescription ?? "Try again.")" }

    private func copy() async -> (CopyUse?, PhoneFull?) {
        // Held to what stood as it was asked for: nothing let go of while the drive is waited for is copied out again.
        let vault = store.vault, gate = vault.copyGate(familyWorkspace: entry.groupId == nil ? nil : entry.workspaceId)
        var own = store.myWorkspace
        // Only a sealed file that is no family's is put by whose drive it is.
        if own == nil, entry.sealed == true, entry.groupId == nil { own = try? await vault.displayWorkspaceId() }
        do { return (try await Offline.openedCopy(entry, own: own, gate: gate), nil) } catch { return (nil, error as? PhoneFull) }
    }

    /* Only while it may still leave: its folder not proven a family's, let go of or purged since, asked again once its copy is made. */
    private func send() {
        guard mayLeave() else { return }
        Task {
            let leaving = Leaving(entry, row: await store.vault.row(of: entry.keptID))
            store.handOver(leaving, .send, in: session) { copyOut() }
        }
    }

    /* After the person's yes, where they are asked. */
    private func copyOut() {
        guard mayLeave(), !copying else { return }
        copying = true
        Task {
            defer { copying = false }
            let (copy, full) = await self.copy()
            guard store.stands(session) else { return }
            if full != nil { return store.notify(notOpened(full)) }
            guard let copy, ArchiveSessions.keptMayLeave(entry) else { return store.notify(FamilyWords.openAgain) }
            sending = copy
        }
    }

    private func mayLeave() -> Bool {
        guard store.current(session), ArchiveSessions.keptMayLeave(entry) else {
            store.notify(FamilyWords.openAgain)
            return false
        }
        return true
    }
}

extension View {
    /* The viewer over a list: `item` is the file opened, `among` the files it pages through. */
    func fileViewer(_ item: Binding<Opened?>, among: [Opened], store: DriveStore) -> some View {
        fullScreenCover(item: item) { start in
            FileViewer(items: among.filter { !$0.isFolder }, start: start).environment(store)
        }
    }

    /* Over the Photos page: it goes through all of the timeline, from where `item` stands in it. */
    func fileViewer(_ item: Binding<Opened?>, of photos: PhotoPages?, at: Int, store: DriveStore) -> some View {
        fullScreenCover(item: item) { start in
            FileViewer(items: [start], start: start, timeline: photos, at: at).environment(store)
        }
    }
}

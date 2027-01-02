import HushOSCore
import HushOSKit
import SwiftUI

/*
 * The image editor (editing milestone 3; docs/editing-design.md section 2, "Images"; the web's image
 * editor): the file's current version read into memory, shown upright and downscaled, and every gesture
 * recorded as an operation on the full-size image (ImageEditing, HushOSKit). Save draws the operations at
 * full resolution in a tool run and saves through the save path: a new version in the text editor's
 * session, a HEIC or a motion photo first as a new file beside it, never written over, and a redaction (or a
 * shared photo's location) asked about first: a new file beside it, or replace and delete the original's
 * history after a confirmation. No drafts: leaving with changes asks "Discard your changes?".
 */
struct ImageEditorScreen: View {
    @Environment(DriveStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let item: Opened
    /* Moved on by the viewer when something asks it to go: closed at once without changes, asked about with them. */
    var leaveAsked = 0
    var onStay: () -> Void = {}
    /* A save landed a new version of the file the viewer shows. */
    var onSaved: (Opened) -> Void = { _ in }

    enum Phase: Equatable {
        case loading
        case failed(String)
        case editing
    }

    private struct Stale: Identifiable, Equatable {
        let currentVersionId: String?
        let attempt: ImageDecisions.Attempt
        var id: String { currentVersionId ?? "gone" }
    }


    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.horizontalSizeClass) private var width
    private var crowded: Bool { typeSize > .large && width == .compact }
    @State private var phase = Phase.loading
    @State private var attempt = 0
    /* The source's bytes, in memory only (never a file, never a cache), and what was opened from them. */
    @State private var bytes: Data?
    @State private var source: ImageEditing.Source?
    /*
     * The edit: its marks with Undo, the selected one, the text being typed, and Remove location and camera details (ImageMarking):
     * frozen while a question about it is open or its save is on its way, so the save renders exactly the edit the question
     * described.
     */
    private var marking: ImageMarking { get { decisions.marking } nonmutating set { decisions.marking = newValue } }
    private var operations: [ImageEditOp] { marking.operations }
    private var frozen: Bool { marking.list.frozen }
    /* "Saved. An earlier version couldn’t be deleted…" is up, and whether a close waits on its OK. */
    @State private var purgeNotice = false
    @State private var closeAfterNotice = false
    /*
     * The session's saves: the edit as last opened or saved (anything else is a change), whether a location is left to ask
     * about, and whether the next save is a new file beside it (ImageSaveState).
     */
    private var saveState: ImageSaveState { get { decisions.state } nonmutating set { decisions.state = newValue } }
    /* Both of them, and the one way from the edit to a save: who can open the file is asked first (ImageDecisions). */
    @State private var decisions = ImageDecisions()
    /* Moved on by every recorded change: what the store keeps for a rebuild is written again. */
    @State private var revision = 0
    /* The source's bytes held where the store's parked work can keep them across a rebuild. */
    @State private var held = ImageHeld()
    /* Ending on purpose (Close, Discard, another session): its work is let go. Otherwise the store keeps it for a rebuild. */
    @State private var ending = false
    /* The screen's copy with the list played over it, and the list it shows. */
    @State private var preview: CGImage?
    @State private var previewed: [ImageEditOp] = []
    @State private var rendering: Task<PreviewBox, Never>?
    /* The picture under and over the selected mark, so it keeps up with a finger (ImageStage). */
    @State private var layers: ImageLayers?
    @State private var layering: Task<LayersBox, Never>?

    @State private var stage = CGSize.zero
    /* The crop being chosen; none otherwise. */
    @State private var crop: ImageCropping?
    private var cropping: Bool { crop != nil }

    @State private var resizing = false
    @State private var resizeWidth = ""
    @State private var resizeHeight = ""

    /*
     * The row the header names and marks: the one the bytes were read from, moved on only by a save whose row lists the
     * version it published (ImageEditing.marked).
     */
    @State private var marked: Opened?
    /* The file being written, the version this edit started from, and the session's saves. */
    @State private var target: Opened?
    @State private var startedFrom: String?
    @State private var saveSession = SaveSession()
    @State private var destination: EditDestination?
    /* The server said that folder isn't there for this person (Vault.editTargetIfThere). */
    @State private var refused = false
    /* The row the bytes were read from: a new file is signed as it is. */
    @State private var read: Opened?
    /* The opened photo's name: a new file's is made from it, whatever `read` and the file written became since. */
    @State private var photo: String?
    /* The file written is the one opened, and its history may still hold the original (not purged). */

    @State private var saving = false
    @State private var status: String?
    @State private var failure: String?
    private var busy: Bool { saving || decisions.asking }
    @State private var asking: ImageDecisions.Question?
    @State private var choosingSave = false
    @State private var confirming: ImageDecisions.Question?
    @State private var confirmingShown = false
    @State private var confirmAnswer: CheckedContinuation<Bool, Never>?
    @State private var stale: Stale?
    @State private var choosingStale = false
    @State private var confirmTheirs = false
    @State private var confirmLeave = false
    @State private var closing = false
    /* The save's wait for room, which Close ends. */
    @State private var roomPause = RoomPause()
    @State private var work: Task<Void, Never>?
    @State private var session = EditSession<Vault>()
    /* What the app lock asks before it takes the keys (AppLock.keepsWork). */
    @State private var keeping: (() -> Void)?
    /* The changes kept for the lock are given up: what is read next is the file. */
    @State private var givenUp = false
    /* The draft of these changes, made or taken back here, and what a write of it is asked under: parked with them (ImageEditorState). */
    @State private var draft = KeptPicture()
    /* The changes that came back from it: the notice that says so stays until they are touched. */
    @State private var broughtBack: [ImageEditOp]?
    /* The version the picture came from. After a lock `read` may be of another one, and nothing vouches for the picture then. */
    @State private var pictureFrom: String?
    private var contentUnknown: Bool { read != nil && pictureFrom != read?.node.currentVersion?.id }
    /* The share it was edited through before the lock. */
    @State private var resumedGrant: String?
    /* What the lock left of this editor, until its picture is open. */
    @State private var resumed: DriveStore.KeptEditor?

    private var shown: Opened { target ?? item }
    private var edited: Bool { saveState.changed(marking.edit) }
    private var size: (width: UInt32, height: UInt32)? { source == nil ? nil : marking.size }
    /* What the first save of a photo that is never written over makes. */
    private var apartLine: String? {
        guard saveState.apart, let source else { return nil }
        return source.motion ? ImageEditing.motionLine : ImageEditing.heicLine
    }

    var body: some View {
        NavigationStack {
            content
                .safeAreaInset(edge: .top, spacing: 0) { verdict }
                .navigationTitle((marked ?? shown).name)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar { toolbar }
                .background(Alpine.ground.ignoresSafeArea())
        }
        .interactiveDismissDisabled(edited || saving)
        .task(id: "\(attempt)-\(ObjectIdentifier(store.vault).hashValue)") { await load() }
        .onChange(of: marking.list.operations) { _, now in
            revision += 1
            if now != broughtBack { status = nil }
            render()
        }
        .onChange(of: marking.selected) { _, _ in layer() }
        .onChange(of: marking.full) { _, full in
            guard full else { return }
            failure = ImageEditing.tooManyChanges
            marking.clearFull()
        }
        .ignoresSafeArea(.keyboard)
        // Another session (a sign-out and in, another account): this image was the last one's.
        .onChange(of: ObjectIdentifier(store.vault)) { _, _ in end() }
        // A lock that waited for the server's answer goes on.
        .onChange(of: decisions.asking) { _, now in if !now { Task { await AppLock.shared.settle() } } }
        .onChange(of: leaveAsked) { _, _ in requestClose() }
        .onChange(of: saving) { _, now in
            guard !now, closing else { return }
            closing = false
            guard failure == nil, stale == nil else { return onStay() }
            closeStep()
        }
        // Its family removed, or its share ended with nothing unsaved: the editor ends, its work gone.
        .onChange(of: store.imageEditorAccessEnded) { _, _ in end() }
        // What the editor holds, kept current in the store (DriveStore.imageWork), so a rebuild of the screens (an
        // unfold, a resize) loses none of it.
        .onChange(of: remembered) { _, _ in remember() }
        // The header's row keeps its own family verdict, judged again whenever its family's trust dropped it.
        .onChange(of: heldKey, initial: true) { _, _ in store.holdForEditor(marked ?? shown) }
        .task(id: "\(heldKey)-\(unjudged)") { if unjudged { await store.judgeFamilyItems([marked ?? shown]) } }
        .onAppear {
            store.editorOpen = true
            keeping = AppLock.shared.keepsWork { await keepNow() }
        }
        .onDisappear {
            keeping?()
            if store.lockedAway { ending = true }
            // A save on its way belongs to this screen's session: it stops with it, nothing published.
            session.close()
            decisions.letGo()
            work?.cancel()
            rendering?.cancel()
            layering?.cancel()
            answer(false)
            // Torn down without a close (an unfold): the work waits for this editor presented again, and nothing it held
            // goes on; a link waiting on Discard or Keep editing is still waiting, and the restored editor asks again.
            if !ending, phase == .editing, heldWork() != nil {
                remember()
                store.imageWork.park(key: item.ref)
                return
            }
            store.imageWork.release(key: item.ref)
            // Not open yet: the viewer presents it again, as after the lock.
            if !ending { store.leftUnopened(resumed) }
            forget()
            store.holdForEditor(nil)
            store.editorClosed()
        }
        .confirmationDialog(asking.map { ImageEditing.askTitle($0.reason) } ?? "", isPresented: $choosingSave, titleVisibility: .visible,
                            presenting: asking) { question in
            Button(ImageEditing.saveNewFile) { asking = nil; begin { await saveNewFile(mark: ImageEditing.mark(question.reason), mine: false) } }
            if question.mayReplace {
                Button(ImageEditing.replaceAndDelete, role: .destructive) { asking = nil; begin { await replace(question) } }
            }
            Button(EditorWords.cancel, role: .cancel) { asking = nil; marking.answered() }
        } message: { question in
            Text(ImageEditing.askText(question.reason))
        }
        .alert(ImageEditing.confirmTitle, isPresented: $confirmingShown, presenting: confirming) { _ in
            Button(EditorWords.cancel, role: .cancel) { answer(false) }
            Button(ImageEditing.confirmButton, role: .destructive) { answer(true) }
        } message: { question in
            Text(ImageEditing.confirmText(question.reason, who: question.who))
        }
        .confirmationDialog(stale?.currentVersionId == nil ? EditorWords.goneTitle : EditorWords.staleTitle,
                            isPresented: $choosingStale, titleVisibility: .visible, presenting: stale) { choice in
            staleButtons(choice, mine: toMine)
        } message: { choice in
            Text(choice.currentVersionId == nil ? EditorWords.goneText : EditorWords.staleText)
        }
        .alert(EditorWords.discardTitle, isPresented: $confirmTheirs) {
            Button(EditorWords.discard, role: .destructive) {
                stale = nil
                openTheirs()
            }
            Button(EditorWords.cancel, role: .cancel) { choosingStale = stale != nil }
        } message: {
            Text(EditorWords.theirsText)
        }
        .confirmationDialog(EditorWords.discardTitle, isPresented: $confirmLeave, titleVisibility: .visible) {
            Button(EditorWords.discard, role: .destructive) { close() }
            Button(EditorWords.keepEditing, role: .cancel) { onStay() }
        } message: {
            Text(EditorWords.leaveText(shown.name))
        }
        // Replace and delete saved, but an earlier version is still in the history: said until acknowledged.
        .alert(ImageEditing.saved(saveState.purge), isPresented: $purgeNotice) {
            Button(ImageWords.ok) {
                saveState.acknowledged()
                revision += 1
                // A lock that waited for this goes on.
                Task { await AppLock.shared.settle() }
                if closeAfterNotice {
                    closeAfterNotice = false
                    closeStep()
                }
            }
        }
        .sheet(isPresented: $resizing) { resizeSheet }
    }

    // MARK: Screen

    private var header: some View {
        let name = (marked ?? shown).name
        // Its end too: "IMG_0001.heic" and "IMG_0002.heic" start alike.
        return Text(name).font(Theme.Text.callout.weight(.semibold)).foregroundStyle(Alpine.ink).lineLimit(1).truncationMode(.middle)
            // Only where it is crowded: there a larger name would show less of itself.
            .dynamicTypeSize(...(crowded ? DynamicTypeSize.large : .accessibility5))
            .accessibilityShowsLargeContentViewer { Text(name) }
            // Beside larger buttons on a phone: a header asking for more than the room left is dropped, not shortened.
            .frame(width: crowded ? 72 : nil)
            .padding(.horizontal, crowded ? 0 : Alpine.Space.s2)
    }

    /*
     * The verdict on the version read. It is of the row it was read from, moved on only by a save whose row lists the version
     * it published: an Unverified or unchecked image stays marked while it is edited and signed again.
     */
    private var verdict: some View {
        FileVerdict(item: marked ?? shown, contentKnown: !contentUnknown || (marked ?? shown).node.currentVersion?.id != read?.node.currentVersion?.id)
    }

    /* The header's exact row, as the family verdicts know it. */
    private var heldKey: String {
        let row = marked ?? shown
        return "\(row.ref.workspaceId)/\(row.id)/\(row.node.changeSeq ?? 0)/\(row.node.metadataVersion)/\(row.node.currentVersion?.id ?? "")"
    }

    private var unjudged: Bool {
        let row = marked ?? shown
        return store.isFamily(row) && store.familyVerdict(of: row) == nil
    }

    @ToolbarContentBuilder private var toolbar: some ToolbarContent {
        ToolbarItem(placement: .principal) { header }
        ToolbarItem(placement: .cancellationAction) {
            Button { requestClose() } label: { HeaderWord(text: EditorWords.close) }
        }
        if phase == .editing {
            ToolbarItemGroup(placement: .topBarTrailing) {
                Button { undo() } label: { HeaderIcon(symbol: "arrow.uturn.backward") }
                    .accessibilityLabel(ImageWords.undo)
                    .disabled((!marking.list.canUndo && marking.typing == nil) || saving || cropping || frozen)
                Button { redo() } label: { HeaderIcon(symbol: "arrow.uturn.forward") }
                    .accessibilityLabel(ImageWords.redo)
                    .disabled(!marking.list.canRedo || saving || cropping || frozen)
            }
            ToolbarItem(placement: .confirmationAction) {
                Button { save() } label: {
                    if busy { ProgressView() } else { HeaderWord(text: saveWord) }
                }
                .disabled(!edited || busy || cropping || !savable)
                .accessibilityLabel(busy ? EditorWords.saving : saveWord)
            }
            ToolbarItemGroup(placement: .bottomBar) {
                if let crop {
                    ImageCropBar(crop: crop, cancel: { self.crop = nil }, apply: applyCrop)
                } else if marking.settings != nil {
                    ImageMarkBar(marking: marking, unit: pointUnit).disabled(frozen)
                    // One menu at a time: a selected mark's own (ImageMarkBar), else the editor's.
                    if marking.mark == nil { more.disabled(frozen) }
                } else { toolBar.disabled(frozen) }
            }
        }
    }

    /* One row: crop, the turns behind their own icon, and what draws. Nothing about a mark until there is one. */
    private var toolBar: some View {
        HStack {
            Button { startCrop() } label: { HeaderIcon(symbol: "crop") }
                .accessibilityLabel(ImageWords.crop)
            Menu {
                Group {
                    Button(ImageWords.rotateLeft, systemImage: "rotate.left") { add(.rotate(turns: 3)) }
                    Button(ImageWords.rotateRight, systemImage: "rotate.right") { add(.rotate(turns: 1)) }
                    Button(ImageWords.flipHorizontally, systemImage: "arrow.left.and.right.righttriangle.left.righttriangle.right") {
                        add(.flip(horizontal: true))
                    }
                    Button(ImageWords.flipVertically, systemImage: "arrow.up.and.down.righttriangle.up.righttriangle.down") {
                        add(.flip(horizontal: false))
                    }
                    Button(ImageWords.resize, systemImage: "arrow.down.right.and.arrow.up.left") { startResize() }
                }.menuItems()
            } label: { HeaderIcon(symbol: "rotate.right") }
                .accessibilityLabel(ImageWords.rotateAndFlip)
            Spacer()
            ForEach(ImageMarking.Tool.allCases) { each in
                Button { marking.choose(each) } label: { HeaderIcon(symbol: each.symbol) }
                    .accessibilityLabel(each.rawValue)
            }
            more
        }
    }

    private var more: some View { ImageMore(removeDetails: removeDetails, note: apartLine) }

    @ViewBuilder private var content: some View {
        switch phase {
        case .loading:
            ProgressView().tint(Alpine.primary).frame(maxWidth: .infinity, maxHeight: .infinity)
        case .failed(let words):
            EmptyStateView(title: words) {
                if words != ImageEditing.tooLarge && words != ImageEditing.notOpened {
                    Button(EditorWords.tryAgain) { phase = .loading; attempt += 1 }.buttonStyle(PrimaryCapsuleStyle())
                }
            }
            .frame(maxHeight: .infinity)
        case .editing:
            VStack(spacing: 0) {
                if let line = closing ? EditorWords.finishing : failure ?? (saving ? EditorWords.saving : status) {
                    note(line, failed: !closing && failure != nil)
                }
                Group {
                    if let crop { ImageCropStage(crop: crop, preview: preview, name: shown.name) } else {
                        ImageStage(marking: marking, preview: preview, previewed: previewed, layers: layers, name: shown.name, disabled: saving || frozen)
                            .onGeometryChange(for: CGSize.self) { $0.size } action: { stage = $0 }
                    }
                }
                .padding(Alpine.Space.s4)
                // Over the picture's edge, not beside it: it comes by itself, and the picture never moves under a finger. Never over a
                // crop's handles: nothing is saved from there, and it is said once the crop is closed.
                .overlay(alignment: .bottom) {
                    if crop != nil { EmptyView() } else if let accessEnded { note(accessEnded) } else if access == .uncertain { AccessUnsureNote(file: item) }
                }
            }
        }
    }

    private func note(_ text: String, failed: Bool = false) -> some View {
        Text(text)
            .font(Theme.Text.footnote)
            .foregroundStyle(failed ? Alpine.danger : Alpine.inkMuted)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, Alpine.Space.s4).padding(.vertical, Alpine.Space.s2)
            .background(Alpine.surface)
            .accessibilityAddTraits(.updatesFrequently)
    }

    /* The finished picture's pixels in one point of the screen, where a copy of a mark is set off by some. */
    private var pointUnit: Double {
        let frame = ImageStage.fitted(marking.size, in: stage)
        return frame.width > 0 ? Double(marking.size.width) / Double(frame.width) : 1
    }

    private var resizeSheet: some View {
        NavigationStack {
            Form {
                TextField(ImageWords.width, text: $resizeWidth)
                    .keyboardType(.numberPad)
                    .onChange(of: resizeWidth) { _, typed in
                        guard let size, let width = UInt32(typed), width > 0 else { return }
                        let height = String(ImageEditing.keptHeight(width: width, of: size))
                        if height != resizeHeight { resizeHeight = height }
                    }
                TextField(ImageWords.height, text: $resizeHeight)
                    .keyboardType(.numberPad)
                    .onChange(of: resizeHeight) { _, typed in
                        guard let size, let height = UInt32(typed), height > 0 else { return }
                        let width = String(ImageEditing.keptWidth(height: height, of: size))
                        if width != resizeWidth { resizeWidth = width }
                    }
            }
            .navigationTitle(ImageWords.resize)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button(EditorWords.cancel) { resizing = false } }
                ToolbarItem(placement: .confirmationAction) {
                    Button(ImageWords.resize) { applyResize() }.disabled(resizeTo == nil)
                }
            }
        }
        .presentationDetents([.medium])
    }

    /* The size typed, when it is whole pixels within the image and smaller on at least one side. */
    private var resizeTo: (width: UInt32, height: UInt32)? {
        guard let size, let width = UInt32(resizeWidth), let height = UInt32(resizeHeight),
              (1...size.width).contains(width), (1...size.height).contains(height), (width, height) != (size.width, size.height)
        else { return nil }
        return (width, height)
    }

    // MARK: Operations

    private func add(_ operation: ImageEditOp) { marking.add(operation) }

    /* Remove location and camera details: a change to save of its own, never one Undo takes back. */
    private var removeDetails: Binding<Bool> {
        Binding(get: { marking.list.removeDetails }, set: { on in
            guard marking.remove(on) else { return }
            status = nil
            revision += 1
        })
    }

    private func undo() { marking.undo() }
    private func redo() { marking.redo() }

    private func startCrop() {
        marking.choose(nil)
        crop = ImageCropping(width: marking.size.width, height: marking.size.height)
    }

    private func applyCrop() {
        if let operation = crop?.operation { add(operation) }
        crop = nil
    }

    private func startResize() {
        guard let size else { return }
        resizeWidth = String(size.width)
        resizeHeight = String(size.height)
        resizing = true
    }

    private func applyResize() {
        guard let resizeTo else { return }
        resizing = false
        add(.resize(width: resizeTo.width, height: resizeTo.height))
    }

    /* The screen's copy drawn again off the main actor; only the latest one lands. */
    /*
     * The screen's copy drawn again off the main actor. The drawing task itself is what is kept and cancelled: a newer
     * change or the editor closing stops it at its next operation (ImageEditing.preview asks between them).
     */
    private func render() {
        guard let source else { return }
        let operations = marking.list.operations
        rendering?.cancel()
        let drawing = Task.detached(priority: .userInitiated) { () -> PreviewBox in
            PreviewBox(ImageEditing.preview(source, operations: operations, cancelled: { Task.isCancelled }))
        }
        rendering = drawing
        Task {
            let drawn = await drawing.value
            guard !drawing.isCancelled, operations == marking.list.operations, let image = drawn.image else { return }
            preview = image
            previewed = operations
            layer()
        }
    }

    /*
     * The picture under and over the selected mark drawn off the main actor, once for each place in the list: whatever
     * becomes of the mark there, it is drawn between them.
     */
    private func layer() {
        let list = marking.list.operations
        guard let source, let index = marking.selected, list.indices.contains(index), layers?.holds(list, without: index) != true else { return }
        layering?.cancel()
        let drawing = Task.detached(priority: .userInitiated) { () -> LayersBox in
            LayersBox(ImageMarks.layers(source, operations: list, index: index, cancelled: { Task.isCancelled }))
        }
        layering = drawing
        Task {
            let drawn = await drawing.value
            guard !drawing.isCancelled, let made = drawn.layers else { return }
            layers = ImageLayers(made, of: list, index: index)
        }
    }

    // MARK: Loading

    private func load() async {
        // Presented again after a rebuild: the work the store held, never a fresh read that would drop the edits. Not
        // once access to the file is confirmed lost: that work is emptied and this editor ends.
        if phase == .loading, source == nil {
            var lost = false
            if let work = store.imageWork.held(key: item.ref, owner: store.vault, access: { _, work in store.imageAccess(work) },
                                               dropped: { [ref = item.ref] work in
                                                   work.box.forget()
                                                   if work.file.ref == ref { lost = true }
                                               }),
               work.box !== held {
                if case .adopt(let state) = work.restore, let data = work.box.bytes {
                    adopt(work, state, bytes: data)
                    return
                }
                store.imageWork.release(key: item.ref)
            }
            if lost {
                ending = true
                dismiss()
                return
            }
        }
        guard let token = session.take(store.vault) else { return }
        draft.opened(ends: store.vault.familyEnds)
        let vault = token.owner
        let from = target ?? item
        // Changes the app lock put away come back with the picture they were made on: nothing is asked of the server for them.
        if givenUp, await !DraftLane.read({ await vault.removePicture(of: from) }) {
            if session.live(token, current: store.vault) { phase = .failed(EditorWords.failed) }
            return
        }
        givenUp = false
        resumed = DriveStore.KeptEditor.take(&store.resumeEditor, for: item.ref, earlier: resumed)
        if let resumed { draft.resumed(resumed) }
        let looked = await DraftLane.read { await vault.keptPicture(of: from) }
        guard session.live(token, current: store.vault) else { return }
        switch looked {
        case .absent: break
        case .unavailable:
            phase = .failed(EditorWords.failed)
            return
        case .found(let work, let data):
            // It opened before: it is still there for the next try, and never given up for the file as it is now.
            guard let opened = try? await Task.detached(priority: .userInitiated, operation: { try ImageEditing.open(data) }).value else {
                if session.live(token, current: store.vault) { phase = .failed(EditorWords.failed) }
                return
            }
            guard session.live(token, current: store.vault) else { return }
            let back = resumed != nil
            begin(data, opened, file: from, at: EditDestination(of: from, parent: work.parent), kept: work)
            if !back { status = ImageWords.restored }
            return
        }
        do {
            let at = destination ?? EditDestination(of: from)
            let (_, listed) = try await vault.editTarget(from, at: at)
            guard session.live(token, current: store.vault) else { return }
            guard let file = listed else {
                phase = .failed(EditorWords.failed)
                return
            }
            if let size = file.size, size > ImageEditing.maxBytes {
                phase = .failed(ImageEditing.tooLarge)
                return
            }
            let data = try await vault.editBytes(file, limit: ImageEditing.maxBytes)
            guard session.live(token, current: store.vault) else { return }
            if UInt64(data.count) > ImageEditing.maxBytes {
                phase = .failed(ImageEditing.tooLarge)
                return
            }
            let opened: ImageEditing.Source
            do {
                opened = try await Task.detached(priority: .userInitiated) { try ImageEditing.open(data) }.value
            } catch let refused as ImageEditing.Refused {
                phase = .failed(refused.message)
                return
            }
            guard session.live(token, current: store.vault) else { return }
            begin(data, opened, file: file, at: at)
        } catch where !ErrorWords.isCancellation(error) {
            if sessionRefused(error) { return }
            if session.live(token, current: store.vault) { phase = .failed(AppUpdate.needed(error) ? AppUpdate.words : EditorWords.failed) }
        } catch {}
    }

    /* The picture is open: as the server has it, or as the lock put it away (`kept`), with its changes. */
    private func begin(_ data: Data, _ opened: ImageEditing.Source, file: Opened, at place: EditDestination?, kept: PictureWork? = nil) {
        if let at = resumed { (resumedGrant, resumed) = (at.grant, nil) }
        bytes = data
        held.bytes = data
        source = opened
        // The picture as it was is not to be seen where something on it is hidden: `render` shows it.
        preview = kept == nil ? opened.preview : nil
        previewed = []
        layers = nil
        let base = kept?.base ?? file.node.currentVersion?.id
        marking = kept.map { ImageMarking(width: opened.width, height: opened.height, kept: $0) } ?? ImageMarking(width: opened.width, height: opened.height)
        saveState = kept.map { ImageSaveState($0, width: opened.width, height: opened.height, hasLocation: opened.hasLocation) }
            ?? ImageSaveState(apart: opened.savedApart, width: opened.width, height: opened.height, hasLocation: opened.hasLocation, versionId: base)
        target = file
        read = file
        photo = kept?.photo ?? file.name
        marked = file
        destination = place
        startedFrom = base
        pictureFrom = kept == nil ? base : kept?.source
        draft = draft.reading(owned: kept != nil)
        broughtBack = kept?.changes.operations
        saveSession = SaveSession()
        status = nil
        failure = nil
        phase = .editing
        if kept != nil { render() }
    }

    // MARK: Saving

    /* What the server says of the file now (Vault.asked). A refusal of the session that asked ends that session, never one since. */
    private func ask(_ file: Opened, _ token: EditSession<Vault>.Token) -> ImageDecisions.Ask {
        { versions in
            do {
                return try await token.owner.asked(of: file, family: store.isFamily(file), versions: versions, firstName: DriveStore.firstName)
            } catch {
                if stillOn(token) { _ = sessionRefused(error) }
                throw error
            }
        }
    }

    private func save() {
        guard phase == .editing, !saving, savable, let target, let token = session.take(store.vault) else { return }
        failure = nil
        let mine = toMine
        decisions.save(over: startedFrom, mine: mine, ask: ask(target, token), go: { step in if stillOn(token) { go(step, mine: mine) } })
    }

    /* Save on top of `theirs`, after `attempt` met it: asked about again, with the edit the stale choices held. */
    private func saveOnTop(of theirs: String, after attempt: ImageDecisions.Attempt) {
        guard savable, let target, let token = session.take(store.vault) else { return settled() }
        decisions.saveOnTop(of: theirs, after: attempt, ask: ask(target, token), go: { step in if stillOn(token) { go(step) } })
    }

    private func go(_ step: ImageDecisions.Step, mine: Bool = false) {
        switch step {
        case .version(let theirs): begin { await saveVersion(onTopOf: theirs) }
        case .newFile(let mark): begin { await saveNewFile(mark: mark, mine: mine) }
        case .ask(let question):
            asking = question
            choosingSave = true
        case .confirm(let question): begin { await replace(question) }
        }
    }

    /* Save as a copy after a stale answer: the plan's marked name for a redaction or a location, the file's own otherwise. */
    private func copyMark(_ attempt: ImageDecisions.Attempt) -> EditedMark {
        switch attempt {
        case .version: .none
        case .newFile(let mark): mark
        case .replace(let reason): ImageEditing.mark(reason)
        }
    }

    /* The answers to a save that found a newer version, or the file gone. `mine` is settled as the buttons show. */
    @ViewBuilder private func staleButtons(_ choice: Stale, mine: Bool) -> some View {
        // On top of theirs only where this person can still change the file.
        if let current = choice.currentVersionId, !mine {
            Button(EditorWords.onTop) {
                stale = nil
                saveOnTop(of: current, after: choice.attempt)
            }
        }
        Button(mine ? EditorWords.toMine : EditorWords.copy) { copyInstead(choice, mine: mine) }
        if choice.currentVersionId != nil {
            Button(EditorWords.theirs, role: .destructive) { choosingStale = false; confirmTheirs = true }
        }
        Button(EditorWords.cancel, role: .cancel) { stale = nil; marking.answered() }
    }

    private func copyInstead(_ choice: Stale, mine: Bool) {
        stale = nil
        begin { await saveNewFile(mark: copyMark(choice.attempt), mine: mine) }
    }

    private func begin(_ job: @escaping @MainActor () async -> Void) {
        work?.cancel()
        work = Task { await job() }
    }

    /* Why nothing saves any more: the share ended, or lets this person only view (DriveStore.imageAccess). */
    private var access: EditAccess { heldWork().map { store.imageAccess($0) } ?? .allowed }
    private var accessEnded: String? { EditorWords.ended(access, name: shown.name) }

    /* Save makes a new file at the top of the person's own files, as the text editor's does then. */
    private var toMine: Bool { refused || accessEnded != nil }
    /* Access that can't be confirmed now stops every save, as in the text editor; the changes stay. */
    private var savable: Bool { access == .allowed || toMine }
    private var saveWord: String { toMine ? EditorWords.toMine : EditorWords.save }

    private func stillOn(_ token: EditSession<Vault>.Token) -> Bool { session.live(token, current: store.vault) }

    /* The same for a save on its way, asked again before its bytes go and before the version is made: and the file may still be changed. */
    private func goes(_ token: EditSession<Vault>.Token, mine: Bool = false) -> Bool {
        stillOn(token) && (mine || heldWork().map { store.imageAccess($0, saving: true) == .allowed } ?? true)
    }

    private func sessionRefused(_ error: Error) -> Bool {
        let refusal: Error? = endsSession(error) ? error : (error as? SaveRunStopped)?.sessionRefusal
        guard let refusal else { return false }
        store.report(refusal)
        return true
    }

    private func failed(_ error: Error, _ token: EditSession<Vault>.Token) {
        if ErrorWords.isCancellation(error) || error is CancellationError || error is RoomWaitEnded { return }
        if sessionRefused(error) { return }
        guard stillOn(token) else { return }
        // While access can't be confirmed the notice says why nothing was saved.
        failure = access == .uncertain ? nil : (error as? ToolFailed)?.message ?? EditorWords.saveFailure(error)
    }

    /*
     * Starts a save: the session's token, the source and the edit the save's question described (frozen when it
     * opened; a save asked for without one freezes the edit now). Nothing changes the list until `settled`. No save starts while access
     * to the file can't be confirmed, whatever was asked and answered before; `mine`: one into the person's own files does.
     */
    private func starting(mine: Bool = false) -> (EditSession<Vault>.Token, Data, ImageEdit, Opened)? {
        guard !saving, savable || mine, let token = session.take(store.vault), let bytes, let target else {
            settled()
            return nil
        }
        saving = true
        roomPause = RoomPause()
        failure = nil
        status = nil
        return (token, bytes, marking.ask(), target)
    }

    /* A save ended: the list may change again, unless the stale choices about it are up (they save the same list). */
    private func settled() {
        saving = false
        if !choosingStale { marking.answered() }
        // A lock that waited for this goes on.
        Task { await AppLock.shared.settle() }
    }

    private func saveVersion(onTopOf: String? = nil) async {
        guard let (token, bytes, edit, file) = starting() else { return }
        defer { settled() }
        let vault = token.owner
        do {
            let rendered = try await ImageSave.rendered(bytes, edit, name: file.name)
            defer { rendered.release() }
            guard stillOn(token) else { return }
            let found = try await vault.editTargetIfThere(file, at: destination)
            guard stillOn(token) else { return }
            refused = found == nil
            guard let (folder, now) = found, let listed = now else { return showStale(nil, .version) }
            let from = onTopOf ?? startedFrom
            let (using, send) = saveSession.save(from: from, at: Date())
            let saved = try await ImageSave.version(rendered.edited, of: listed, in: folder, startedFrom: from, start: TextSave.runs(vault, room: roomPause),
                                                    session: send, stillOn: { @MainActor in goes(token) })
            guard stillOn(token) else { return }
            switch saved {
            case .stale(let current): showStale(current, .version)
            case .saved(let landed, let versionId):
                landedVersion(landed, versionId: versionId, session: using, edit: edit, .version)
                status = EditorWords.saved
                if let parent = landed.node.parentId { await store.refresh(folder: parent) }
            }
        } catch {
            failed(error, token)
        }
    }

    /* A new file beside the file: a HEIC's JPEG, a motion photo's picture, a redacted or location-free copy, or a copy after a stale answer.
     * `mine`: into the person's own files instead. Settled by the button pressed, whatever is found out while it saves. */
    private func saveNewFile(mark: EditedMark, mine: Bool) async {
        guard let source, let from = read else { return settled() }
        guard let (token, bytes, edit, file) = starting(mine: mine) else { return }
        defer { settled() }
        let vault = token.owner
        do {
            let rendered = try await ImageSave.rendered(bytes, edit, name: file.name)
            defer { rendered.release() }
            guard stillOn(token) else { return }
            let found = mine ? try await vault.myFiles() : try await vault.editTargetIfThere(file, at: destination)?.folder
            guard stillOn(token) else { return }
            guard let folder = found else {
                refused = true
                return showStale(nil, .newFile(mark))
            }
            let sources = try await vault.copySources(of: from, named: file, contentKnown: !contentUnknown)
            guard stillOn(token) else { return }
            let name = ImageEditing.copyName(photo: photo ?? file.name, target: file.name, kind: source.kind, mark: mark, first: saveState.apart)
            let made = try await ImageSave.file(rendered.edited, named: name, in: folder, sources: sources, start: TextSave.runs(vault, room: roomPause),
                                                stillOn: { @MainActor in goes(token, mine: mine) })
            guard stillOn(token) else { return }
            status = EditorWords.savedCopy(made.file.name)
            // From here the editor writes the new file, once it is found where it was saved with the version it
            // published. One that can't be found stays unsaved here: the next save asks again, never writing a
            // version of the original.
            let place = mine ? EditDestination(in: folder) : destination
            if place?.holds(made.file) == true, let versionId = made.versionId {
                // Its place, its right to write and its file move on together.
                (destination, refused) = (place, false)
                read = TextEditing.signedAs(from, made: made.file, versionId: versionId, at: place)
                marked = ImageEditing.marked(marked ?? shown, after: made.file, versionId: versionId, at: destination)
                heldWork()?.moved(to: made.file, grant: store.editGrant(for: made.file))
                target = made.file
                startedFrom = versionId
                if read?.ref == made.file.ref { pictureFrom = versionId }
                dropKept(of: file)
                saveSession = SaveSession()
                saveState.landed(edit, as: versionId, .newFile)
                revision += 1
            }
            await store.refresh(folder: folder.id)
        } catch {
            failed(error, token)
        }
    }

    /* Replace and delete: the confirmation first, then a new version, then every earlier version deleted. */
    private func replace(_ question: ImageDecisions.Question) async {
        guard let (token, bytes, edit, file) = starting() else { return }
        defer { settled() }
        let vault = token.owner
        do {
            let found = try await vault.editTargetIfThere(file, at: destination)
            guard stillOn(token) else { return }
            refused = found == nil
            guard let (folder, now) = found, let listed = now else { return showStale(nil, .replace(question.reason)) }
            let from = question.onTopOf ?? startedFrom
            let (using, send) = saveSession.save(from: from, at: Date())
            let name = file.name
            // Through the vault, as the Versions screen deletes (its family guard, and `goes`, before the request), only while
            // this save's version is current.
            let (saved, purge) = try await ImageSave.replace(
                { try await ImageSave.rendered(bytes, edit, name: name) },
                of: listed, in: folder, startedFrom: from, start: TextSave.runs(vault, room: roomPause), session: send,
                confirm: { @MainActor in await confirm(question) && savable }, history: .vault(vault, file: listed),
                asked: question.changes,
                stillOn: { @MainActor in goes(token) })
            guard stillOn(token) else { return }
            switch saved {
            case .stale(let current): showStale(current, .replace(question.reason))
            case .saved(let landed, let versionId):
                landedVersion(landed, versionId: versionId, session: using, edit: edit, .replaced(purge))
                status = ImageEditing.saved(purge)
                // The upload is saved whatever the purge did; an earlier version left is said in an alert the person
                // acknowledges, and the editor doesn't close before that.
                if saveState.owesPurgeNotice { purgeNotice = true }
                if let parent = landed.node.parentId { await store.refresh(folder: parent) }
            }
        } catch {
            failed(error, token)
        }
    }

    private func landedVersion(_ landed: Opened, versionId: String?, session using: SaveSession, edit: ImageEdit, _ how: ImageSaveState.Landed) {
        // The header moves to the row only when it lists the version this save published.
        marked = ImageEditing.marked(marked ?? shown, after: landed, versionId: versionId, at: destination)
        if destination?.holds(landed) == true {
            target = landed
            startedFrom = versionId
            saveSession = using.saved(versionId, at: Date())
            dropKept(of: landed)
            onSaved(landed)
        }
        saveState.landed(edit, as: versionId, how)
        revision += 1
    }

    private func showStale(_ current: String?, _ attempt: ImageDecisions.Attempt) {
        stale = Stale(currentVersionId: current, attempt: attempt)
        choosingStale = true
    }

    /* "Delete the original for good?", answered by its buttons (or no, if the screen goes). */
    private func confirm(_ question: ImageDecisions.Question) async -> Bool {
        answer(false)
        return await withCheckedContinuation { continuation in
            confirmAnswer = continuation
            confirming = question
            confirmingShown = true
        }
    }

    private func answer(_ yes: Bool) {
        let waiting = confirmAnswer
        confirmAnswer = nil
        confirming = nil
        waiting?.resume(returning: yes)
    }

    /* Their version opens instead: this edit's operations are discarded. */
    private func openTheirs() {
        session.reopened()
        work?.cancel()
        givenUp = true
        forget()
        phase = .loading
        attempt += 1
    }

    // MARK: Closing

    /* A save on its way is waited for, but not for room, which may be hours; one still asking who can open the file is let go of (`closeStep`). */
    private func requestClose() {
        if saving { closing = true; roomPause.end() } else { closeStep() }
    }

    /* A close: an unfinished purge acknowledged first (OK, then on), unsaved changes asked about, else closed. */
    private func closeStep() {
        switch decisions.close() {
        case .acknowledgePurge:
            closeAfterNotice = true
            purgeNotice = true
        case .askDiscard: confirmLeave = true
        case .close: close()
        }
    }

    private func close() {
        ending = true
        store.resumeEditor = nil
        dropKept(of: target ?? item)
        decisions.letGo()
        store.imageWork.release(key: item.ref)
        session.close()
        work?.cancel()
        answer(false)
        forget()
        dismiss()
    }

    /*
     * The changes and the picture they are made on are on the disk, sealed; false when they couldn't be put there, while a save is on its
     * way, and where the file may not open again to give them back: HushOS stays covered then and keeps them.
     */
    private func keepNow() async -> Bool {
        let file = target ?? item
        // Back from a lock and still being read: as it was then.
        if let at = resumed ?? store.resumeEditor, at.image, at.ref == file.ref { store.keptAtLock = at; return true }
        store.keptAtLock = .init(ref: file.ref, image: true, unsaved: edited, offered: false, grant: heldWork()?.grant ?? store.editGrant(for: file) ?? resumedGrant,
                                 ends: draft.ends ?? store.vault.familyEnds.count)
        guard !busy else { return false }
        switch saveState.atLock(marking.edit) {
        case .stay: return false
        case .clear:
            // Undone: what an earlier lock put away goes first, or it would come back.
            return await dropKept(of: file).value
        case .keep: break
        }
        guard !toMine, let bytes, let startedFrom else { return false }
        let kept = saveState.kept(marking.edit, over: startedFrom, source: pictureFrom, in: destination, photo: photo ?? file.name)
        let vault = store.vault, asked = draft.generation
        return await draft.keep { await vault.keepPicture(kept, of: bytes, for: file, asked: asked) }.value
    }

    /* What a lock put away of it goes: saved, given up, or undone. */
    @discardableResult private func dropKept(of file: Opened) -> Task<Bool, Never> {
        let vault = store.vault
        return draft.drop { await vault.removePicture(of: file) }
    }

    private func end() {
        ending = true
        decisions.letGo()
        store.imageWork.release(key: item.ref)
        session.close()
        work?.cancel()
        answer(false)
        forget()
        dismiss()
    }

    // MARK: Kept across a rebuild

    /* What changes the state the store keeps for this editor. */
    private var remembered: String {
        "\(phase)|\(revision)|\(target?.id ?? "")|\(target?.node.currentVersion?.id ?? "")|\(startedFrom ?? "")|\(status ?? "")|\(confirmLeave)|\(marking.tool?.rawValue ?? "")|\(marking.selected ?? -1)|\(marking.typedText)|\(marking.typing == nil)"
    }

    /* This editor's work as the store holds it (the same bytes), if it does. */
    private func heldWork() -> ImageEditorWork? {
        store.imageWork.held(key: item.ref, owner: store.vault).flatMap { $0.box === held ? $0 : nil }
    }

    /* The editor's state, held by the store with its bytes (DriveStore.imageWork), for the editor presented again. */
    private func remember() {
        guard !ending, phase == .editing, let source, let target, let destination else { return }
        let state = ImageEditorState(source: source, marks: marking.saved, saveState: saveState, target: target,
                                     startedFrom: startedFrom, saveSession: saveSession, destination: destination, read: read, photo: photo,
                                     status: status, askingLeave: confirmLeave, unsaved: edited, pictureFrom: pictureFrom, draft: draft, resumedGrant: resumedGrant)
        let work = heldWork() ?? ImageEditorWork(file: item, box: held, grant: store.editGrant(for: item) ?? resumedGrant, ends: draft.ends ?? 0)
        work.remember(state)
        store.imageWork.hold(work, key: item.ref, owner: store.vault)
        // Its family may have ended while the picture was read, with nothing held here to close.
        store.checkEditorWork()
    }

    /* Presented again after a rebuild: the same bytes and the edit as it was. */
    private func adopt(_ work: ImageEditorWork, _ state: ImageEditorState, bytes data: Data) {
        held = work.box
        bytes = data
        source = state.source
        previewed = []
        marking = ImageMarking(width: state.source.width, height: state.source.height, from: state.marks)
        preview = marking.list.operations.isEmpty ? state.source.preview : nil
        (pictureFrom, draft, resumedGrant) = (state.pictureFrom, state.draft, state.resumedGrant)
        saveState = state.saveState
        target = state.target
        startedFrom = state.startedFrom
        saveSession = state.saveSession
        destination = state.destination
        read = state.read
        photo = state.photo
        status = state.status
        phase = .editing
        store.imageWork.hold(work, key: item.ref, owner: store.vault)
        render()
        // "Discard your changes?" was open when the screens went, or a link still waits on it: asked again.
        // An unfinished purge not yet acknowledged is said again first.
        if state.saveState.owesPurgeNotice {
            closeAfterNotice = state.askingLeave || store.editorHoldsSomething
            purgeNotice = true
        } else if state.askingLeave || store.editorHoldsSomething { confirmLeave = true }
    }

    /* The source's bytes and everything drawn from them let go. */
    private func forget() {
        rendering?.cancel()
        held.forget()
        bytes = nil
        source = nil
        layering?.cancel()
        preview = nil
        previewed = []
        layers = nil
        marking = ImageMarking(width: 1, height: 1)
    }
}

/*
 * The editor's overflow, last in the tool bar (beside Save it would leave the file's name no room): Remove location and
 * camera details, its check the one place that shows it is on, and, for a HEIC or a motion photo, what Save makes, which the
 * line after the save says again by name.
 */
private struct ImageMore: View {
    @Binding var removeDetails: Bool
    let note: String?

    var body: some View {
        Menu {
            Group {
                Section {
                    Toggle(ImageEditing.removeDetails, systemImage: "location.slash", isOn: $removeDetails)
                } header: {
                    if let note { Text(note) }
                }
            }.menuItems()
        } label: { HeaderIcon(symbol: "ellipsis") }
            .accessibilityLabel(ImageWords.more)
    }
}

/* The source's bytes, held by reference so the store's parked work keeps the same copy (never a file, never a cache). */
@MainActor final class ImageHeld {
    var bytes: Data?
    func forget() { bytes = nil }
}

/* What the image editor had when its screen was torn down without a close. */
struct ImageEditorState {
    let source: ImageEditing.Source
    /* The operations with Undo, the selected mark and a text being typed: in memory only, as the bytes are. */
    let marks: ImageMarking.Saved
    let saveState: ImageSaveState
    let target: Opened
    let startedFrom: String?
    let saveSession: SaveSession
    let destination: EditDestination
    let read: Opened?
    let photo: String?
    let status: String?
    let askingLeave: Bool
    /* An edit no save has yet. */
    let unsaved: Bool
    let pictureFrom: String?
    let draft: KeptPicture
    let resumedGrant: String?
}

typealias ImageEditorWork = ParkedEdit<ImageHeld, ImageEditorState>

/* A drawn copy handed across actors. */
private struct PreviewBox: @unchecked Sendable {
    let image: CGImage?
    init(_ image: CGImage?) { self.image = image }
}

private struct LayersBox: @unchecked Sendable {
    let layers: ImageMarks.Layers?
    init(_ layers: ImageMarks.Layers?) { self.layers = layers }
}

extension ImageMarking.Tool {
    var symbol: String {
        switch self {
        case .redact: "rectangle.fill"
        case .arrow: "arrow.up.right"
        case .box: "rectangle"
        case .highlighter: "highlighter"
        case .text: "textformat"
        }
    }
}

/* The image editor's words, the web's. */
enum ImageWords {
    static let restored = "Your unsaved changes are back."
    static let crop = "Crop"
    static let cropBox = "Crop box"
    static let ratio = "Ratio"
    static let swapRatio = "Swap width and height"
    static let apply = "Apply"
    static let rotateAndFlip = "Rotate and flip"
    static let rotateLeft = "Rotate left"
    static let rotateRight = "Rotate right"
    static let flipHorizontally = "Flip horizontally"
    static let flipVertically = "Flip vertically"
    static let resize = "Resize"
    static let width = "Width"
    static let height = "Height"
    static let allTools = "All tools"
    static let colour = "Colour"
    static let customColour = "Custom colour"
    static let thickness = "Thickness"
    static let size = "Size"
    static let more = "More"
    static let editText = "Edit text"
    static let duplicate = "Duplicate"
    static let front = "Bring to front"
    static let forward = "Bring forward"
    static let backward = "Send backward"
    static let back = "Send to back"
    static let delete = "Delete"
    static let rotate = "Rotate"
    static let moveUp = "Move up"
    static let moveDown = "Move down"
    static let moveLeft = "Move left"
    static let moveRight = "Move right"
    static let text = "Text"
    static let done = "Done"
    static let undo = "Undo"
    static let ok = "OK"
    static let redo = "Redo"
}

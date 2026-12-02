import HushOSCore
import HushOSKit
import SwiftUI

/*
 * The image editor (editing milestone 3; docs/editing-design.md section 2, "Images"; the web's image
 * editor): the file's current version read into memory, shown upright and downscaled, and every gesture
 * recorded as an operation on the full-size image (ImageEditing, HushOSKit). Save draws the operations at
 * full resolution in a tool run and saves through the save path: a new version in the text editor's
 * session, a HEIC as a new JPEG beside it, and a redaction (or a shared photo's location) asked about
 * first: a new file beside it, or replace and delete the original's history after a confirmation. No
 * drafts: leaving with changes asks "Discard your changes?".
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

    enum Tool: String, CaseIterable, Identifiable {
        case redact = "Redact", arrow = "Arrow", box = "Box", highlighter = "Highlighter", text = "Text"
        var id: String { rawValue }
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

    private struct Stale: Identifiable, Equatable {
        let currentVersionId: String?
        let attempt: ImageDecisions.Attempt
        var id: String { currentVersionId ?? "gone" }
    }

    private static let space = "image-editor-canvas"

    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.horizontalSizeClass) private var width
    private var crowded: Bool { typeSize > .large && width == .compact }
    @State private var phase = Phase.loading
    @State private var attempt = 0
    /* The source's bytes, in memory only (never a file, never a cache), and what was opened from them. */
    @State private var bytes: Data?
    @State private var source: ImageEditing.Source?
    /*
     * The operations, what Undo took back and Remove location and camera details (ImageEditList): frozen while a question
     * about them is open or their save is on its way, so the save renders exactly the edit the question described.
     */
    private var list: ImageEditList { get { decisions.list } nonmutating set { decisions.list = newValue } }
    private var operations: [ImageEditOp] { list.operations }
    private var undone: [ImageEditOp] { list.undone }
    /* "Saved. An earlier version couldn’t be deleted…" is up, and whether a close waits on its OK. */
    @State private var purgeNotice = false
    @State private var purgeNoticeWords = ImageEditing.savedNotPurged
    @State private var closeAfterNotice = false
    /*
     * The session's saves: the edit as last opened or saved (anything else is a change), whether a location is left to ask
     * about, and whether a HEIC is still written to (ImageSaveState).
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
    @State private var preview: CGImage?
    @State private var rendering: Task<PreviewBox, Never>?

    @State private var tool: Tool?
    private var colour: EditColour { tool.flatMap { colours[$0] } ?? .red }
    private var colourChoice: Binding<EditColour> {
        Binding(get: { colour }, set: { picked in if let tool { colours[tool] = picked } })
    }
    /* Each tool's colour, its default until changed: arrow, box and text red, the highlighter yellow. */
    @State private var colours: [Tool: EditColour] = [.highlighter: .yellow]
    @State private var redactColour = EditColour.black
    /* The tool's size at full resolution, set from the image's shorter side when the tool was picked. */
    @State private var stroke: UInt32 = 2
    /* A drag on its way, in full-resolution pixels of the image as it is now. */
    @State private var dragging: [CGPoint] = []
    @State private var textAt: CGPoint?
    @State private var askingText = false
    @State private var typed = ""

    @State private var cropping = false
    @State private var crop = CGRect(x: 0, y: 0, width: 1, height: 1)
    @State private var ratio = ImageEditing.CropRatio.free
    @State private var cropStart: CGRect?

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
    /* The row the bytes were read from: a new file is signed as it is. */
    @State private var read: Opened?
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
    @State private var work: Task<Void, Never>?
    @State private var session = EditSession<Vault>()

    private var shown: Opened { target ?? item }
    private var edited: Bool { saveState.changed(list.edit) }
    private var size: (width: UInt32, height: UInt32)? { source.flatMap { ImageEditing.size($0, operations: operations) } }
    private var heic: Bool { saveState.writingHeic }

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
        .onChange(of: operations) { _, _ in render() }
        .onChange(of: tool) { _, picked in pickSize(picked) }
        // Another session (a sign-out and in, another account): this image was the last one's.
        .onChange(of: ObjectIdentifier(store.vault)) { _, _ in end() }
        .onChange(of: leaveAsked) { _, _ in requestClose() }
        .onChange(of: saving) { _, now in
            guard !now, closing else { return }
            closing = false
            guard failure == nil, stale == nil else { return onStay() }
            closeStep()
        }
        // Taken out of reach while on screen (a family removed, the share revoked): the editor ends, its work gone.
        .onChange(of: store.imageEditorAccessEnded) { _, _ in end() }
        // What the editor holds, kept current in the store (DriveStore.imageWork), so a rebuild of the screens (an
        // unfold, a resize) loses none of it.
        .onChange(of: remembered) { _, _ in remember() }
        // The header's row keeps its own family verdict, judged again whenever its family's trust dropped it.
        .onChange(of: heldKey, initial: true) { _, _ in store.holdForEditor(marked ?? shown) }
        .task(id: "\(heldKey)-\(unjudged)") { if unjudged { await store.judgeFamilyItems([marked ?? shown]) } }
        .onAppear { store.editorOpen = true }
        .onDisappear {
            // A save on its way belongs to this screen's session: it stops with it, nothing published.
            session.close()
            decisions.letGo()
            work?.cancel()
            rendering?.cancel()
            answer(false)
            // Torn down without a close (an unfold): the work waits for this editor presented again, and nothing it held
            // goes on; a link waiting on Discard or Keep editing is still waiting, and the restored editor asks again.
            if !ending, phase == .editing, heldWork() != nil {
                remember()
                store.imageWork.park(key: item.ref)
                return
            }
            store.imageWork.release(key: item.ref)
            forget()
            store.holdForEditor(nil)
            store.editorClosed()
        }
        .confirmationDialog(asking.map { ImageEditing.askTitle($0.reason) } ?? "", isPresented: $choosingSave, titleVisibility: .visible,
                            presenting: asking) { question in
            Button(ImageEditing.saveNewFile) { asking = nil; begin { await saveNewFile(mark: ImageEditing.mark(question.reason)) } }
            Button(ImageEditing.replaceAndDelete, role: .destructive) { asking = nil; begin { await replace(question) } }
            Button(EditorWords.cancel, role: .cancel) { asking = nil; list.answered() }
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
            if let current = choice.currentVersionId {
                Button(EditorWords.onTop) {
                    stale = nil
                    saveOnTop(of: current, after: choice.attempt)
                }
                Button(EditorWords.copy) { stale = nil; begin { await saveNewFile(mark: copyMark(choice.attempt)) } }
                Button(EditorWords.theirs, role: .destructive) { choosingStale = false; confirmTheirs = true }
            } else {
                Button(EditorWords.copy) { stale = nil; begin { await saveNewFile(mark: copyMark(choice.attempt)) } }
            }
            Button(EditorWords.cancel, role: .cancel) { stale = nil; list.answered() }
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
        .alert(purgeNoticeWords, isPresented: $purgeNotice) {
            Button(ImageWords.ok) {
                saveState.acknowledged()
                revision += 1
                if closeAfterNotice {
                    closeAfterNotice = false
                    closeStep()
                }
            }
        }
        .alert(ImageWords.text, isPresented: $askingText) {
            TextField(ImageWords.text, text: $typed)
            Button(EditorWords.cancel, role: .cancel) { textAt = nil }
            Button(ImageWords.add) { addText() }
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
     * The verdict on the version read (the viewer's marks), on a line of its own under the bar: between the bar's buttons it
     * was cut, and "Added… erified" reads as verified. It is of the row it was read from, moved on only by a save whose row
     * lists the version it published: an Unverified or unchecked image stays marked while it is edited and signed again.
     */
    private var verdict: some View {
        verdict(marked ?? shown).frame(maxWidth: .infinity).padding(.horizontal, Alpine.Space.s4).background(Alpine.ground)
    }

    @ViewBuilder private func verdict(_ row: Opened) -> some View {
        if let provenance = store.provenance(of: row) {
            UnverifiedMark(provenance: provenance).frame(minHeight: 16)
        } else if let saved = store.savedCopy(of: row) {
            Text(saved.line).font(.caption).foregroundStyle(Alpine.inkMuted).multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
        } else if let seen = store.seenBy(of: row) {
            // "Not verified" whole on one line, however long the name before it.
            Text("Added by \(seen.shown) · Not\u{a0}verified").font(.caption).foregroundStyle(Alpine.inkMuted).multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
        }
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
                    .disabled(operations.isEmpty || saving || cropping || list.frozen)
                Button { redo() } label: { HeaderIcon(symbol: "arrow.uturn.forward") }
                    .accessibilityLabel(ImageWords.redo)
                    .disabled(undone.isEmpty || saving || cropping || list.frozen)
            }
            ToolbarItem(placement: .confirmationAction) {
                Button { save() } label: {
                    if busy { ProgressView() } else { HeaderWord(text: EditorWords.save) }
                }
                .disabled(!edited || busy || cropping)
                .accessibilityLabel(busy ? EditorWords.saving : EditorWords.save)
            }
            ToolbarItemGroup(placement: .bottomBar) { cropping ? AnyView(cropBar) : AnyView(toolBar.disabled(list.frozen)) }
        }
    }

    private var toolBar: some View {
        HStack {
            Button { startCrop() } label: { HeaderIcon(symbol: "crop") }
                .accessibilityLabel(ImageWords.crop)
            Menu {
                Button(ImageWords.rotateLeft, systemImage: "rotate.left") { add(.rotate(turns: 3)) }
                Button(ImageWords.rotateRight, systemImage: "rotate.right") { add(.rotate(turns: 1)) }
                Button(ImageWords.flipHorizontally, systemImage: "arrow.left.and.right.righttriangle.left.righttriangle.right") {
                    add(.flip(horizontal: true))
                }
                Button(ImageWords.flipVertically, systemImage: "arrow.up.and.down.righttriangle.up.righttriangle.down") {
                    add(.flip(horizontal: false))
                }
                Button(ImageWords.resize, systemImage: "arrow.down.right.and.arrow.up.left") { startResize() }
            } label: { HeaderIcon(symbol: "rotate.right") }
                .accessibilityLabel(ImageWords.rotateAndFlip)
            Spacer()
            Menu {
                Picker(ImageWords.tool, selection: $tool) {
                    Text(ImageWords.noTool).tag(Tool?.none)
                    ForEach(Tool.allCases) { each in Label(each.rawValue, systemImage: each.symbol).tag(Tool?.some(each)) }
                }
            } label: { HeaderIcon(symbol: tool?.symbol ?? "pencil.tip.crop.circle") }
                .accessibilityLabel(tool.map { "\(ImageWords.tool): \($0.rawValue)" } ?? ImageWords.tool)
            Menu {
                if tool == .redact {
                    Picker(ImageWords.colour, selection: $redactColour) {
                        Text(ImageWords.black).tag(EditColour.black)
                        Text(ImageWords.white).tag(EditColour.white)
                    }
                } else {
                    Picker(ImageWords.colour, selection: colourChoice) {
                        ForEach(ImageWords.colours, id: \.1) { name, value in Text(name).tag(value) }
                    }
                }
            } label: {
                Image(systemName: "circle.fill").foregroundStyle(swatch(tool == .redact ? redactColour : colour))
            }
            .accessibilityLabel(ImageWords.colour)
            .disabled(tool == nil)
            ImageMore(removeDetails: removeDetails, heic: heic, motion: saveState.motion).disabled(saving)
        }
    }

    private var cropBar: some View {
        HStack {
            Menu {
                Picker(ImageWords.ratio, selection: $ratio) {
                    ForEach(ImageEditing.CropRatio.allCases) { each in Text(each.rawValue).tag(each) }
                }
            } label: { HeaderWord(text: ratio.rawValue) }
                .accessibilityLabel(ImageWords.ratio)
            Spacer()
            Button(EditorWords.cancel) { cropping = false }
            Button(ImageWords.apply) { applyCrop() }.fontWeight(.semibold)
        }
        .onChange(of: ratio) { _, picked in fitCrop(picked) }
    }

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
                canvas.padding(Alpine.Space.s4)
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

    /* The image fitted to the room, with the gestures over it. */
    private var canvas: some View {
        GeometryReader { geometry in
            let frame = fitted(in: geometry.size)
            ZStack(alignment: .topLeading) {
                if let preview {
                    Image(decorative: preview, scale: 1)
                        .resizable()
                        .interpolation(.high)
                        .frame(width: frame.width, height: frame.height)
                        .offset(x: frame.minX, y: frame.minY)
                        .accessibilityLabel(shown.name)
                }
                if cropping {
                    cropOverlay(frame)
                } else {
                    drawing(frame)
                    Color.clear
                        .frame(width: frame.width, height: frame.height)
                        .contentShape(Rectangle())
                        .offset(x: frame.minX, y: frame.minY)
                        .gesture(drawGesture(frame), including: tool == nil || tool == .text || saving ? .none : .all)
                        .onTapGesture(coordinateSpace: .named(Self.space)) { at in
                            guard tool == .text, !saving else { return }
                            textAt = full(at, in: frame)
                            typed = ""
                            askingText = true
                        }
                }
            }
            .frame(width: geometry.size.width, height: geometry.size.height, alignment: .topLeading)
            .coordinateSpace(.named(Self.space))
            .clipped()
        }
    }

    /* Where the image sits in `room`, its proportions kept. */
    private func fitted(in room: CGSize) -> CGRect {
        guard let size, size.width > 0, size.height > 0, room.width > 0, room.height > 0 else { return .zero }
        let scale = min(room.width / CGFloat(size.width), room.height / CGFloat(size.height))
        let w = CGFloat(size.width) * scale, h = CGFloat(size.height) * scale
        return CGRect(x: (room.width - w) / 2, y: (room.height - h) / 2, width: w, height: h)
    }

    /* A point on screen (in the image's frame, from its top-left) as a full-resolution pixel of the image as it is now. */
    private func full(_ point: CGPoint, in frame: CGRect) -> CGPoint {
        guard let size, frame.width > 0, frame.height > 0 else { return .zero }
        return CGPoint(x: (point.x - frame.minX) / frame.width * CGFloat(size.width), y: (point.y - frame.minY) / frame.height * CGFloat(size.height))
    }

    private func onScreen(_ point: CGPoint, in frame: CGRect) -> CGPoint {
        guard let size, size.width > 0, size.height > 0 else { return .zero }
        return CGPoint(x: frame.minX + point.x / CGFloat(size.width) * frame.width, y: frame.minY + point.y / CGFloat(size.height) * frame.height)
    }

    private func drawGesture(_ frame: CGRect) -> some Gesture {
        // In the canvas's space, where `frame` is measured: a gesture's own space would already carry the image's offset.
        DragGesture(minimumDistance: 2, coordinateSpace: .named(Self.space))
            .onChanged { value in
                let at = full(value.location, in: frame)
                if dragging.isEmpty { dragging = [full(value.startLocation, in: frame)] }
                if tool == .highlighter {
                    if dragging.count < ImageEditing.maxPoints, dragging.last.map({ hypot($0.x - at.x, $0.y - at.y) >= 1 }) ?? true {
                        dragging.append(at)
                    }
                } else {
                    dragging = [dragging[0], at]
                }
            }
            .onEnded { _ in finishDrag() }
    }

    /* What is being drawn, before it is recorded. */
    @ViewBuilder private func drawing(_ frame: CGRect) -> some View {
        if let first = dragging.first, let tool, let size {
            let scale = frame.width / CGFloat(max(1, size.width))
            let points = dragging.map { onScreen($0, in: frame) }
            let last = points.last ?? onScreen(first, in: frame)
            let start = points[0]
            switch tool {
            case .redact:
                Path(CGRect(x: min(start.x, last.x), y: min(start.y, last.y), width: abs(last.x - start.x), height: abs(last.y - start.y)))
                    .fill(swatch(redactColour))
            case .box:
                Path(CGRect(x: min(start.x, last.x), y: min(start.y, last.y), width: abs(last.x - start.x), height: abs(last.y - start.y)))
                    .stroke(swatch(colour), lineWidth: CGFloat(stroke) * scale)
            case .arrow:
                Path { path in
                    path.move(to: start)
                    path.addLine(to: last)
                }
                .stroke(swatch(colour), style: StrokeStyle(lineWidth: CGFloat(stroke) * scale, lineCap: .round))
            case .highlighter:
                Path { path in path.addLines(points) }
                    .stroke(swatch(colour).opacity(ImageEditing.highlightAlpha),
                            style: StrokeStyle(lineWidth: CGFloat(stroke) * scale, lineCap: .round, lineJoin: .round))
            case .text:
                EmptyView()
            }
        }
    }

    /* The crop box over the image, with a handle at each corner and the box moved by a drag inside it. */
    private func cropOverlay(_ frame: CGRect) -> some View {
        let box = CGRect(x: frame.minX + crop.minX * frame.width, y: frame.minY + crop.minY * frame.height,
                         width: crop.width * frame.width, height: crop.height * frame.height)
        return ZStack(alignment: .topLeading) {
            Path { path in
                path.addRect(frame)
                path.addRect(box)
            }
            .fill(Color.black.opacity(0.5), style: FillStyle(eoFill: true))
            .allowsHitTesting(false)
            Rectangle()
                .strokeBorder(Color.white, lineWidth: 2)
                .frame(width: box.width, height: box.height)
                .contentShape(Rectangle())
                .offset(x: box.minX, y: box.minY)
                .gesture(DragGesture(coordinateSpace: .named(Self.space)).onChanged { value in moveCrop(by: value.translation, frame: frame) }
                    .onEnded { _ in cropStart = nil })
                .accessibilityLabel(ImageWords.cropBox)
            ForEach(0..<4, id: \.self) { corner in
                let x = corner % 2 == 0 ? box.minX : box.maxX, y = corner < 2 ? box.minY : box.maxY
                Circle()
                    .fill(Color.white)
                    .frame(width: 22, height: 22)
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
                    .offset(x: x - 22, y: y - 22)
                    .gesture(DragGesture(coordinateSpace: .named(Self.space)).onChanged { value in dragCorner(corner, by: value.translation, frame: frame) }
                        .onEnded { _ in cropStart = nil })
                    .accessibilityHidden(true)
            }
        }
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

    private func swatch(_ colour: EditColour) -> Color {
        let rgb = imageEditRgb(colour: colour)
        return Color(.sRGB, red: Double(rgb[0]) / 255, green: Double(rgb[1]) / 255, blue: Double(rgb[2]) / 255)
    }

    // MARK: Operations

    private func add(_ operation: ImageEditOp) {
        guard let source, operations.count < ImageEditing.maxOperations,
              ImageEditing.size(source, operations: operations + [operation]) != nil, list.add(operation) else { return }
        status = nil
        revision += 1
    }

    /* Remove location and camera details: a change to save of its own, never one Undo takes back. */
    private var removeDetails: Binding<Bool> {
        Binding(get: { list.removeDetails }, set: { on in
            guard !saveState.motion, list.remove(on) else { return }
            status = nil
            revision += 1
        })
    }

    private func undo() {
        guard list.undo() else { return }
        status = nil
        revision += 1
    }

    private func redo() {
        guard list.redo() else { return }
        status = nil
        revision += 1
    }

    /* A tool's size from the image's shorter side as it is when the tool is picked. */
    private func pickSize(_ picked: Tool?) {
        guard let size, let picked else { return }
        let shorter = min(size.width, size.height)
        switch picked {
        case .arrow, .box: stroke = ImageEditing.arrowStroke(shorter: shorter)
        case .highlighter: stroke = ImageEditing.highlightStroke(shorter: shorter)
        case .text: stroke = ImageEditing.textSize(shorter: shorter)
        case .redact: break
        }
    }

    private func finishDrag() {
        defer { dragging = [] }
        guard let tool, let size, let first = dragging.first, let last = dragging.last else { return }
        let x0 = min(first.x, last.x), y0 = min(first.y, last.y), x1 = max(first.x, last.x), y1 = max(first.y, last.y)
        switch tool {
        case .redact:
            // Inside the image, whole pixels, covering every pixel the box touches.
            let left = max(0, Int(x0.rounded(.down))), top = max(0, Int(y0.rounded(.down)))
            let right = min(Int(size.width), Int(x1.rounded(.up))), bottom = min(Int(size.height), Int(y1.rounded(.up)))
            guard right > left, bottom > top else { return }
            add(.redact(left: UInt32(left), top: UInt32(top), width: UInt32(right - left), height: UInt32(bottom - top), colour: redactColour))
        case .box:
            let width = UInt32(max(1, (x1 - x0).rounded())), height = UInt32(max(1, (y1 - y0).rounded()))
            add(.box(left: Int32(x0.rounded()), top: Int32(y0.rounded()), width: width, height: height, colour: colour, stroke: stroke))
        case .arrow:
            add(.arrow(x1: Int32(first.x.rounded()), y1: Int32(first.y.rounded()), x2: Int32(last.x.rounded()), y2: Int32(last.y.rounded()),
                       colour: colour, stroke: stroke))
        case .highlighter:
            var points: [EditPoint] = []
            for each in dragging {
                let point = EditPoint(x: Int32(each.x.rounded()), y: Int32(each.y.rounded()))
                if points.last != point { points.append(point) }
            }
            add(.highlight(points: Array(points.prefix(ImageEditing.maxPoints)), colour: colour, stroke: stroke))
        case .text:
            break
        }
    }

    private func addText() {
        defer { textAt = nil }
        let text = String(typed.trimmingCharacters(in: .whitespacesAndNewlines).prefix(ImageEditing.maxText))
        guard let at = textAt, !text.isEmpty else { return }
        add(.text(x: Int32(at.x.rounded()), y: Int32(at.y.rounded()), text: text, colour: colour, size: min(stroke, ImageEditing.maxTextSize)))
    }

    private func startCrop() {
        tool = nil
        crop = CGRect(x: 0, y: 0, width: 1, height: 1)
        ratio = .free
        cropping = true
    }

    /* A ratio picked: the largest box of it, centred. */
    private func fitCrop(_ picked: ImageEditing.CropRatio) {
        guard let size, let value = ImageEditing.ratio(picked, width: size.width, height: size.height) else { return }
        let box = ImageEditing.fitted(ratio: value, width: size.width, height: size.height)
        crop = CGRect(x: CGFloat(box.left) / CGFloat(size.width), y: CGFloat(box.top) / CGFloat(size.height),
                      width: CGFloat(box.width) / CGFloat(size.width), height: CGFloat(box.height) / CGFloat(size.height))
    }

    private func moveCrop(by translation: CGSize, frame: CGRect) {
        guard frame.width > 0, frame.height > 0 else { return }
        let start = cropStart ?? crop
        cropStart = start
        let x = min(max(0, start.minX + translation.width / frame.width), 1 - start.width)
        let y = min(max(0, start.minY + translation.height / frame.height), 1 - start.height)
        crop = CGRect(x: x, y: y, width: start.width, height: start.height)
    }

    /* A corner dragged, the opposite one fixed; a ratio keeps the box's proportions in the image's own pixels. */
    private func dragCorner(_ corner: Int, by translation: CGSize, frame: CGRect) {
        guard let size, frame.width > 0, frame.height > 0 else { return }
        let start = cropStart ?? crop
        cropStart = start
        let w = CGFloat(size.width), h = CGFloat(size.height)
        // In pixels: the fixed corner, and the dragged one where the finger is.
        let fixed = CGPoint(x: (corner % 2 == 0 ? start.maxX : start.minX) * w, y: (corner < 2 ? start.maxY : start.minY) * h)
        var moving = CGPoint(x: ((corner % 2 == 0 ? start.minX : start.maxX) + translation.width / frame.width) * w,
                             y: ((corner < 2 ? start.minY : start.maxY) + translation.height / frame.height) * h)
        moving.x = min(max(0, moving.x), w)
        moving.y = min(max(0, moving.y), h)
        var bw = max(16, abs(moving.x - fixed.x)), bh = max(16, abs(moving.y - fixed.y))
        if let value = ImageEditing.ratio(ratio, width: size.width, height: size.height) {
            if bw / bh > value { bw = bh * value } else { bh = bw / value }
            // Room on the dragged side only.
            let roomX = corner % 2 == 0 ? fixed.x : w - fixed.x, roomY = corner < 2 ? fixed.y : h - fixed.y
            let fit = min(1, roomX / bw, roomY / bh)
            bw *= fit
            bh *= fit
        }
        bw = min(bw, corner % 2 == 0 ? fixed.x : w - fixed.x)
        bh = min(bh, corner < 2 ? fixed.y : h - fixed.y)
        let x = corner % 2 == 0 ? fixed.x - bw : fixed.x, y = corner < 2 ? fixed.y - bh : fixed.y
        crop = CGRect(x: x / w, y: y / h, width: bw / w, height: bh / h)
    }

    private func applyCrop() {
        defer { cropping = false }
        guard let size else { return }
        let w = Double(size.width), h = Double(size.height)
        let left = max(0, min(Int(size.width) - 1, Int((crop.minX * w).rounded())))
        let top = max(0, min(Int(size.height) - 1, Int((crop.minY * h).rounded())))
        let width = max(1, min(Int(size.width) - left, Int((crop.width * w).rounded())))
        let height = max(1, min(Int(size.height) - top, Int((crop.height * h).rounded())))
        guard (left, top, width, height) != (0, 0, Int(size.width), Int(size.height)) else { return }
        add(.crop(left: UInt32(left), top: UInt32(top), width: UInt32(width), height: UInt32(height)))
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
        let operations = operations
        rendering?.cancel()
        let drawing = Task.detached(priority: .userInitiated) { () -> PreviewBox in
            PreviewBox(ImageEditing.preview(source, operations: operations, cancelled: { Task.isCancelled }))
        }
        rendering = drawing
        Task {
            let drawn = await drawing.value
            guard !drawing.isCancelled, operations == self.operations, let image = drawn.image else { return }
            preview = image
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
        let vault = token.owner
        let from = target ?? item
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
            bytes = data
            held.bytes = data
            source = opened
            preview = opened.preview
            list = ImageEditList()
            saveState = ImageSaveState(heic: opened.kind == .heic, motion: opened.motion, hasLocation: opened.hasLocation,
                                       versionId: file.node.currentVersion?.id)
            target = file
            read = file
            marked = file
            destination = at
            startedFrom = file.node.currentVersion?.id
            saveSession = SaveSession()
            status = nil
            failure = nil
            phase = .editing
            pickSize(tool)
        } catch where !ErrorWords.isCancellation(error) {
            if sessionRefused(error) { return }
            if session.live(token, current: store.vault) { phase = .failed(EditorWords.failed) }
        } catch {}
    }

    // MARK: Saving

    /*
     * Who can open the file a save is about to write (the one opened, or a copy made since), as the server says now
     * (Vault.sharingNow). No answer, someone else's place or a family folder is possibly shared, never private.
     */
    private func whoCanOpen(_ file: Opened, _ vault: Vault) async -> ImageEditing.Audience {
        guard !store.isFamily(file) else { return .unknown }
        return (try? await vault.sharingNow(of: file, firstName: DriveStore.firstName)) ?? .unknown
    }

    private func now(_ file: Opened, _ vault: Vault) async -> ImageDecisions.Now {
        async let audience = whoCanOpen(file, vault)
        let versions = try? await vault.api.versions(of: file.id, workspaceId: file.node.workspaceId)
        return await ImageDecisions.Now(audience: audience, versions: versions?.map(\.id))
    }

    private func save() {
        guard phase == .editing, !saving, let target, let token = session.take(store.vault) else { return }
        decisions.save(over: startedFrom, ask: { await now(target, token.owner) }, go: { step in if stillOn(token) { go(step) } })
    }

    /* Save on top of `theirs`, after `attempt` met it: asked about again, with the edit the stale choices held. */
    private func saveOnTop(of theirs: String, after attempt: ImageDecisions.Attempt) {
        guard let target, let token = session.take(store.vault) else { return settled() }
        decisions.saveOnTop(of: theirs, after: attempt, ask: { await now(target, token.owner) }, go: { step in if stillOn(token) { go(step) } })
    }

    private func go(_ step: ImageDecisions.Step) {
        switch step {
        case .version(let theirs): begin { await saveVersion(onTopOf: theirs) }
        case .newFile(let mark): begin { await saveNewFile(mark: mark) }
        case .ask(let question):
            asking = question
            choosingSave = true
        case .confirm(let question): begin { await replace(question) }
        }
    }

    /* Save as a copy after a stale answer: the plan's marked name for a redaction or a location, the file's own otherwise. */
    private func copyMark(_ attempt: ImageDecisions.Attempt) -> EditedMark {
        if case .replace(let reason) = attempt { return ImageEditing.mark(reason) }
        return .none
    }

    private func begin(_ job: @escaping @MainActor () async -> Void) {
        work?.cancel()
        work = Task { await job() }
    }

    private func stillOn(_ token: EditSession<Vault>.Token) -> Bool { session.live(token, current: store.vault) }

    private func sessionRefused(_ error: Error) -> Bool {
        let refusal: Error? = endsSession(error) ? error : (error as? SaveRunStopped)?.sessionRefusal
        guard let refusal else { return false }
        store.report(refusal)
        return true
    }

    private func failed(_ error: Error, _ token: EditSession<Vault>.Token) {
        if ErrorWords.isCancellation(error) || error is TextEditing.SessionEnded || error is CancellationError { return }
        if sessionRefused(error) { return }
        guard stillOn(token) else { return }
        failure = (error as? ToolFailed)?.message ?? ErrorWords.say(error) ?? EditorWords.saveFailed
    }

    /*
     * Starts a save: the session's token, the source and the edit the save's question described (frozen when it
     * opened; a save asked for without one freezes the edit now). Nothing changes the list until `settled`.
     */
    private func starting() -> (EditSession<Vault>.Token, Data, ImageEdit, Opened)? {
        guard !saving, let token = session.take(store.vault), let bytes, let target else {
            settled()
            return nil
        }
        saving = true
        failure = nil
        status = nil
        return (token, bytes, list.ask(), target)
    }

    /* A save ended: the list may change again, unless the stale choices about it are up (they save the same list). */
    private func settled() {
        saving = false
        if !choosingStale { list.answered() }
    }

    private func saveVersion(onTopOf: String? = nil) async {
        guard let (token, bytes, edit, file) = starting() else { return }
        defer { settled() }
        let vault = token.owner
        do {
            let rendered = try await ImageSave.rendered(bytes, edit, name: file.name, motion: saveState.motion)
            defer { rendered.release() }
            guard stillOn(token) else { return }
            let (folder, listed) = try await vault.editTarget(file, at: destination)
            guard stillOn(token) else { return }
            guard let listed else { return showStale(nil, .version) }
            let from = onTopOf ?? startedFrom
            let (using, send) = saveSession.save(from: from, at: Date())
            let saved = try await ImageSave.version(rendered.edited, of: listed, in: folder, startedFrom: from, start: TextSave.runs(vault),
                                                    session: send, stillOn: { @MainActor in stillOn(token) })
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

    /* A new file beside the file: a HEIC's JPEG, a redacted or location-free copy, or a copy after a stale answer. */
    private func saveNewFile(mark: EditedMark) async {
        guard let source, let from = read else { return settled() }
        guard let (token, bytes, edit, file) = starting() else { return }
        defer { settled() }
        let vault = token.owner
        do {
            let rendered = try await ImageSave.rendered(bytes, edit, name: file.name, motion: saveState.motion)
            defer { rendered.release() }
            guard stillOn(token) else { return }
            let (folder, _) = try await vault.editTarget(file, at: destination)
            let sources = try await vault.copySources(of: from, named: file)
            guard stillOn(token) else { return }
            let name = imageEditedName(source: file.name, heic: saveState.writingHeic && source.kind == .heic, mark: mark) ?? file.name
            let made = try await ImageSave.file(rendered.edited, named: name, in: folder, sources: sources, start: TextSave.runs(vault),
                                                stillOn: { @MainActor in stillOn(token) })
            guard stillOn(token) else { return }
            status = EditorWords.savedCopy(made.file.name)
            // From here the editor writes the new file, once it is found where it was saved with the version it
            // published. One that can't be found stays unsaved here: the next save asks again, never writing a
            // version of the original.
            if destination?.holds(made.file) == true, let versionId = made.versionId {
                target = made.file
                startedFrom = versionId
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
            let (folder, listed) = try await vault.editTarget(file, at: destination)
            guard stillOn(token) else { return }
            guard let listed else { return showStale(nil, .replace(question.reason)) }
            let from = question.onTopOf ?? startedFrom
            let (using, send) = saveSession.save(from: from, at: Date())
            let (name, motion) = (file.name, saveState.motion)
            // Through the vault, as the Versions screen deletes (its family guard before every request), each deletion
            // only while this save's version is current.
            let (saved, purge) = try await ImageSave.replace(
                { try await ImageSave.rendered(bytes, edit, name: name, motion: motion) },
                of: listed, in: folder, startedFrom: from, start: TextSave.runs(vault), session: send,
                confirm: { @MainActor in await confirm(question) }, history: .vault(vault, file: listed),
                stillOn: { @MainActor in stillOn(token) })
            guard stillOn(token) else { return }
            switch saved {
            case .stale(let current): showStale(current, .replace(question.reason))
            case .saved(let landed, let versionId):
                landedVersion(landed, versionId: versionId, session: using, edit: edit, .replaced(purge))
                status = purge == .deleted ? ImageEditing.savedPurged
                    : purge == .unsupported ? ImageEditing.savedServerTooOld : ImageEditing.savedNotPurged
                purgeNoticeWords = purge == .unsupported ? ImageEditing.savedServerTooOld : ImageEditing.savedNotPurged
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
        forget()
        phase = .loading
        attempt += 1
    }

    // MARK: Closing

    /* A save on its way is waited for; one still asking who can open the file is let go of (`closeStep`). */
    private func requestClose() {
        if saving { closing = true } else { closeStep() }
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
        decisions.letGo()
        store.imageWork.release(key: item.ref)
        session.close()
        work?.cancel()
        answer(false)
        forget()
        dismiss()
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
        "\(phase)|\(revision)|\(target?.id ?? "")|\(target?.node.currentVersion?.id ?? "")|\(startedFrom ?? "")|\(status ?? "")|\(confirmLeave)|\(tool?.rawValue ?? "")|\(redactColour == .white)"
    }

    /* This editor's work as the store holds it (the same bytes), if it does. */
    private func heldWork() -> ImageEditorWork? {
        store.imageWork.held(key: item.ref, owner: store.vault).flatMap { $0.box === held ? $0 : nil }
    }

    /* The editor's state, held by the store with its bytes (DriveStore.imageWork), for the editor presented again. */
    private func remember() {
        guard !ending, phase == .editing, let source, let target, let destination else { return }
        let open = ImageEditList(operations: operations, undone: undone, removeDetails: list.removeDetails)
        let state = ImageEditorState(source: source, list: open, saveState: saveState, target: target,
                                     startedFrom: startedFrom, saveSession: saveSession, destination: destination, read: read,
                                     status: status, tool: tool, colours: colours, redactColour: redactColour, askingLeave: confirmLeave)
        let work = heldWork() ?? ImageEditorWork(file: item, box: held, grant: store.editGrant(for: item))
        work.remember(state)
        store.imageWork.hold(work, key: item.ref, owner: store.vault)
    }

    /* Presented again after a rebuild: the same bytes and the edit as it was. */
    private func adopt(_ work: ImageEditorWork, _ state: ImageEditorState, bytes data: Data) {
        held = work.box
        bytes = data
        source = state.source
        preview = state.source.preview
        list = state.list
        saveState = state.saveState
        target = state.target
        startedFrom = state.startedFrom
        saveSession = state.saveSession
        destination = state.destination
        read = state.read
        status = state.status
        tool = state.tool
        colours = state.colours
        redactColour = state.redactColour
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
        preview = nil
        list = ImageEditList()
        dragging = []
    }
}

/*
 * The editor's overflow, last in the tool bar (beside Save it would leave the file's name no room): Remove location and
 * camera details, its check the one place that shows it is on, and, for a HEIC, what Save makes, which the line after
 * the save says again by name.
 */
private struct ImageMore: View {
    @Binding var removeDetails: Bool
    let heic: Bool
    let motion: Bool

    var body: some View {
        Menu {
            Section {
                Toggle(ImageEditing.removeDetails, systemImage: "location.slash", isOn: $removeDetails).disabled(motion)
            } header: {
                if heic, motion { Text(ImageEditing.heicLine + "\n" + ImageEditing.motion) } else if motion { Text(ImageEditing.motion) } else if heic { Text(ImageEditing.heicLine) }
            }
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
    /* Its operations, Undo's and the switch, no question open. */
    let list: ImageEditList
    let saveState: ImageSaveState
    let target: Opened
    let startedFrom: String?
    let saveSession: SaveSession
    let destination: EditDestination
    let read: Opened?
    let status: String?
    let tool: ImageEditorScreen.Tool?
    let colours: [ImageEditorScreen.Tool: EditColour]
    let redactColour: EditColour
    let askingLeave: Bool
}

typealias ImageEditorWork = ParkedEdit<ImageHeld, ImageEditorState>

/* A drawn copy handed across actors. */
private struct PreviewBox: @unchecked Sendable {
    let image: CGImage?
    init(_ image: CGImage?) { self.image = image }
}

/* The image editor's words, the web's. */
enum ImageWords {
    static let crop = "Crop"
    static let cropBox = "Crop box"
    static let ratio = "Ratio"
    static let apply = "Apply"
    static let rotateAndFlip = "Rotate and flip"
    static let rotateLeft = "Rotate left"
    static let rotateRight = "Rotate right"
    static let flipHorizontally = "Flip horizontally"
    static let flipVertically = "Flip vertically"
    static let resize = "Resize"
    static let width = "Width"
    static let height = "Height"
    static let tool = "Tool"
    static let noTool = "None"
    static let colour = "Colour"
    static let text = "Text"
    static let add = "Add"
    static let undo = "Undo"
    static let more = "More"
    static let ok = "OK"
    static let redo = "Redo"
    static let black = "Black"
    static let white = "White"
    static let colours: [(String, EditColour)] = [("Red", .red), ("Yellow", .yellow), ("Blue", .blue), ("Black", .black), ("White", .white)]
}

import HushOSKit
import SwiftUI
import UIKit

/*
 * The text editor (Editing 1a and 1b; docs/editing-design.md sections 1 and 3, the web's
 * text-editor.tsx): the system's text view over the file's current version, read again from the
 * server. Saving is explicit (Save), a new version through the save path (TextSave over SaveRuns), in
 * the file's own encoding, byte order mark and line breaks (TextEditing.SaveState), with the stale choices
 * when someone else saved first: Save on top, Save as a copy, Open theirs after a confirmation. A file
 * it can't save byte for byte opens read-only with a note. Markdown shows the viewer's rendering (images named, never
 * fetched) beside the source when the window is wide (SideBySide: the iPhone Duo's inner display), following typing and
 * scrolling with it, and Source or Preview when narrow. No colouring on the phone. Its text lives in this screen (and,
 * across a rebuild, the store's EditorWork); what was typed and not saved is also kept as a draft (Editing 1c, Drafts.swift):
 * sealed on this phone about two seconds after a change and on backgrounding, so reopening the file after the app was
 * killed or closed offers it back. Held work taken back after a rebuild never offers a draft (it is the same text, newer).
 */
struct TextEditorScreen: View {
    @Environment(DriveStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.horizontalSizeClass) private var sizeClass
    /* The room the editor has: with the size class, whether source and preview sit side by side. */
    @State private var width: CGFloat = 0
    let item: Opened
    /* Moved on by the viewer when something asks it to go: closed at once without changes, asked about with them. */
    var leaveAsked = 0
    /* The person kept editing (Keep editing, or a save a close waited on didn't land): a link held for the editor goes. */
    var onStay: () -> Void = {}
    /* A save landed a new version of the file the viewer shows: the viewer shows it from now on. */
    var onSaved: (Opened) -> Void = { _ in }

    private enum Phase: Equatable {
        case loading
        case failed(String)
        case readOnly(TextReadOnly, String?)
        case editing
    }

    @State private var phase: Phase = .loading
    @State private var editor = TextBox()
    /* The file being written and the version this text started from. */
    @State private var target: Opened?
    @State private var startedFrom: String?
    /*
     * The editing session's saves (SaveSession): a later save amends the session's own version, so a long edit leaves one
     * version. A new one with every version opened and every copy.
     */
    @State private var saveSession = SaveSession()
    /*
     * The row the text's bytes were read from: a copy is signed as it is (an Unverified file's copy stays Unverified). Set
     * only when a version is opened; a save or a copy moves `target` on, and the copy's row (which may already carry someone
     * else's version) never stands in for it.
     */
    @State private var source: Opened?
    /* The workspace and folder the file was opened in (EditDestination): every save and copy lists and writes there. */
    @State private var destination: EditDestination?
    /* The server said that folder isn't there for this person (Vault.editTargetIfThere). */
    @State private var refused = false
    /*
     * The row the header names and marks: the one the text was read from, moved on only by a save or a copy whose row
     * lists the very version it published (TextEditing.speaksFor). Its name and its mark always come from this one row.
     */
    @State private var marked: Opened?
    /* The text as last opened or saved: typing then undoing it is no change (Save sends nothing, Close asks nothing). */
    @State private var savedText = ""
    /*
     * The session's saves (TextEditing.SaveState): the format found when the file opened, kept whatever is saved since, and
     * the text and bytes last opened or saved, so a text still as it was writes those bytes again. Nil while nothing
     * editable is open.
     */
    @State private var saveState: TextEditing.SaveState?
    /* The open file's encoding and line breaks: a mixed file says which a save writes. */
    @State private var format: TextFormat?
    /*
     * Markdown shows Source or Preview when narrow (the preview renders the text as it was when Preview was chosen), or
     * both side by side when wide, the preview following typing: a rendering at a time, and one more if the text changed
     * while it rendered, never waiting for typing to stop.
     */
    @State private var pane = Pane.source
    @State private var pieces: [MarkdownPiece]?
    @State private var previewPosition = ScrollPosition(edge: .top)
    @State private var scroll = EditorScroll()
    /* Moved on by Open theirs: a rendering of the text before it lands nowhere. */
    @State private var previewRevision = 0
    /* The text was past what the preview renders when Preview was chosen: it stayed on Source and says so. */
    @State private var previewTooLong = false

    private enum Pane: Hashable { case source, preview }
    /*
     * A delimited file (TableEditing): its dialect, found once when it opened; whether the Table tab shows; and the table
     * read from the text view's text, read again when the text changed elsewhere (the Text tab, Undo, a draft restored).
     */
    @State private var table: TableOpened?
    @State private var showTable = false
    @State private var tableDoc: TableDocument?
    @State private var tableRevision = 0
    /*
     * Whether the text, as it is now, is within what the grid shows (100,000 rows, 8 MiB, the columns it draws): asked
     * at the open, after every table edit and draft restored, and again whenever Table is chosen after typing in Text.
     */
    @State private var tableFitsNow = false
    @State private var edited = false
    @State private var saving = false
    @State private var underWay = SaveUnderWay()
    @State private var status: String?
    @State private var failure: String?
    @State private var stale: StaleVersion?
    /*
     * Whether the conflict choices are on screen. Apart from `stale` (what they are about), which stays until the person
     * picks one or cancels: going to Open theirs' confirmation hides the choices without losing them, and Cancel there
     * shows them again.
     */
    @State private var choosing = false
    @State private var confirmTheirs = false
    @State private var confirmLeave = false
    /*
     * A close asked for while a save or a copy was on its way: never Discard then (it may still publish). The editor says it
     * is finishing, and once the save settles the close goes on (asking first if typed meanwhile) or, if it didn't land, is
     * let go with the reason on screen.
     */
    @State private var closing = false
    /* The save's wait for room, which Close ends. */
    @State private var roomPause = RoomPause()
    @State private var attempt = 0
    @State private var loadFrom: Opened?
    /* The save on its way, cancelled when the screen goes or the session changes. */
    @State private var work: Task<Void, Never>?
    /* This editor's session: the vault it opened under and the opened text; every path checks it (EditSession). */
    @State private var session = EditSession<Vault>()
    /* Ending on purpose (Close, Discard, another session): its work is let go. Otherwise the store keeps it for a rebuild. */
    @State private var ending = false
    /* A draft found at the first open, waiting for Restore or Discard: the alert is up while it waits. */
    @State private var draft: PendingDraft?
    @State private var offering = false
    /* A draft was looked for: once, at the first open (never after Open theirs, never for work taken back). */
    @State private var draftAsked = false
    /* The last draft couldn't be kept: one quiet line. */
    @State private var draftNotKept = false
    @State private var draftTimer = DraftTimer()
    /* What the app lock asks before it takes the keys (AppLock.keepsWork). */
    @State private var keeping: (() -> Void)?
    @State private var typing = CellTyping()
    /*
     * Whether this session owns the stored draft (it wrote it, or the person restored it): only then does a close, a save
     * back to the baseline, Open theirs or a copy remove it. An editor that wrote nothing never removes another's draft.
     */
    @State private var draftSession = DraftSession()
    /*
     * The version the session's text was first read from (what a copy is signed from), and whether it is the version read
     * now: a draft restored from another version can't be checked, and its copy is re-sealed rather than vouched for.
     */
    @State private var textSource = TextSource(versionId: nil, known: true)
    /* The header's row no longer speaks for the text (restored from another version) until a save or copy publishes it. */
    @State private var contentUnknown = false

    private struct StaleVersion: Identifiable, Equatable {
        let currentVersionId: String?
        var id: String { currentVersionId ?? "gone" }
    }

    private var shown: Opened { target ?? item }

    /*
     * Decided by the row the text was read from (`source`: set by load, Open theirs included), never `target`, which a
     * save or a copy moves on.
     */
    private var isMarkdown: Bool {
        let read = source ?? item
        return MarkdownDocument.handles(name: read.name, mime: read.metadata.mime)
    }
    private var previewing: Bool { isMarkdown && pane == .preview && !sideBySide }
    /* Both at once: the window is wide (regular width, and room for two panes), never by the screen or the device. */
    private var sideBySide: Bool { isMarkdown && SideBySide.shows(regularWidth: sizeClass == .regular, width: width) }

    var body: some View {
        NavigationStack {
            content
                .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
                .safeAreaInset(edge: .top, spacing: 0) { FileVerdict(item: marked ?? shown, contentKnown: !contentUnknown) }
                .navigationTitle((marked ?? shown).name)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar { toolbar }
                .background(Alpine.ground.ignoresSafeArea())
        }

        // Changes are never dropped by a swipe: Close asks first.
        .interactiveDismissDisabled(edited || saving)
        .task(id: "\(attempt)-\(ObjectIdentifier(store.vault).hashValue)") { await load() }
        // Reads start only when asked (the first open, Try again, Open theirs: `attempt`), never because restored state
        // names another file: adopting parked work changes nothing this task is keyed on.
        // Its family removed, or its share ended with nothing unsaved (DriveStore.checkEditorWork): the editor ends, its text gone.
        .onChange(of: store.editorAccessEnded) { _, _ in
            draftTimer.cancel()
            ending = true
            session.close()
            work?.cancel()
            editor.forget()
            savedText = ""
            saveState = nil
            pieces = nil
            edited = false
            dismiss()
        }
        // Another session (a sign-out and in, another account): this text was the last one's. Its draft is left as it is
        // (a sign-out deletes it with the account's other files).
        .onChange(of: ObjectIdentifier(store.vault)) { _, _ in
            draftTimer.cancel()
            ending = true
            store.editorWork.release(key: item.ref)
            session.close()
            work?.cancel()
            editor.forget()
            savedText = ""
            saveState = nil
            pieces = nil
            dismiss()
        }
        .onChange(of: leaveAsked) { _, _ in requestClose() }
        // Going to the background: the text as it is now is kept, in case the app is not brought back.
        .onChange(of: scenePhase) { _, now in
            if now != .active { draftTimer.flush { draftTurn() } }
        }
        // What the editor holds, kept current in the store's EditorWork, so a rebuild (an unfold, a resize) loses none of it.
        .onChange(of: remembered) { _, _ in remember() }
        // Side by side (unfolded, or the window widened): the preview renders the text now and follows from here.
        .onChange(of: sideBySide, initial: true) { _, now in
            scroll.linked = now
            if now, phase != .loading { render() }
        }
        .onAppear {
            scroll.box = editor
            // Only the position's binding: the scroll object never holds this screen (and through it the session).
            let position = $previewPosition
            scroll.movePreview = { target in
                switch target {
                case .y(let y): position.wrappedValue.scrollTo(y: y)
                case .block(let index): position.wrappedValue.scrollTo(id: index, anchor: .top)
                }
            }
        }
        // The header's row keeps its own family verdict, apart from the listing's (another device's newer version judged
        // meanwhile never takes the mark off this text), and is judged again whenever its family's trust dropped it.
        .onChange(of: heldKey, initial: true) { _, _ in store.holdForEditor(marked ?? shown) }
        .task(id: "\(heldKey)-\(unjudged)") { if unjudged { await store.judgeFamilyItems([marked ?? shown]) } }
        .onChange(of: saving) { _, now in
            guard !now, closing else { return }
            closing = false
            // Not landed (it failed, or someone else's version is current): the editor stays, saying why.
            guard failure == nil, stale == nil else { return onStay() }
            if changed() { confirmLeave = true } else { close() }
        }
        // Up: a link or a notification waits for this editor (DriveStore.route), whatever covers or uncovers the viewer.
        .onAppear {
            store.editorOpen = true
            keeping = AppLock.shared.keepsWork { await keepNow() }
        }
        .onDisappear {
            keeping?()
            // Its draft was written before the lock.
            if store.lockedAway { ending = true }
            // A save still on its way belongs to this screen's session: it stops with it.
            session.close()
            work?.cancel()
            scroll.movePreview = { _ in }
            // Torn down without a close (an unfold): the work waits for this editor presented again, and nothing it held
            // goes on. A link waiting on its Discard or Keep editing is still waiting; the restored editor decides it. Its
            // draft is written now too, in case the app goes before the editor comes back.
            if !ending, heldWork() != nil {
                draftTimer.flush { draftTurn() }
                remember()
                store.editorWork.park(key: item.ref)
                return
            }
            editor.forget()
            savedText = ""
            saveState = nil
            pieces = nil
            draftTimer.cancel()
            // Gone: what waited for it goes on, once; its family row's verdict is the listing's again.
            store.holdForEditor(nil)
            store.editorClosed()
        }
        .confirmationDialog(stale?.currentVersionId == nil ? EditorWords.goneTitle : EditorWords.staleTitle,
                            isPresented: $choosing, titleVisibility: .visible, presenting: stale) { choice in
            // On top of theirs only where this person can still change the file.
            let mine = toMine
            if let current = choice.currentVersionId, !mine {
                Button(EditorWords.onTop) { stale = nil; begin { await save(onTopOf: current) } }
            }
            Button(mine ? EditorWords.toMine : EditorWords.copy) { stale = nil; saveAsCopy(mine: mine) }
            if choice.currentVersionId != nil {
                Button(EditorWords.theirs, role: .destructive) { choosing = false; confirmTheirs = true }
            }
            Button(EditorWords.cancel, role: .cancel) { stale = nil }
        } message: { choice in
            Text(choice.currentVersionId == nil ? EditorWords.goneText : EditorWords.staleText)
        }
        .alert(EditorWords.discardTitle, isPresented: $confirmTheirs) {
            Button(EditorWords.discard, role: .destructive) {
                stale = nil
                Task { await openTheirs() }
            }
            // Back to the three choices: nothing was discarded.
            Button(EditorWords.cancel, role: .cancel) { choosing = stale != nil }
        } message: {
            Text(EditorWords.theirsText)
        }
        .confirmationDialog(EditorWords.discardTitle, isPresented: $confirmLeave, titleVisibility: .visible) {
            Button(EditorWords.discard, role: .destructive) { close() }
            Button(EditorWords.keepEditing, role: .cancel) { onStay() }
        } message: {
            Text(EditorWords.leaveText(shown.name))
        }
        // A draft from an earlier session: answered before the text can be changed.
        .alert(draft.map { EditorWords.restoreOffer(DraftRules.when($0.draft.frame.savedAt)) } ?? "", isPresented: $offering,
               presenting: draft) { _ in
            Button(EditorWords.restore) { restoreDraft() }
            Button(EditorWords.discardDraft, role: .destructive) { discardDraft() }
        }
    }

    /* The header's exact row, as the family verdicts know it. */
    private var heldKey: String {
        let row = marked ?? shown
        return "\(row.ref.workspaceId)/\(row.id)/\(row.node.changeSeq ?? 0)/\(row.node.metadataVersion)/\(row.node.currentVersion?.id ?? "")"
    }

    /* A family row whose verdict isn't held (not judged yet, or dropped by a trust change). */
    private var unjudged: Bool {
        let row = marked ?? shown
        return store.isFamily(row) && store.familyVerdict(of: row) == nil
    }

    private var header: some View {
        Text((marked ?? shown).name).font(Theme.Text.callout.weight(.semibold)).foregroundStyle(Alpine.ink).lineLimit(1)
            .padding(.horizontal, Alpine.Space.s2)
    }

    @ToolbarContentBuilder private var toolbar: some ToolbarContent {
        ToolbarItem(placement: .principal) { header }
        ToolbarItem(placement: .cancellationAction) {
            Button { requestClose() } label: { HeaderWord(text: EditorWords.close) }
        }
        if phase == .editing {
            ToolbarItem(placement: .confirmationAction) {
                Button { if toMine { saveAsCopy(mine: true) } else { begin { await save() } } } label: {
                    if saving { ProgressView() } else { HeaderWord(text: toMine ? EditorWords.toMine : EditorWords.save) }
                }
                .disabled(!edited || saving || !savable)
                .accessibilityLabel(saving ? EditorWords.saving : toMine ? EditorWords.toMine : EditorWords.save)
            }
        }
    }

    @ViewBuilder private var content: some View {
        switch phase {
        case .loading:
            ProgressView().tint(Alpine.primary).frame(maxWidth: .infinity, maxHeight: .infinity)
        case .failed(let words):
            EmptyStateView(title: words) {
                Button(EditorWords.tryAgain) { phase = .loading; attempt += 1 }.buttonStyle(PrimaryCapsuleStyle())
            }
            .frame(maxHeight: .infinity)
        case .readOnly(let reason, let text):
            VStack(spacing: 0) {
                if text != nil, isMarkdown, !sideBySide { panes }
                if previewTooLong, !sideBySide { note(EditorWords.previewTooLong) }
                note(TextEditing.words(reason))
                if let text {
                    sourceAndPreview(PlainTextView(box: editor, text: text, editable: false, onChange: {}, onScroll: sourceScrolled))
                } else { Spacer() }
            }
        case .editing:
            VStack(spacing: 0) {
                if isMarkdown, !sideBySide { panes }
                if tableShowable { tablePanes }
                if previewTooLong, !sideBySide { note(EditorWords.previewTooLong) }
                if let line = closing ? EditorWords.finishing : failure ?? (edited ? nil : status) {
                    note(line, failed: !closing && failure != nil)
                }
                if table != nil, !tableShowable { note(TableEditing.tooLarge) }
                // A table that keeps its breaks writes each one as it was: nothing is rewritten.
                if table?.dialect.breaksKept != true, let mixed = format.flatMap(TextEditing.mixedNote) { note(mixed) }
                if draftNotKept { note(EditorWords.draftNotKept) }
                // The text view stays while the preview or the table shows: it holds the text and its undo.
                ZStack {
                    sourceAndPreview(PlainTextView(box: editor, text: editor.opening, editable: draft == nil, onChange: {
                        textChanged()
                        // Typed in the Text tab: the table is read, and its limits asked, again when it shows. A table
                        // edit's own change leaves the table it was made in, which is current (tableEdit asks the limits).
                        guard !editor.applyingTable else { return }
                        tableDoc = nil
                        if table != nil { tableFitsNow = true }
                    }, onScroll: sourceScrolled))
                    .hiddenWhile(showTable && tableShowable)
                    if showTable, tableShowable, let doc = tableDoc, let format {
                        TableGridView(doc: doc, revision: tableRevision, editable: draft == nil && access != .uncertain && !saving,
                                      format: format, edit: { tableEdit($0) }, refused: { failure = TableEditing.moveTooLarge }, typing: typing)
                    }
                }
                // Under the text: it comes by itself, and above it the text would move under a finger.
                if let line = EditorWords.ended(access, name: shown.name) { note(line) } else if access == .uncertain { AccessUnsureNote(file: item) }
            }
        }
    }

    /*
     * The text view and the preview: side by side when wide, else one over the other (the text view kept underneath).
     * One layout that changes its arrangement, so a fold, an unfold or a resize keeps the same text view: its text, its
     * cursor and where it was scrolled.
     */
    private func sourceAndPreview(_ source: PlainTextView) -> some View {
        let layout = sideBySide ? AnyLayout(HStackLayout(spacing: 0)) : AnyLayout(ZStackLayout())
        return layout {
            source.hiddenWhile(previewing)
            if sideBySide || previewing {
                preview.overlay(alignment: .leading) {
                    if sideBySide { Rectangle().fill(Alpine.rule).frame(width: 1) }
                }
            }
        }
    }

    /* The person scrolled the source (dragging it, or its fling still gliding): side by side, the preview follows. */
    private func sourceScrolled(_ view: UIScrollView) {
        if view.isTracking || view.isDragging || view.isDecelerating { scroll.sourceScrolled() }
    }

    /*
     * The preview renders the text as it is now, off the main thread: one rendering at a time, and one more once it lands
     * if the text changed meanwhile (never a wait for typing to stop). Past what the viewer renders, it says so instead.
     */
    private func render() {
        if scroll.rendering {
            scroll.again = true
            return
        }
        let text = editor.text
        // Past what the viewer renders: no preview at all (no spinner, no old blocks, nothing scrolled by it) until it fits.
        if text.utf8.count > MarkdownDocument.limit {
            previewTooLong = true
            pieces = nil
            scroll.unrendered()
            return
        }
        scroll.rendering = true
        let revision = previewRevision
        Task {
            // Parsed and its lines counted off the main actor.
            let (parsed, lines) = await Task.detached(priority: .userInitiated) {
                (MarkdownDocument.parseLined(text), text.utf8.lazy.filter { $0 == 0x0A }.count + 1)
            }.value
            scroll.rendering = false
            // Another text since (Open theirs, a close), or past the limit since it began: this rendering is not shown,
            // and one asked for meanwhile (the new text's) runs now rather than waiting for the next edit.
            guard revision == previewRevision, phase != .loading, !previewTooLong else {
                if scroll.again {
                    scroll.again = false
                    if phase != .loading { render() }
                }
                return
            }
            pieces = parsed
            scroll.rendered(parsed, lines: lines)
            if scroll.again {
                scroll.again = false
                render()
            }
            // Laid out first, then placed: at the line a narrow switch kept, or beside the source (typing keeps the cursor in
            // view in the source, and the preview follows it).
            Task { @MainActor in
                if let line = scroll.kept, !sideBySide {
                    scroll.kept = nil
                    if let target = scroll.previewTarget(for: line) { scroll.movePreview(target) }
                } else if sideBySide {
                    scroll.sourceScrolled()
                }
            }
        }
    }

    /* Source or Preview, the system's segmented control. */
    private var panes: some View {
        Picker(EditorWords.show, selection: $pane) {
            Text(EditorWords.source).tag(Pane.source)
            Text(EditorWords.preview).tag(Pane.preview)
        }
        .pickerStyle(.segmented)
        .labelsHidden()
        .padding(.horizontal, Alpine.Space.s4)
        .padding(.vertical, Alpine.Space.s2)
        .onChange(of: pane) { _, now in
                guard now == .preview else {
                // Back to Source at the line the preview showed at its top.
                if let line = scroll.previewLine(at: scroll.previewTop) {
                    Task { @MainActor in scroll.showSource(line) }
                }
                return
            }
            let text = editor.text
            // Past what the viewer renders (MarkdownDocument.limit, in UTF-8 bytes): Source stays, and says why.
            if text.utf8.count > MarkdownDocument.limit {
                previewTooLong = true
                pane = .source
                return
            }
            previewTooLong = false
            // The words as they are now; the keyboard goes, since nothing is typed into a preview.
            editor.endEditing()
            // Shown at the line the source had at its top.
            scroll.kept = scroll.sourceLine()
            pieces = nil
            render()
        }
    }

    /* An edit of the text, typed or made by the table: unsaved from here, its draft written a moment later. */
    private func textChanged() {
        if !edited { edited = true }
        draftTimer.changed { draftTurn() }
        status = nil
        // Said of the table as it was when the column couldn't be moved.
        if failure == TableEditing.moveTooLarge { failure = nil }
        scroll.revision += 1
        // Said of the text as it was when Preview was chosen; the size is asked again at the next one.
        if previewTooLong { previewTooLong = false }
        if sideBySide { render() }
    }

    /* Whether the Table tab is offered: a table whose text, as it was last asked, is within what the grid shows. */
    private var tableShowable: Bool { table != nil && tableFitsNow }

    /*
     * Asks again whether the text as it is now is within what the grid shows, counted without indexing it; past a limit,
     * the Table tab goes and Text edits the file.
     */
    @discardableResult private func recheckTable() -> Bool {
        guard let table else { return false }
        tableFitsNow = TableEditing.fits(editor.text, table.dialect)
        if !tableFitsNow {
            tableDoc = nil
            showTable = false
        }
        return tableFitsNow
    }

    /* The table of the text view's text as it is now: read again when it changed outside the table, never past a limit. */
    private func currentTable() -> TableDocument? {
        guard let table, tableFitsNow else { return nil }
        let text = editor.text
        if let doc = tableDoc, TextEditing.same(doc.text(), text) { return doc }
        guard recheckTable() else { return nil }
        let doc = TableDocument(text: text, dialect: table.dialect)
        tableDoc = doc
        tableRevision += 1
        return doc
    }

    /*
     * A table edit: made against the text as it is now, then to the text view as one change (one step of its undo), so a
     * save, a draft and the Text tab see it as typing.
     */
    private func tableEdit(_ action: TableEditAction) {
        guard phase == .editing, draft == nil, !saving, access != .uncertain, let doc = currentTable(),
              let change = action.change(in: doc) else { return }
        editor.apply(change)
        tableRevision += 1
        textChanged()
        // A row or a paste can take the table past its limits: Text from there.
        recheckTable()
    }

    /* Table or Text, the system's segmented control: the same text either way. */
    private var tablePanes: some View {
        Picker(EditorWords.show, selection: $showTable) {
            Text(TableWords.table).tag(true)
            Text(TableWords.text).tag(false)
        }
        .pickerStyle(.segmented)
        .labelsHidden()
        .padding(.horizontal, Alpine.Space.s4)
        .padding(.vertical, Alpine.Space.s2)
        .onChange(of: showTable) { _, now in
            guard now else { return }
            // Nothing is typed into a table: the keyboard goes, and the table is read from the text as it is now.
            editor.endEditing()
            if recheckTable() { _ = currentTable() }
        }
    }

    /*
     * The viewer's rendering: raw HTML dropped, links only on a tap, images named and never fetched. Not selectable: a copy
     * from here would skip the editor's local-only, expiring one.
     */
    private var preview: some View {
        EditorPreviewPane(pieces: pieces, unavailable: sideBySide && previewTooLong, position: $previewPosition, scroll: scroll)
    }

    /*
     * Whether access to this file couldn't be confirmed (DriveStore.editAccess: a share listed but not opened, a
     * listing or a family check that failed, a family folder not writable here right now): the text stays, and
     * nothing is saved until access is confirmed again. Once the share ended or lets this person only view, what is
     * unsaved stays, to be copied out or let go by the person. Read from the store's observed shares and families.
     */
    @State private var resumedGrant: String?
    private var access: EditAccess { heldWork().map { store.editAccess($0) } ?? .allowed }
    private var savable: Bool { access == .allowed || toMine }
    /*
     * Save makes a new file at the top of the person's own files: this one can't be changed any more (its share ended or only
     * shows it now, a family folder this device may only read), or the server said the folder is gone when a save asked for it. The editor goes on in that file.
     */
    private var toMine: Bool { refused || access == .ended || access == .viewOnly }

    private func note(_ text: String, failed: Bool = false) -> some View {
        Text(text)
            .font(Theme.Text.footnote)
            .foregroundStyle(failed ? Alpine.danger : Alpine.inkMuted)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, Alpine.Space.s4).padding(.vertical, Alpine.Space.s2)
            .background(Alpine.surface)
            .accessibilityAddTraits(.updatesFrequently)
    }

    /* Close: while a save is on its way it waits for it (`closing`), but not for room, which may be hours; with changes it asks first. */
    private func requestClose() {
        if saving { closing = true; roomPause.end() } else if changed() { confirmLeave = true } else { close() }
    }

    /* Changes to lose or save: typed, and not back to what was last opened or saved (typed, then undone). */
    private func changed() -> Bool {
        guard edited else { return false }
        if TextEditing.same(editor.text, savedText) {
            edited = false
            return false
        }
        return true
    }

    /*
     * The session ends here, at once (a save not yet started never starts, nothing begun lands on screen), not only when
     * the screen goes (onDisappear stays the fallback).
     */
    private func close() {
        // Closed by choice (Discard, nothing to keep, or saved): the draft this session owns goes. An offer still unanswered
        // keeps its draft, and an editor that wrote nothing (closed while loading) removes nothing.
        draftTimer.cancel()
        if draft == nil, let target { removeDraft(of: target) }
        ending = true
        store.editorWork.release(key: item.ref)
        session.close()
        work?.cancel()
        editor.forget()
        savedText = ""
        saveState = nil
        pieces = nil
        edited = false
        dismiss()
    }

    /* What changes the state the store keeps for this editor (EditorWork.state). */
    private var remembered: String {
        "\(phase)|\(edited)|\(pane)|\(confirmLeave)|\(status ?? "")|\(startedFrom ?? "")|\(target?.id ?? "")|\(target?.node.currentVersion?.id ?? "")|\(marked?.node.currentVersion?.id ?? "")|\(loadFrom?.id ?? "")|\(format?.mixed ?? false)|\(draft != nil)|\(textSource.known)|\(showTable)|\(table != nil)"
    }

    /* The editor's state, held by the store with its text view (DriveStore.editorWork), for the editor presented again. */
    private func remember() {
        guard !ending, let target, let destination else { return }
        let held: EditorState.Held
        switch phase {
        case .editing: held = .editing
        case .readOnly(let reason, let text): held = .readOnly(reason, text)
        case .loading, .failed: return
        }
        let state = EditorState(held: held, loadFrom: loadFrom, target: target, startedFrom: startedFrom, saveSession: saveSession, source: source,
                                destination: destination, marked: marked, savedText: savedText, saveState: saveState,
                                format: format, edited: edited, status: status, previewing: pane == .preview,
                                askingLeave: confirmLeave, draft: draft, draftSession: draftSession, textSource: textSource,
                                table: table, showingTable: showTable)
        // The share that let this person edit, recorded once: a later listing says whether that grant itself went.
        let work = heldWork() ?? EditorWork(file: item, box: editor, grant: store.editGrant(for: item) ?? resumedGrant ?? store.resumeEditor.flatMap { $0.ref == item.ref ? $0.grant : nil }, ends: draftSession.ends ?? 0)
        work.remember(state)
        store.editorWork.hold(work, key: item.ref, owner: store.vault)
        // Its family may have ended while the text was read, with nothing held here to close.
        store.checkEditorWork()
    }

    /* This editor's work as the store holds it (the same text box), if it does. */
    private func heldWork() -> EditorWork? {
        store.editorWork.held(key: item.ref, owner: store.vault).flatMap { $0.box === editor ? $0 : nil }
    }

    /* Presented again after a rebuild: the same text view (its text, cursor, scroll and undo) and the state it had. */
    private func adopt(_ work: EditorWork, _ state: EditorState) {
        take(work)
        loadFrom = state.loadFrom
        target = state.target
        startedFrom = state.startedFrom
        saveSession = state.saveSession
        source = state.source
        destination = state.destination
        marked = state.marked
        savedText = state.savedText
        saveState = state.saveState
        format = state.format
        edited = state.edited
        status = state.status
        pane = state.previewing ? .preview : .source
        scroll.revision += 1
        // The same session's text, taken back: no draft is looked for. An offer that was up when the screens went is up again.
        draftAsked = true
        draft = state.draft
        offering = state.draft != nil
        // The same session's hold on its draft: a write that lands after the rebuild counts here too.
        draftSession = state.draftSession
        textSource = state.textSource
        // The table's dialect is the session's: kept across the rebuild, its table read again from the same text view.
        table = state.table
        tableDoc = nil
        tableFitsNow = table != nil
        showTable = state.showingTable && table != nil && recheckTable() && currentTable() != nil
        // "Discard your changes?" was open when the screens went, or a link still waits on it: asked again, and the link
        // goes on only once it is answered.
        if state.askingLeave || store.editorHoldsSomething { confirmLeave = true }
        switch state.held {
        case .editing: phase = .editing
        case .readOnly(let reason, let text): phase = .readOnly(reason, text)
        }
        if sideBySide || pane == .preview { render() }
    }

    /* The held work's text box, as this editor's from here. */
    private func take(_ work: EditorWork) {
        editor = work.box
        scroll.box = work.box
    }

    /* The file as the server lists it now, read afresh: what a save writes is these bytes, edited. */
    private func load() async {
        // Presented again after a rebuild: the work the store held, never a fresh read of the old version (which would
        // drop what was typed); after Open theirs, their version is read again, never the old baseline over an empty box.
        // Not once access to the file is confirmed lost: the held text is emptied and this editor ends (its close lets a
        // held link go on). Access that couldn't be confirmed keeps it, with saves stopped (accessUnsure).
        var lost = false
        if loadFrom == nil, phase == .loading,
           let work = store.editorWork.held(key: item.ref, owner: store.vault, access: { _, work in store.editAccess(work) },
                                            dropped: { [ref = item.ref] work in
                                                work.box.forget()
                                                if work.file.ref == ref { lost = true }
                                            }),
           work.box !== editor {
            switch work.restore {
            case .adopt(let state):
                adopt(work, state)
                return
            case .read(let theirs):
                take(work)
                loadFrom = theirs
            case .fresh:
                take(work)
            }
        }
        if lost {
            ending = true
            dismiss()
            return
        }
        let from = loadFrom ?? item
        // Read under the vault this editor opened with, and shown only while its session lasts.
        guard let token = session.take(store.vault) else { return }
        draftSession.opened(ends: store.vault.familyEnds)
        if let at = store.resumeEditor, !at.image, at.ref == item.ref { draftSession.resumed(at) }
        let vault = token.owner
        do {
            // The row in the file's own folder and workspace, and its bytes read for that row's version in that
            // workspace (never a kept copy of whatever version, never another drive's row of the same id).
            // The folder it opens in is where it writes from now on: fixed here, at the first open, never from a later row.
            let at = destination ?? EditDestination(of: from)
            let (_, listed) = try await vault.editTarget(from, at: at)
            guard session.live(token, current: store.vault) else { return }
            guard let file = listed else {
                phase = .failed(EditorWords.failed)
                return
            }
            if let size = file.size, size > TextEditing.limit {
                phase = .readOnly(.tooLarge, nil)
                return
            }
            let data = try await vault.editBytes(file, limit: TextEditing.limit)
            guard session.live(token, current: store.vault) else { return }
            target = file
            startedFrom = file.node.currentVersion?.id
            saveSession = SaveSession()
            source = file
            destination = at
            marked = file
            edited = false
            switch TextEditing.open(data) {
            case .editable(let text, let opened):
                // The first open only (not Open theirs, not work taken back): a draft of this file from an earlier
                // session, answered before the text can be changed.
                var found: PendingDraft?
                if loadFrom == nil, !draftAsked {
                    draftAsked = true
                    let looked = await DraftLane.read { await vault.readDraft(of: file) }
                    // Closed, or another session, while it was read: nothing reaches the screen either way.
                    guard session.live(token, current: store.vault) else { return }
                    found = answered(looked, file: file, text: text, versionId: file.node.currentVersion?.id)
                }
                textSource = TextSource(versionId: file.node.currentVersion?.id, known: true)
                editor.open(text)
                savedText = text
                // From what was just opened, never decoded again.
                saveState = TextEditing.SaveState(format: opened, text: text, bytes: data)
                format = opened
                // A table opens on the Table tab when it is named as one, on Text when found by reading it. Its dialect,
                // limits and grid are found off the main actor.
                let tabled = await TableEditing.opening(name: file.name, mime: file.metadata.mime, data: data, text: text)
                guard session.live(token, current: store.vault) else { return }
                table = tabled?.opened
                tableDoc = tabled?.doc
                tableFitsNow = tabled?.doc != nil
                tableRevision += 1
                showTable = table?.byName == true && tableFitsNow
                phase = .editing
                // Offered only now, the table and its dialect installed: a Restore answered while the table was still being
                // read would be overwritten by the opened version's.
                draft = found
                // Back from the app lock: as it was, with nothing to answer.
                if let at = store.resumeEditor, !at.image, at.ref == item.ref {
                    (resumedGrant, store.resumeEditor) = (at.grant, nil)
                    // An offer that wasn't answered is made again.
                    if found != nil, at.unsaved, !at.offered { restoreDraft() } else { offering = found != nil }
                } else {
                    offering = found != nil
                }
                if sideBySide { render() }
            case .readOnly(let reason, let text):
                saveState = nil
                format = nil
                table = nil
                tableDoc = nil
                tableFitsNow = false
                showTable = false
                editor.open(text ?? "")
                phase = .readOnly(reason, text)
                if sideBySide, text != nil { render() }
            }
        } catch where !ErrorWords.isCancellation(error) {
            if sessionRefused(error) { return }
            if session.live(token, current: store.vault) { phase = .failed(AppUpdate.needed(error) ? AppUpdate.words : EditorWords.failed) }
        } catch {}
    }

    /*
     * A 401 under this editor's work (a listing, a read, a run stopped by one): the app's session check, never a line in
     * the editor. DriveStore.report ends the session in use only, and says nothing of one a later sign-in replaced.
     */
    private func sessionRefused(_ error: Error) -> Bool {
        let refusal: Error? = endsSession(error) ? error : (error as? SaveRunStopped)?.sessionRefusal
        guard let refusal else { return false }
        store.report(refusal)
        return true
    }

    private func begin(_ job: @escaping @MainActor () async -> Void) {
        work?.cancel()
        work = Task { await job() }
    }

    /* Whether work begun with `token` may still go on (EditSession.live): asked before a run starts and before the screen changes. */
    private func stillOn(_ token: EditSession<Vault>.Token) -> Bool {
        session.live(token, current: store.vault)
    }

    /* The same for a save on its way, asked again before its bytes go and before the version is made: and the file may still be changed. */
    private func goes(_ token: EditSession<Vault>.Token, mine: Bool = false) -> Bool {
        stillOn(token) && (mine || heldWork().map { store.editAccess($0, saving: true) == .allowed } ?? true)
    }

    /* While access can't be confirmed the notice says why nothing was saved. */
    private func failed(_ error: Error) {
        if error is RoomWaitEnded { return }
        failure = access == .uncertain ? nil : EditorWords.saveFailure(error)
    }

    /* Save, and Save on top (`onTopOf`: the version current now). */
    private func save(onTopOf: String? = nil) async {
        guard phase == .editing, !saving, access == .allowed, let file = target else { return }
        // Back to the text as opened or saved: nothing to send, and no version that pushes out an older one.
        if onTopOf == nil, !changed() { return }
        // The session it starts in: the vault the editor opened with and its journal, never a replacement's.
        guard let token = session.take(store.vault) else { return }
        let vault = token.owner
        // The text and the session's format, taken here; written out off the main actor.
        let text = editor.text
        guard let state = saveState else { return }
        saving = true
        roomPause = RoomPause()
        underWay.began(over: true)
        failure = nil
        status = nil
        defer { saveSettled() }
        // In the file's encoding, byte order mark and line breaks; unchanged, the bytes it opened as.
        let bytes = await Self.encoded(text, in: state, table: table?.dialect)
        guard stillOn(token) else { return }
        do {
            let found = try await vault.editTargetIfThere(file, at: destination)
            guard stillOn(token) else { return }
            refused = found == nil
            guard let (folder, now) = found, let listed = now else {
                underWay.known()
                stale = StaleVersion(currentVersionId: nil)
                choosing = true
                return
            }
            // One version per editing session: a later save amends the session's own version while it is the one this
            // save starts from (never Save on top's, which is someone else's).
            let from = onTopOf ?? startedFrom
            let (using, send) = saveSession.save(from: from, at: Date())
            let saved = try await TextSave.version(bytes, of: listed, in: folder, startedFrom: from,
                                                   start: TextSave.runs(vault, room: roomPause), session: send,
                                                   stillOn: { @MainActor in goes(token) })
            guard stillOn(token) else { return }
            underWay.known()
            switch saved {
            case .stale(let current):
                stale = StaleVersion(currentVersionId: current)
                choosing = true
            case .saved(let landed, let versionId):
                // The version this save published, never the reply row's (which may already be someone else's):
                // unknown, the next save asks the stale question. Only a row still in the editor's folder sets it: one
                // that shows the file moved since it landed leaves the next save to find it gone from here.
                if destination?.holds(landed) == true {
                    target = landed
                    startedFrom = versionId
                    saveSession = using.saved(versionId, at: Date())
                    onSaved(landed)
                }
                if TextEditing.speaksFor(landed, versionId: versionId, at: destination) { marked = landed }
                // The person's own version now: its own verdict speaks.
                contentUnknown = false
                savedText = text
                settle(text, as: bytes)
                // Typed while it saved: still changed (by bytes: "é" and "e" with an accent are different text here).
                edited = !TextEditing.same(editor.text, text)
                // The text is the file's now: its draft goes (or holds only what was typed meanwhile).
                draftTimer.flush { draftTurn() }
                status = EditorWords.saved
                if let parent = landed.node.parentId { await store.refresh(folder: parent) }
            }
        } catch {
            if sessionRefused(error) { return }
            guard stillOn(token) else { return }
            failed(error)
        }
    }

    /* `mine`: into the person's own files, not beside this one. Settled by the button pressed, whatever is found out while it saves. */
    private func saveAsCopy(mine: Bool) { begin { await saveCopy(mine: mine) } }

    private func saveCopy(mine: Bool) async {
        guard savable || mine, let file = target, let from = source, let token = session.take(store.vault) else { return }
        let vault = token.owner
        let text = editor.text
        guard let state = saveState else { return }
        saving = true
        roomPause = RoomPause()
        underWay.began(over: false)
        failure = nil
        defer { saveSettled() }
        // The copy keeps the file's encoding and line breaks too, written out off the main actor.
        let bytes = await Self.encoded(text, in: state, table: table?.dialect)
        guard stillOn(token) else { return }
        do {
            let found = mine ? try await vault.myFiles() : try await vault.editTargetIfThere(file, at: destination)?.folder
            guard stillOn(token) else { return }
            guard let folder = found else {
                refused = true
                stale = StaleVersion(currentVersionId: nil)
                choosing = true
                return
            }
            let sources = try await vault.copySources(of: from, named: file, contentKnown: textSource.known)
            guard stillOn(token) else { return }
            let made = try await TextSave.copy(bytes, of: file, in: folder, sources: sources, start: TextSave.runs(vault, room: roomPause),
                                               stillOn: { @MainActor in goes(token, mine: mine) })
            guard stillOn(token) else { return }
            // From here on the editor writes the copy, by the run's own row and version; the file someone else saved
            // stays theirs.
            // The copy went into the editor's folder: a row answered from elsewhere sets no version to go on from, and
            // the next save finds it gone from here.
            // The text went into the copy: the file it came from keeps no draft of it, unless typed into since.
            if TextEditing.same(editor.text, text) { removeDraft(of: file) }
            if mine { (destination, refused) = (EditDestination(in: folder), false) }
            source = TextEditing.signedAs(from, made: made.file, versionId: made.versionId, at: destination)
            underWay.known()
            heldWork()?.moved(to: made.file, grant: store.editGrant(for: made.file))
            target = made.file
            startedFrom = destination?.holds(made.file) == true ? made.versionId : nil
            // The copy's file starts a session of its own: its first save after this is a new version of it.
            saveSession = SaveSession()
            if TextEditing.speaksFor(made.file, versionId: made.versionId, at: destination) { marked = made.file }
            contentUnknown = false
            savedText = text
            settle(text, as: bytes)
            edited = !TextEditing.same(editor.text, text)
            draftTimer.flush { draftTurn() }
            status = EditorWords.savedCopy(made.file.name)
            await store.refresh(folder: folder.id)
        } catch {
            if sessionRefused(error) { return }
            guard stillOn(token) else { return }
            failed(error)
        }
    }

    /*
     * What a save of `text` writes (SaveState.bytes), worked out off the main actor: encoding up to 8 MiB never holds up
     * typing or the screen.
     */
    private nonisolated static func encoded(_ text: String, in state: TextEditing.SaveState, table: TableDialect?) async -> Data {
        // A table's in its dialect's line breaks (each row's and each cell's kept).
        await Task.detached(priority: .userInitiated) { state.bytes(for: text, table: table) }.value
    }

    /* A save or a copy of `text` landed as `bytes`: in one line break from here, unless it sent the bytes it had. */
    private func settle(_ text: String, as bytes: Data) {
        guard let state = saveState else { return }
        if bytes != state.bytes { format?.mixed = false }
        saveState = state.saved(text, as: bytes)
    }

    private func openTheirs() async {
        guard let file = target else { return }
        // This session's changes are discarded (the person confirmed it): so is their draft.
        draftTimer.cancel()
        removeDraft(of: file)
        // Another text opens: nothing begun on this one publishes over it.
        session.reopened()
        work?.cancel()
        // What the store holds for a rebuild is their version being read, never this text's baseline over an empty box.
        heldWork()?.reload(from: file)
        editor.drop()
        savedText = ""
        saveState = nil
        // Their text opens on Source: the preview showed the text just discarded. Its table is read again at the load.
        pane = .source
        tableDoc = nil
        pieces = nil
        previewRevision += 1
        previewTooLong = false
        edited = false
        underWay.known()
        status = nil
        failure = nil
        phase = .loading
        loadFrom = file
        attempt += 1
    }
}

extension TextEditorScreen {
    /*
     * A write turn (DraftRules.step): the text as it is now sealed and kept for the file being written, or removed once it
     * is back at what was last opened or saved. Never for read-only text, an unanswered offer, or no version to start from.
     */
    fileprivate func draftTurn() {
        guard !ending, let file = target else { return }
        let text = editor.text
        // A lookup that couldn't answer is asked again first: nothing is written over the draft it may have missed.
        if draftSession.unread { return lookAgain(file) }
        let step = DraftRules.step(editable: phase == .editing, offering: draft != nil, unread: draftSession.unread,
                                   startedFrom: startedFrom, atBaseline: underWay.atBaseline(text, savedText))
        switch step {
        case .none:
            return
        case .remove:
            removeDraft(of: file)
        case .write:
            guard let state = saveState, let startedFrom else { return }
            let selected = editor.view?.selectedRange
            let kept = Draft(frame: DraftFrame(baseVersionId: startedFrom, format: state.format, savedAt: DraftStore.clock()),
                             text: text,
                             selection: selected.map {
                                 DraftSelection(from: UInt32(clamping: $0.location), to: UInt32(clamping: $0.location + $0.length))
                             },
                             sourceVersionId: textSource.versionId,
                             // A table's dialect goes with it: the file may change elsewhere before it is restored.
                             table: table?.dialect)
            let vault = store.vault
            // Asked under the generation this editor opened with: a wipe since (a sign-out, another account) keeps
            // nothing it writes.
            let asked = draftSession.generation
            draftSession.write({ await vault.writeDraft(kept, of: file, asked: asked) }, kept: { draftNotKept = !$0 })
        }
    }

    /* The text as it is now is on the disk, sealed; false when it couldn't be put there. An offer still open is a draft already. */
    fileprivate func keepNow() async -> Bool {
        if let finish = typing.finish {
            guard !saving, access != .uncertain else { return false }
            typing.finish = nil
            finish()
        }
        // Back from a lock and still being read: as it was then.
        if let at = store.resumeEditor, !at.image, at.ref == (target ?? item).ref { store.keptAtLock = at; return true }
        // Undone while a save was out that may have landed: no less.
        let unsaved = changed() || underWay.unsure
        store.keptAtLock = .init(ref: (target ?? item).ref, image: false, unsaved: unsaved || draft != nil, offered: draft != nil, grant: heldWork()?.grant ?? store.editGrant(for: target ?? item),
                                 ends: draftSession.ends ?? store.vault.familyEnds.count)
        guard unsaved else { return !awaited() }
        // The file may not open again to give these back: only from here do they go into a new one. And what was typed before an older
        // draft was found (`lookAgain`) is in none: that one's answer comes first.
        guard !toMine, draft == nil else { return false }
        // Nor what no draft can be made of now (`draftTurn`).
        guard target != nil, phase == .editing, startedFrom != nil, saveState != nil, !draftSession.unread else { return false }
        editor.view?.unmarkText()
        draftTimer.flush { draftTurn() }
        await DraftLane.settled()
        return !draftNotKept && !awaited()
    }

    /* A save is out and the lock still waits for it; it is asked for again when the save settles, or once it waited long enough. */
    private func awaited() -> Bool {
        guard let rest = underWay.holds() else { return false }
        Task {
            try? await Task.sleep(for: rest)
            await AppLock.shared.settle()
        }
        return true
    }

    fileprivate func saveSettled() {
        saving = false
        // A lock that waited for this goes on.
        if underWay.settled() { Task { await AppLock.shared.settle() } }
    }

    /*
     * What a lookup's answer makes of the draft: an offer, nothing (none, or the file holds its text, which drops it), or no
     * answer (`unread`: the quiet line, and no draft written until a lookup answers).
     */
    fileprivate func answered(_ looked: DraftLookup, file: Opened, text: String, versionId: String?) -> PendingDraft? {
        switch looked {
        case .absent:
            draftSession.unread = false
            return nil
        case .unavailable:
            draftSession.unread = true
            draftNotKept = true
            return nil
        case .found(let kept):
            draftSession.unread = false
            switch DraftRules.offer(kept, openedVersionId: versionId, openedText: text) {
            case .same:
                removeDraft(of: file, force: true)
                return nil
            case let kind:
                return PendingDraft(draft: kept, kind: kind, openedVersionId: versionId, file: file)
            }
        }
    }

    /* The lookup asked again, weighed against the text as last opened or saved; answered, the turn runs. */
    fileprivate func lookAgain(_ file: Opened) {
        let vault = store.vault
        Task {
            let looked = await DraftLane.read { await vault.readDraft(of: file) }
            guard !ending, target?.ref == file.ref, draft == nil else { return }
            if let late = answered(looked, file: file, text: savedText, versionId: startedFrom) {
                draft = late
                offering = true
                return
            }
            if !draftSession.unread {
                draftNotKept = false
                draftTurn()
            }
        }
    }

    /*
     * The file's draft deleted, in order after any write asked for before: one this session owns, or (`force`) one the
     * person discarded or the file already holds.
     */
    fileprivate func removeDraft(of file: Opened, force: Bool = false) {
        let vault = store.vault
        // Decided in the lane, after the writes asked before: one still landing counts as owned.
        draftSession.remove(force: force) { await vault.removeDraft(of: file) }
    }

    /*
     * Restore: the draft's text in place of the opened one as an unsaved edit (Undo goes back), in the format it was typed
     * under. Someone saved since: the stale choices at once, and a save still starts from the draft's version, so nothing
     * lands over theirs without asking.
     */
    fileprivate func restoreDraft() {
        guard let pending = draft, let state = saveState else { return }
        draft = nil
        let found = pending.draft
        saveState = TextEditing.SaveState(format: found.frame.format, text: state.text, bytes: state.bytes)
        format = found.frame.format
        if pending.kind == .stale { startedFrom = found.frame.baseVersionId }
        // Its text is this session's from here, and the draft too; read from another version than the one just opened,
        // its source can't be checked now.
        draftSession.adopt()
        contentUnknown = !(found.sourceVersionId != nil && found.sourceVersionId == textSource.versionId)
        textSource = TextSource(versionId: found.sourceVersionId,
                                known: found.sourceVersionId != nil && found.sourceVersionId == textSource.versionId)
        editor.replaceAll(found.text, selection: found.selection)
        // A table's draft brings the dialect it was typed under (the file may have changed since); a draft without one is
        // plain text, never saved in the dialect of the version open now.
        table = TableEditing.restored(found.table, over: table)
        if table == nil { showTable = false }
        tableDoc = nil
        tableFitsNow = table != nil
        if recheckTable(), showTable { _ = currentTable() }
        edited = !TextEditing.same(found.text, savedText)
        scroll.revision += 1
        if sideBySide { render() }
        if pending.kind == .stale {
            stale = StaleVersion(currentVersionId: pending.openedVersionId)
            choosing = true
        }
    }

    /* Discard: the draft goes, nothing more is asked; the text stays as the file holds it. */
    fileprivate func discardDraft() {
        guard let pending = draft else { return }
        draft = nil
        removeDraft(of: pending.file, force: true)
    }
}

/* The version a session's text was first read from, and whether it is the one read now (SaveSources' content verdict). */
struct TextSource {
    let versionId: String?
    let known: Bool
}

/* A draft found at the first open: what it holds, how it is restored, and the file and version it opened at. */
struct PendingDraft {
    let draft: Draft
    let kind: DraftOffer
    let openedVersionId: String?
    let file: Opened
}

/*
 * An open editor's work, held by the store (DriveStore.editorWork) so a rebuild of the screens loses none of it: the
 * file it was opened on, the text box (the view itself, with its text, cursor, scroll and undo), and its state.
 */
typealias EditorWork = ParkedEdit<TextBox, EditorState>

/* What an editor knows besides its text: the file, the version its text started from, the baseline and the format. */
struct EditorState {
    enum Held {
        case editing
        case readOnly(TextReadOnly, String?)
    }

    let held: Held
    let loadFrom: Opened?
    let target: Opened
    let startedFrom: String?
    let saveSession: SaveSession
    let source: Opened?
    let destination: EditDestination
    let marked: Opened?
    let savedText: String
    let saveState: TextEditing.SaveState?
    let format: TextFormat?
    let edited: Bool
    let status: String?
    let previewing: Bool
    /* "Discard your changes?" was open. */
    let askingLeave: Bool
    /* The draft offer was up, unanswered: up again in the editor presented after the rebuild. */
    let draft: PendingDraft?
    let draftSession: DraftSession
    let textSource: TextSource
    /* The table's dialect, found when the file opened (TableEditing), and whether the Table tab showed. */
    let table: TableOpened?
    let showingTable: Bool
}

/* Saves are off while access is unconfirmed: said once, with Try again (the shares' listing or the family's check). Both editors'. */
struct AccessUnsureNote: View {
    let file: Opened
    @Environment(DriveStore.self) private var store
    @Environment(\.dynamicTypeSize) private var typeSize
    /* Nothing has failed while the first check is on its way: only one that takes this long is worth a word. */
    @State private var waited = false

    var body: some View {
        VStack(spacing: 0) { if waited || !store.accessAwaited(file) { line } }
            .task {
                try? await Task.sleep(for: .seconds(5))
                if !Task.isCancelled { waited = true }
            }
    }

    @ViewBuilder private var line: some View {
        // At the largest sizes the button stands below: beside it the line was cut before it said that nothing is saved.
        let row = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: Alpine.Space.s2)) : AnyLayout(HStackLayout(spacing: Alpine.Space.s3))
        row {
            Text(EditorWords.accessUnsure)
                .font(Theme.Text.footnote)
                .foregroundStyle(Alpine.inkMuted)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
            Button(EditorWords.tryAgain) {
                let file = file
                Task { await store.recheckEditorAccess(file) }
            }
            .font(Theme.Text.footnote)
            .tint(Alpine.primary)
        }
        .padding(.horizontal, Alpine.Space.s4).padding(.vertical, Alpine.Space.s2)
        .background(Alpine.surface)
    }
}

/* The editor's words, the web's (text-editor.tsx editorWords). */
enum EditorWords {
    static let edit = "Edit"
    static let save = "Save"
    static let saving = "Saving"
    static let saved = "Saved"
    static func savedCopy(_ name: String) -> String { "Saved as “\(name)”" }
    static let saveFailed = "This couldn’t be saved. Try again."
    /* What went wrong with a save. A run's "nothing was kept" speaks of files it made; here the work is still in the editor. */
    static func saveFailure(_ error: Error) -> String {
        guard let words = ErrorWords.say(error, otherwise: saveFailed), words != SaveRuns.failed else { return saveFailed }
        return words
    }
    static let failed = "This file couldn’t be opened for editing."
    static let tryAgain = "Try again"
    static let close = "Close"
    static let staleTitle = "This file changed"
    static let staleText = "Someone saved a newer version. Yours isn’t saved yet."
    static let goneTitle = "This file was moved or deleted"
    static let goneText = "Your changes aren’t saved. Save them as a new file."
    static let onTop = "Save on top"
    static let copy = "Save as a copy"
    static let toMine = "Save to My files"
    static let theirs = "Open theirs"
    static let cancel = "Cancel"
    static let discardTitle = "Discard your changes?"
    static let theirsText = "The newer version opens. Your changes are lost."
    static func leaveText(_ name: String) -> String { "Your changes to “\(name)” aren’t saved." }
    static let discard = "Discard changes"
    static let finishing = "Finishing your save, then closing"
    static let keepEditing = "Keep editing"
    static let show = "Show"
    static let source = "Source"
    static let preview = "Preview"
    static let previewTooLong = "Too long to preview while you edit."
    static let accessUnsure = "Your access couldn’t be checked, so you can’t save yet."
    /* Why nothing saves any more: the share ended, or lets this person only view. */
    static func ended(_ access: EditAccess, name: String) -> String? {
        switch access {
        case .ended: "“\(name)” is no longer shared with you."
        case .viewOnly: "You can only view “\(name)” now."
        case .allowed, .uncertain, .lost: nil
        }
    }
    static func restoreOffer(_ when: String) -> String { "Restore your unsaved changes from \(when)" }
    static let restore = "Restore"
    static let discardDraft = "Discard"
    static let draftNotKept = "Your unsaved changes couldn’t be kept on this device."
}

private extension View {
    /* Kept in place but out of sight, touch and VoiceOver (the text view under the preview keeps its text and undo). */
    func hiddenWhile(_ hidden: Bool) -> some View {
        opacity(hidden ? 0 : 1).allowsHitTesting(!hidden).accessibilityHidden(hidden)
    }
}

/*
 * The text view the editor holds: read only at save, never copied into SwiftUI state on every
 * keystroke (an 8 MiB file would be copied each time). `drop` empties it, so no text outlives the screen.
 */
@MainActor final class TextBox {
    /*
     * Held strongly while the editor is open: when a rebuild tears the screen down (EditorWork), the editor presented
     * again takes this very view back, with its text, cursor, scroll and undo. Let go by forget.
     */
    var view: UITextView?
    /* The keyboard is up in it. */
    var focused = false
    /* When editing last ended. A rebuild's dismissal ends it a moment before the editor is presented again. */
    var endedEditing: Date?
    /* Whether the keyboard was up when the screens were torn down: up, or put away by the teardown itself just now. */
    var keyboardWasUp: Bool {
        focused || endedEditing.map { Date().timeIntervalSince($0) < 1 } ?? false
    }
    /* The text the view opens with, until it has one. */
    private(set) var opening = ""

    var text: String { view?.text ?? opening }

    /* Moved on by every replacement of the whole text (open, Open theirs, a drop): line indexes of the old text are stale. */
    private(set) var changes = 0

    /* A version's text in the view (the first open, Open theirs): written as it is (TextStorageWrite), nothing to undo. */
    func open(_ text: String) {
        opening = text
        if let view { TextStorageWrite.set(view, text) }
        changes += 1
    }

    /* The whole text replaced as one edit the person can undo (a draft restored), with its selection put back. */
    func replaceAll(_ text: String, selection: DraftSelection?) {
        guard let view else {
            opening = text
            changes += 1
            return
        }
        // Written as it is (TextStorageWrite): the input system never curls a restored file's quotes.
        TextStorageWrite.replace(view, NSRange(location: 0, length: view.textStorage.length), with: text)
        changes += 1
        guard let selection else { return }
        let length = (view.text as NSString).length
        let from = min(Int(selection.from), length)
        let to = min(Int(selection.to), length)
        view.selectedRange = NSRange(location: min(from, to), length: abs(to - from))
        view.scrollRangeToVisible(view.selectedRange)
    }

    /* A table edit is being made to the text: its change is the table's, so the table it was made in stays current. */
    private(set) var applyingTable = false

    /*
     * A table's change (UTF-16 units, as the text view counts them) made to the text as one edit the person can undo. The
     * table's line breaks are LF already, so nothing in it is converted on the way in.
     */
    func apply(_ change: TableChange) {
        // The table's own change: the text view tells it as a change, which is not typing in the Text tab.
        applyingTable = true
        defer { applyingTable = false }
        guard let view else {
            opening = TableEditing.applied(change, to: opening)
            return
        }
        TextStorageWrite.replace(view, TableEditing.range(of: change), with: change.insert)
    }

    /* Emptied, the view kept (Open theirs puts their text in it). */
    func drop() {
        opening = ""
        view?.text = ""
        view?.undoManager?.removeAllActions()
        changes += 1
    }

    /* Emptied and let go: the editor ended, or its held work did. */
    func forget() {
        drop()
        view = nil
        focused = false
        endedEditing = nil
    }

    /* The keyboard goes (the preview takes nothing typed). */
    func endEditing() {
        view?.resignFirstResponder()
    }
}

/*
 * UITextView as a SwiftUI view: monospaced at the reader's text size, wrapped, no autocorrection,
 * capitals, smart punctuation, predictions or Writing Tools (each would change what the person
 * didn't type, or send their words to a model). A line break typed or pasted goes in as LF; a save
 * writes each as the file's own line break.
 */
struct PlainTextView: UIViewRepresentable {
    let box: TextBox
    let text: String
    let editable: Bool
    let onChange: () -> Void
    /* It scrolled: the side-by-side preview follows a person's scroll (EditorScroll). */
    var onScroll: (UIScrollView) -> Void = { _ in }

    func makeCoordinator() -> Coordinator { Coordinator(onChange: onChange, onScroll: onScroll) }

    func makeUIView(context: Context) -> UITextView {
        // The editor presented again after a rebuild: the same view, moved here, as it was.
        if let held = box.view {
            held.removeFromSuperview()
            held.delegate = context.coordinator
            held.isEditable = editable
            context.coordinator.box = box
            // The cursor stays where it was (the view keeps its selection); the keyboard comes back once it is on screen.
            (held as? EditorTextView)?.focusOnWindow = box.keyboardWasUp
            return held
        }
        let view = EditorTextView.protected()
        view.backgroundColor = UIColor(Alpine.ground)
        view.alwaysBounceVertical = true
        view.keyboardDismissMode = .interactive
        view.textContainerInset = UIEdgeInsets(top: 12, left: 12, bottom: 24, right: 12)
        view.isEditable = editable
        view.text = text
        view.delegate = context.coordinator
        view.accessibilityLabel = editable ? "Text" : "Text, read only"
        box.view = view
        context.coordinator.box = box
        return view
    }

    func updateUIView(_ view: UITextView, context: Context) {
        context.coordinator.onChange = onChange
        context.coordinator.onScroll = onScroll
        view.isEditable = editable
        if box.view !== view { box.view = view }
    }

    final class Coordinator: NSObject, UITextViewDelegate {
        var onChange: () -> Void
        var onScroll: (UIScrollView) -> Void
        weak var box: TextBox?
        init(onChange: @escaping () -> Void, onScroll: @escaping (UIScrollView) -> Void) {
            self.onChange = onChange
            self.onScroll = onScroll
        }

        func textViewDidChange(_ textView: UITextView) { onChange() }

        func scrollViewDidScroll(_ scrollView: UIScrollView) { onScroll(scrollView) }

        func textViewDidBeginEditing(_ textView: UITextView) { box?.focused = true }

        // A rebuild's dismissal ends editing first, a moment before the view comes back: see TextBox.keyboardWasUp.
        func textViewDidEndEditing(_ textView: UITextView) {
            box?.focused = false
            box?.endedEditing = Date()
        }

        func textView(_ textView: UITextView, shouldChangeTextIn range: NSRange, replacementText text: String) -> Bool {
            guard TextEditing.hasCarriageReturn(text) else { return true }
            // Put in as LF, as CodeMirror does: the file never gains a carriage return from the phone.
            guard let start = textView.position(from: textView.beginningOfDocument, offset: range.location),
                  let end = textView.position(from: start, offset: range.length),
                  let replaced = textView.textRange(from: start, to: end) else { return false }
            textView.replace(replaced, withText: TextEditing.lineFeeds(text))
            return false
        }
    }
}

/*
 * Copy and Cut put the text on this phone's pasteboard only, gone in two minutes, as every copy the app
 * makes is (not Universal Clipboard, not every app that reads the board later).
 */
final class EditorTextView: UITextView {
    /* Moved into the editor presented again after a rebuild with the keyboard up: up again once in its window. */
    var focusOnWindow = false

    /*
     * The editor's text view with its protections (the Text tab's and a table cell's alike): monospaced at the reader's
     * size, no autocorrection, capitals, spell checking, smart punctuation, predictions or Writing Tools, no data
     * detectors; its Copy and Cut local-only and gone in two minutes.
     */
    static func protected() -> EditorTextView {
        let view = EditorTextView(usingTextLayoutManager: true)
        view.font = UIFontMetrics(forTextStyle: .body).scaledFont(for: .monospacedSystemFont(ofSize: 15, weight: .regular))
        view.adjustsFontForContentSizeCategory = true
        view.textColor = UIColor(Alpine.ink)
        view.tintColor = UIColor(Alpine.primary)
        view.autocorrectionType = .no
        view.autocapitalizationType = .none
        view.spellCheckingType = .no
        view.smartQuotesType = .no
        view.smartDashesType = .no
        view.smartInsertDeleteType = .no
        view.inlinePredictionType = .no
        view.writingToolsBehavior = .none
        view.dataDetectorTypes = []
        return view
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        guard window != nil, focusOnWindow else { return }
        focusOnWindow = false
        // After the presentation settles: asked while the cover is still sliding in, UIKit refuses it.
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) { [weak self] in
            guard let self, self.window != nil else { return }
            self.becomeFirstResponder()
        }
    }

    override func copy(_ sender: Any?) {
        guard let range = selectedTextRange, let text = text(in: range), !text.isEmpty else { return }
        UIPasteboard.general.setItems([["public.utf8-plain-text": text]], options: [.localOnly: true, .expirationDate: Date().addingTimeInterval(120)])
    }

    override func cut(_ sender: Any?) {
        guard isEditable, let range = selectedTextRange, !range.isEmpty else { return }
        copy(sender)
        replace(range, withText: "")
    }
}

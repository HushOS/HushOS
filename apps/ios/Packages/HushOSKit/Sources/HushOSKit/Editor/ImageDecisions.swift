import Foundation
import Observation

/*
 * The image editor's one way from an edit to its save (docs/editing-design.md, "As built: the photo's details"): where
 * the edit takes something away, the server is asked first, every time, which versions the file has now and who can open
 * it, with the edit frozen meanwhile. A close, a lock, another session or the screen going lets go of it, and its answer then does
 * nothing, however late it comes: a save never lands behind "Discard your changes?". The web's `decide`
 * (image-editor.tsx), Android's ImageEdit.decide.
 */
@MainActor @Observable public final class ImageDecisions {
    /* The edit: its marks with Undo, what is being typed or dragged, and Remove location and camera details. */
    public var marking = ImageMarking(width: 1, height: 1)
    /* The session's saves. */
    public var state = ImageSaveState(apart: false, width: 1, height: 1, hasLocation: false, versionId: nil)
    /* The server is being asked about the file. */
    public private(set) var asking = false
    @ObservationIgnored private var task: Task<Void, Never>?

    public init() {}

    /* What the server says of the file a save writes, now: who can open it, and its versions' ids, newest first (nil: no answer). */
    public struct Now: Sendable {
        public let audience: ImageEditing.Audience
        public let versions: [String]?
        /* Every version it has is this person's to delete, so Replace and delete may be offered; false without an answer. */
        public let mayReplace: Bool
        /* The file's changes as that list was read (`FileVersions.changes`): what a Replace and delete is held to. */
        public let changes: Int?

        public init(audience: ImageEditing.Audience, versions: [String]?, mayReplace: Bool, changes: Int? = nil) {
            self.audience = audience
            self.versions = versions
            self.mayReplace = mayReplace
            self.changes = changes
        }
    }
    /* `versions`: whether the list is needed. Throws when its session is refused: nothing is left to decide. */
    public typealias Ask = @MainActor (_ versions: Bool) async throws -> Now

    /* What a save that met someone else's newer version, or its folder gone, was: for Save on top, and for a copy's name. */
    public enum Attempt: Equatable, Sendable {
        case version
        case newFile(EditedMark)
        case replace(ImageEditing.Reason)
    }

    /* What a save asks; `who` could have opened the original, as asked for this question. `onTopOf`: after a stale save. */
    public struct Question: Equatable, Sendable {
        public let reason: ImageEditing.Reason
        public let who: String?
        public let onTopOf: String?
        /* Whether Replace and delete is one of its answers. */
        public let mayReplace: Bool
        /* The file's changes as they were for this question. Unknown: nothing is deleted. */
        public var changes: Int? = nil
    }

    public enum Step: Equatable, Sendable {
        case version(onTopOf: String?)
        case newFile(EditedMark)
        case ask(Question)
        /* Replace and delete was chosen before the stale answer: straight to its confirmation, over their version's history. */
        case confirm(Question)
    }

    /*
     * Save, over the version the session is at: nothing while one is asked about or on its way. `mine`: into the person's own
     * files, a new file always, so nothing is asked and its name says what a question would be about.
     */
    public func save(over current: String?, mine: Bool = false, ask: @escaping Ask, go: @escaping @MainActor (Step) -> Void) {
        guard !marking.list.frozen, state.changed(marking.edit) else { return }
        decide(nil, over: current, onTopOf: nil, mine: mine, ask: ask, go: go)
    }

    /*
     * Save on top, of the same edit, on `theirs`. Asked about again: their version is in the history now, and the file may
     * have been shared while the choices were up.
     */
    public func saveOnTop(of theirs: String, after attempt: Attempt, ask: @escaping Ask, go: @escaping @MainActor (Step) -> Void) {
        decide(attempt, over: theirs, onTopOf: theirs, mine: false, ask: ask, go: go)
    }

    private func decide(_ attempt: Attempt?, over: String?, onTopOf: String?, mine: Bool, ask: @escaping Ask,
                        go: @escaping @MainActor (Step) -> Void) {
        guard !asking else { return }
        // What is being typed or dragged is taken into it, and from here nothing changes it.
        let edit = marking.ask()
        let step = { [state] (now: Now) -> Step in
            // A version somebody else wrote meanwhile can't be deleted: asked again, with a new file as the answer.
            if case .replace(let reason) = attempt {
                let question = Question(reason: reason, who: now.audience.who, onTopOf: onTopOf, mayReplace: now.mayReplace, changes: now.changes)
                return now.mayReplace ? .confirm(question) : .ask(question)
            }
            switch state.plan(edit, shared: now.audience.shared, behind: state.behind(now.versions, over: over), newFile: mine) {
            case .version: return .version(onTopOf: onTopOf)
            case .newFile(let mark): return .newFile(mark)
            case .ask(let reason):
                return .ask(Question(reason: reason, who: now.audience.who, onTopOf: onTopOf, mayReplace: now.mayReplace, changes: now.changes))
            }
        }
        // Nothing an edit can take away is taken away: nothing to ask, and nobody is waited for.
        if attempt == nil || attempt == .version, !state.removes(edit) { return go(step(Now(audience: .unknown, versions: nil, mayReplace: false))) }
        asking = true
        // A new file leaves nothing behind it but the original it is beside, which its name speaks of.
        let apart = state.apart || mine
        task = Task {
            let now = try? await ask(!apart)
            guard !Task.isCancelled else { return }
            guard let now else { return letGo() }
            asking = false
            go(step(apart ? Now(audience: now.audience, versions: over.map { [$0] }, mayReplace: false) : now))
        }
    }

    /* Nothing asked any more; the edit is free again. */
    public func letGo() {
        guard asking else { return }
        task?.cancel()
        asking = false
        marking.answered()
    }

    /* What a close does now, with no save on its way: one still asked about is let go of first. */
    public func close() -> ImageSaveState.Close {
        letGo()
        return state.close(marking.edit)
    }
}

extension Vault {
    /*
     * What the server says now of the file a save is about to write (the one opened, or a copy made since). No answer, someone
     * else's place or a family folder is possibly shared, and no list of versions is one that may show anything. Only a refusal
     * of the session is thrown: the save has none to go on under.
     */
    public func asked(of file: Opened, family: Bool, versions: Bool,
                      firstName: @escaping @Sendable (ShareView.Grantee) -> String) async throws -> ImageDecisions.Now {
        func answer<T>(_ ask: () async throws -> T) async throws -> T? {
            do { return try await ask() } catch {
                if endsSession(error) { throw error }
                return nil
            }
        }
        let audience = family ? nil : try await answer { try await sharingNow(of: file, firstName: firstName) }
        let listed = versions ? try await answer { try await versionsNow(of: file.ref) } ?? nil : nil
        return ImageDecisions.Now(audience: audience ?? .unknown, versions: listed?.versions.map(\.id),
                                  mayReplace: ImageClean.mayReplaceOriginal(listed?.versions), changes: listed?.changes)
    }

    /*
     * Who can open a file of the own drive as its server says now: its folders and what is shared, both asked for this,
     * never what this phone last heard (another device may have shared it, or moved a folder above it into a shared one).
     */
    public func sharingNow(of file: Opened, firstName: @Sendable (ShareView.Grantee) -> String) async throws -> ImageEditing.Audience {
        let workspace = try await loadWorkspace().workspaceId
        guard let parent = file.node.parentId, file.node.workspaceId.lowercased() == workspace.lowercased() else { return .unknown }
        async let listing = api.children(of: parent, workspaceId: file.node.workspaceId, after: nil)
        let index = try await sharingIndex()
        let above = try await listing
        let folders = Dictionary((above.ancestors + [above.folder]).map { ($0.id, $0.parentId) }, uniquingKeysWith: { first, _ in first })
        return ImageEditing.audience(of: file.id, in: parent, folders: folders, entry: { index.entries[$0] }, firstName: firstName)
    }
}

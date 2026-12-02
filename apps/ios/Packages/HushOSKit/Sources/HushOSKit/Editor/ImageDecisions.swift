import Foundation
import Observation

/*
 * The image editor's one way from an edit to its save (docs/editing-design.md, "As built: the photo's details"): where
 * who can open the file decides how a save goes, or will be named, that is asked of the server first, every time, with
 * the edit frozen meanwhile. A close, a lock, another session or the screen going lets go of it, and its answer then does
 * nothing, however late it comes: a save never lands behind "Discard your changes?". The web's `decide`
 * (image-editor.tsx), Android's ImageEdit.decide.
 */
@MainActor @Observable public final class ImageDecisions {
    /* The operations, what Undo took back and Remove location and camera details. */
    public var list = ImageEditList()
    /* The session's saves. */
    public var state = ImageSaveState(heic: false, hasLocation: false)
    /* Who can open the file is being asked. */
    public private(set) var asking = false
    @ObservationIgnored private var task: Task<Void, Never>?

    public init() {}

    /* What a save that met someone else's newer version was, for Save on top. */
    public enum Attempt: Equatable, Sendable {
        case version
        case replace(ImageEditing.Reason)
    }

    /* What a save asks; `who` could have opened the original, as asked for this question. `onTopOf`: after a stale save. */
    public struct Question: Equatable, Sendable {
        public let reason: ImageEditing.Reason
        public let who: String?
        public let onTopOf: String?
    }

    public enum Step: Equatable, Sendable {
        case version(onTopOf: String?)
        case newFile(EditedMark)
        case ask(Question)
        /* Replace and delete was chosen before the stale answer: straight to its confirmation, over their version's history. */
        case confirm(Question)
    }

    /* Save: nothing while one is asked about or on its way. */
    public func save(who: @escaping @MainActor () async -> ImageEditing.Audience, go: @escaping @MainActor (Step) -> Void) {
        guard !list.frozen, state.changed(list.edit) else { return }
        decide(nil, onTopOf: nil, who: who, go: go)
    }

    /*
     * Save on top, of the same edit, on `theirs`. Asked about again: their version is behind this save now, whatever was
     * settled before it came, and the file may have been shared while the choices were up.
     */
    public func saveOnTop(of theirs: String, after attempt: Attempt, who: @escaping @MainActor () async -> ImageEditing.Audience,
                          go: @escaping @MainActor (Step) -> Void) {
        decide(attempt, onTopOf: theirs, who: who, go: go)
    }

    private func decide(_ attempt: Attempt?, onTopOf: String?, who: @escaping @MainActor () async -> ImageEditing.Audience,
                        go: @escaping @MainActor (Step) -> Void) {
        guard !asking else { return }
        let edit = list.ask()
        let step = { (state: ImageSaveState, audience: ImageEditing.Audience) -> Step in
            if case .replace(let reason) = attempt { return .confirm(Question(reason: reason, who: audience.who, onTopOf: onTopOf)) }
            switch state.plan(edit, shared: audience.shared, onTopOf: onTopOf) {
            case .version: return .version(onTopOf: onTopOf)
            case .newFile(let mark): return .newFile(mark)
            case .ask(let reason): return .ask(Question(reason: reason, who: audience.who, onTopOf: onTopOf))
            }
        }
        if attempt == nil || attempt == .version, !state.needsAudience(edit, onTopOf: onTopOf) { return go(step(state, .unknown)) }
        asking = true
        task = Task {
            let audience = await who()
            guard !Task.isCancelled else { return }
            asking = false
            go(step(state, audience))
        }
    }

    /* Nothing asked any more; the edit is free again. */
    public func letGo() {
        guard asking else { return }
        task?.cancel()
        asking = false
        list.answered()
    }

    /* What a close does now, with no save on its way: one still asked about is let go of first. */
    public func close() -> ImageSaveState.Close {
        letGo()
        return state.close(list.edit)
    }
}

extension Vault {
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

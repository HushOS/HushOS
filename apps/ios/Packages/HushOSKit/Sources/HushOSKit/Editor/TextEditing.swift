import Foundation
import HushOSCore

/*
 * Editing 1a and 1b on the phone (docs/editing-design.md sections 1 and 3, the web's lib/editor/text-edit.ts
 * and lib/editor/text-save.ts): which files the text editor opens, whether it may change them, the bytes a
 * save writes, and how a save goes through the save path (SaveRuns.swift), never a second one.
 *
 * A file opens for editing only when what the editor saves is the file byte for byte except for the
 * edit, in its own encoding (UTF-8 with or without a byte order mark, UTF-16 with one), byte order
 * mark and line breaks (LF or CRLF; a mixed file keeps its majority on an edit): the core decides and
 * writes (text_edit.rs, held to the web by fixtures/text-edit-cases.json). Anything else opens
 * read-only with a note, never transcoded.
 */
public enum TextEditing {
    /* The largest file the editor opens for editing (8 MiB, the web's text preview limit). */
    public static var limit: UInt64 { textEditLimit() }

    /* A file the editor opens, by its name and recorded type (the bytes decide after that). */
    public static func opens(name: String, mime: String?) -> Bool { textEditableKind(name: name, mime: mime) }

    public static func opens(_ item: Opened) -> Bool {
        !item.isFolder && item.node.currentVersion != nil && opens(name: item.name, mime: item.metadata.mime)
    }

    /*
     * A file of no kind the editor knows by name whose bytes read as text (an extensionless README):
     * offered Edit as the web's viewer offers it after its sniff. Text the editor can't keep exactly
     * still opens, read-only, with its note; binary and other encodings don't.
     */
    /*
     * The same for a file on this phone, read no further than the editor would take (limit + 1 bytes):
     * a file of unknown size is never read whole to find out.
     */
    public static func readsAsText(fileAt url: URL) -> Bool {
        guard let handle = try? FileHandle(forReadingFrom: url) else { return false }
        defer { try? handle.close() }
        // nil is a clean end of file (an empty file); a read that fails is no answer, and says no. (Not `try?`, which would
        // fold the two together.)
        let bytes: Data
        do { bytes = try handle.read(upToCount: Int(limit) + 1) ?? Data() } catch { return false }
        guard UInt64(bytes.count) <= limit else { return false }
        return readsAsText(bytes)
    }

    public static func readsAsText(_ bytes: Data) -> Bool {
        switch textReadOnly(bytes: bytes) {
        case nil, .lineEndings: true
        default: false
        }
    }

    /* What each read-only reason says, in the web's words. */
    public static func words(_ reason: TextReadOnly) -> String {
        switch reason {
        case .tooLarge: "This file is too large to edit here."
        case .encoding: "HushOS can’t edit this file without changing it."
        case .binary: "Only plain text can be edited here."
        case .lineEndings: "HushOS can’t edit this file without changing it."
        }
    }

    /* What the editor says of a file that mixes line endings, in the web's words: an edit writes them all one way. */
    public static func mixedNote(_ format: TextFormat) -> String? {
        guard format.mixed else { return nil }
        return "This file mixes line endings; saving uses \(format.lineEnding == .crlf ? "Windows (CRLF)" : "Unix (LF)")."
    }

    public enum Open: Equatable, Sendable {
        /* Without the byte order mark, every line break as LF. */
        case editable(String, TextFormat)
        /* The text is shown when it decodes (never past the limit, never binary, never a guess at another encoding), and never saved. */
        case readOnly(TextReadOnly, String?)
    }

    /* The bytes as the editor holds them, as the core reads them. */
    public static func open(_ data: Data) -> Open {
        switch textOpen(bytes: data) {
        case .editable(let format, let text): .editable(text, format)
        case .readOnly(let reason, let text): .readOnly(reason, text)
        }
    }

    /*
     * One editing session's saves, as on the web (lib/editor/text-edit.ts SaveState) and held to the same fixture (`sessions`): the
     * format found when the file opened, kept for the whole session (a save that removed every line break still writes CRLF
     * for the next one typed; a text grown past the limit still saves), and the text and bytes last opened or saved, which
     * only answer "nothing changed".
     */
    public struct SaveState: Equatable, Sendable {
        public let format: TextFormat
        public private(set) var text: String
        public private(set) var bytes: Data

        /* The session of `bytes`, already opened as `text` in `format`: never decoded a second time. */
        public init(format: TextFormat, text: String, bytes: Data) {
            self.format = format
            self.text = text
            self.bytes = bytes
        }

        /* The session of bytes that open for editing; nil when they open read-only. */
        public init?(opening data: Data) {
            guard case .editable(let text, let format) = TextEditing.open(data) else { return nil }
            self.init(format: format, text: text, bytes: data)
        }

        /* What a save writes for `text`: the bytes last opened or saved while the text is still theirs, else the text in the session's format. */
        public func bytes(for text: String) -> Data {
            TextEditing.same(text, self.text) ? bytes : textEncode(format: format, text: text)
        }

        /* After a save of `text` landed as `bytes`: what the next one compares with. */
        public func saved(_ text: String, as bytes: Data) -> SaveState {
            var next = self
            next.text = text
            next.bytes = bytes
            return next
        }
    }

    /*
     * A line break typed or pasted into the system's text view, as the editor keeps it: CRLF and a
     * lone CR become LF, as CodeMirror does on the web; a save writes each one as the file's line
     * break. Looked for as a byte: Swift takes "\r\n" for one Character, so a Character search for
     * "\r" never finds it there.
     */
    public static func lineFeeds(_ inserted: String) -> String {
        guard hasCarriageReturn(inserted) else { return inserted }
        return inserted.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
    }

    public static func hasCarriageReturn(_ text: String) -> Bool { text.utf8.contains(13) }

    /* Whether two texts are the same bytes: String's == takes "é" and "e" + U+0301 for equal, which a save must not. */
    public static func same(_ a: String, _ b: String) -> Bool { a.utf8.elementsEqual(b.utf8) }

    /* The save's session ended (the screen closed, another sign-in): nothing was started. */
    public struct SessionEnded: Error, Equatable {}

    /* Why a listing can't stand for the file's folder: it answered for another folder or another workspace. */
    public struct WrongFolder: Error, Equatable, WordedError {
        public init() {}
        public var errorDescription: String? { "HushOS answered with a different item, so nothing was saved." }
    }

    /*
     * The file's folder and the file in a listing asked for by the file's own folder and workspace,
     * or WrongFolder when the listing answers for another: a save never goes into a folder the editor
     * didn't open the file from. The file is the row with its id in that same workspace and folder,
     * or nil when it is no longer there.
     */
    /*
     * The folder and file as the vault opened them, held to the editor's file again: the folder must be the
     * file's own (else WrongFolder); a file row the vault swapped for one elsewhere (moved since) is absent
     * from this folder, never adopted.
     */
    public static func held(folder: Opened, file: Opened?, for original: Opened,
                            at destination: EditDestination? = nil) throws -> (folder: Opened, file: Opened?) {
        let at = destination ?? EditDestination(of: original)
        let workspace = at?.workspaceId ?? original.node.workspaceId.lowercased()
        guard let parent = at?.parentId, folder.id == parent, folder.isFolder,
              folder.node.workspaceId.lowercased() == workspace else { throw WrongFolder() }
        guard let file, file.id == original.id, !file.isFolder, file.node.workspaceId.lowercased() == workspace,
              file.node.parentId == parent else { return (folder, nil) }
        return (folder, file)
    }

    /*
     * Whether a row a save or a copy answered with speaks for the editor's text (its header's name and marks): only when
     * it lists the very version that was published (`versionId`), in the editor's folder. A row already showing someone
     * else's newer version, or the file elsewhere, never takes the marks off the version the text is.
     */
    public static func speaksFor(_ row: Opened, versionId: String?, at destination: EditDestination?) -> Bool {
        guard let versionId, let destination else { return false }
        return row.node.currentVersion?.id == versionId && destination.holds(row)
    }

    /*
     * The row later copies are signed as, once `made` landed as `versionId`: the row the text was read from (`source`), or
     * `made` itself where it left that row's drive for the person's own files. It was signed as its source is, and that
     * drive may be closed to them by the next copy (a family's, once they left it).
     */
    public static func signedAs(_ source: Opened, made: Opened, versionId: String?, at destination: EditDestination?) -> Opened {
        let moved = made.node.workspaceId.lowercased() != source.node.workspaceId.lowercased()
        return moved && speaksFor(made, versionId: versionId, at: destination) ? made : source
    }

    public static func target(in listing: Listing, for file: Opened,
                              at destination: EditDestination? = nil) throws -> (folder: NodeView, file: NodeView?) {
        let at = destination ?? EditDestination(of: file)
        let workspace = at?.workspaceId ?? file.node.workspaceId.lowercased()
        guard let parent = at?.parentId, listing.folder.id == parent, listing.folder.isFolder,
              listing.folder.workspaceId.lowercased() == workspace else { throw WrongFolder() }
        let row = listing.children.first {
            $0.id == file.id && $0.workspaceId.lowercased() == workspace && $0.parentId == parent && !$0.isFolder
        }
        return (listing.folder, row)
    }
}

/*
 * Where an editor writes: the workspace and folder it opened its file in, fixed at open (a copy goes into
 * that same folder). Never taken from a row a save or a copy answers with afterwards: a completion
 * answered again, or a row this device adopts, may already show the file moved elsewhere, and the next
 * save then finds it gone from here (the moved-file case), never writes where it went.
 */
public struct EditDestination: Equatable, Sendable {
    public let workspaceId: String
    public let parentId: String

    public init?(of file: Opened) {
        guard let parent = file.node.parentId else { return nil }
        workspaceId = file.node.workspaceId.lowercased()
        parentId = parent
    }

    /* The folder `file` was opened in, by a draft: it may be in another by now. */
    public init?(of file: Opened, parent: String?) {
        guard let parent else { return nil }
        (workspaceId, parentId) = (file.node.workspaceId.lowercased(), parent)
    }

    /* Into `folder`: the top of the person's own files, once the file's folder is no longer theirs to open. */
    public init(in folder: Opened) { (workspaceId, parentId) = (folder.node.workspaceId.lowercased(), folder.id) }

    /* Whether `row` is a file in this folder of this workspace: only then may it set the version a save goes on from. */
    public func holds(_ row: Opened) -> Bool {
        !row.isFolder && row.node.workspaceId.lowercased() == workspaceId && row.node.parentId == parentId
    }
}

/*
 * One text editor's session (Editing 1a): the vault it opened under and which opened text is on
 * screen. Every save, copy and Open theirs takes a token before its first wait and asks it right
 * before a run starts and before anything it found reaches the screen: the editor closed, another
 * session (a sign-out and in, another account), or Open theirs since, and the work publishes nothing.
 */
@MainActor public final class EditSession<Owner: AnyObject> {
    public struct Token: @unchecked Sendable {
        /* The vault the work runs under: the one the editor opened with. */
        public let owner: Owner
        fileprivate let opening: Int
    }

    private var owner: Owner?
    private var opening = 0
    public private(set) var closed = false

    public init() {}

    /* A token for work beginning now under `current` (the store's vault); nil once closed or under another one. */
    public func take(_ current: Owner) -> Token? {
        if owner == nil { owner = current }
        guard !closed, let owner, owner === current else { return nil }
        return Token(owner: owner, opening: opening)
    }

    /* Whether work begun with `token` may go on: not closed, the same vault, the same opened text, its task not cancelled. */
    public func live(_ token: Token, current: Owner) -> Bool {
        !closed && !Task.isCancelled && owner === token.owner && token.owner === current && opening == token.opening
    }

    /* Another text opened (Open theirs): earlier work publishes nothing over it. */
    public func reopened() { opening += 1 }

    /* The editor closed, or its session ended: nothing of it goes on. */
    public func close() { closed = true }
}

/*
 * An editing session's saves (docs/editing-design.md section 3; the web's text-save.ts EditSession): a random id, the
 * version its last save published (nil before one, or when it couldn't be told) and when. The first save in a session is a
 * new version; a later one amends the session's version while it is still the one the save starts from. Ten minutes without
 * a save ends a session: the next save starts a new one. Opening a version (Open theirs included) and a copy start one too.
 */
public struct SaveSession: Equatable, Sendable {
    public let id: String
    public let version: String?
    public let savedAt: Date?

    /* How long a session lasts without a save; the server takes an amend for an hour. */
    public static let idle: TimeInterval = 10 * 60

    public init(id: String = UUID().uuidString.lowercased(), version: String? = nil, savedAt: Date? = nil) {
        self.id = id
        self.version = version
        self.savedAt = savedAt
    }

    /*
     * What a save from `startedFrom` at `now` sends: the session it is in (this one, or a new one once ten minutes passed
     * since the last save) and the session's version it amends, only ever the version the save starts from. Save on top
     * starts from someone else's version: a new version in the same session, which the saves after it amend.
     */
    public func save(from startedFrom: String?, at now: Date) -> (session: SaveSession, send: EditSessionSave) {
        let idle = version != nil && savedAt.map { now.timeIntervalSince($0) >= Self.idle } == true
        let using = idle ? SaveSession() : self
        let amends = using.version != nil && using.version == startedFrom ? using.version : nil
        return (using, EditSessionSave(id: using.id, amends: amends))
    }

    /* After a save in this session published `versionId` at `now`: the version the next save amends. */
    public func saved(_ versionId: String?, at now: Date) -> SaveSession {
        SaveSession(id: id, version: versionId, savedAt: now)
    }
}

/* What a save did: a new version, or someone else's version is current (nil: the file is gone). */
public enum TextSaved: Equatable, Sendable {
    /* `versionId`: the version this save published, as minted; nil when not known (the next save then asks the stale question). */
    case saved(Opened, versionId: String?)
    case stale(currentVersionId: String?)
}

/* A copy saved: the new file, and its version as minted (nil when not known). */
public struct TextCopy: Equatable, Sendable {
    public let file: Opened
    public let versionId: String?
}

/*
 * The editor's saves over the save path. `start` makes the run (SaveRun.start over the vault in the
 * app; a stand-in in tests).
 */
public enum TextSave {
    public typealias Start = @Sendable (_ targets: [Opened], _ results: [PlannedResult]) async throws -> SaveRun

    /* The app's runs: over the vault, with this account's journal. `room`: what the editor's Close gives up a wait for room with. */
    public static func runs(_ writer: SaveRunWriter, room: RoomPause) -> Start {
        { targets, results in try await SaveRun.start(writer: writer, targets: targets, results: results, waiting: room) }
    }

    /*
     * Ends a run whose result is in: its row goes. A row this phone wouldn't update is asked again
     * (never the upload); past the tries the run is cancelled, which keeps what landed and lets the
     * run go, its row settled at the next open. Never throws: what was saved stays saved.
     */
    @discardableResult
    public static func end(_ run: SaveRun, tries: Int = 3, pause: @Sendable (Int) async -> Void = { try? await Task.sleep(for: .milliseconds(250 * $0)) }) async -> Bool {
        for attempt in 1 ... tries {
            do {
                try await run.finish()
                return true
            } catch {
                if attempt < tries { await pause(attempt) }
            }
        }
        _ = await run.cancel()
        return false
    }

    /*
     * Save, and Save on top: a new version of `file` holding `bytes` (SaveState.bytes), unless the file
     * moved on from `startedFrom` (Save on top passes the version current now); in an editing session
     * (`session`, SaveSession.save) a later save amends the session's version. Planned as those bytes
     * with no thumbnail, signed as the person's own writing.
     */
    public static func version(_ bytes: Data, of file: Opened, in folder: Opened, startedFrom: String?, start: Start,
                               session: EditSessionSave? = nil,
                               stillOn: @escaping @Sendable () async -> Bool = { true },
                               pause: (@Sendable (Int) async -> Void)? = nil) async throws -> TextSaved {
        // Asked last thing before the run starts, and by the run before its bytes go and before the version is made: a save whose session
        // ended, or whose access can't be confirmed any more, makes nothing.
        guard await stillOn() else { throw TextEditing.SessionEnded() }
        let run = try await start([file], [.known(size: UInt64(bytes.count), thumbnail: false)])
        // Starting waited (the room check, the run's record): asked again before any byte goes; the empty run retired.
        guard await stillOn() else {
            if let pause { await end(run, pause: pause) } else { await end(run) }
            throw TextEditing.SessionEnded()
        }
        run.hold(to: stillOn)
        let saved = try await run.version(bytes, of: file, in: folder, startedFrom: startedFrom, sources: .ownWriting, mime: file.metadata.mime,
                                          editSession: session)
        if let pause { await end(run, pause: pause) } else { await end(run) }
        switch saved {
        case .saved(let landed, let versionId): return .saved(landed, versionId: versionId)
        case .stale(let current): return .stale(currentVersionId: current)
        }
    }

    /* Save as a copy: a new file beside `file` under the next free name holding `bytes`, signed as `file` is (`sources`). */
    public static func copy(_ bytes: Data, of file: Opened, in folder: Opened, sources: SaveSources, start: Start,
                            stillOn: @escaping @Sendable () async -> Bool = { true },
                            pause: (@Sendable (Int) async -> Void)? = nil) async throws -> TextCopy {
        guard await stillOn() else { throw TextEditing.SessionEnded() }
        let run = try await start([folder], [.known(size: UInt64(bytes.count), thumbnail: false)])
        guard await stillOn() else {
            if let pause { await end(run, pause: pause) } else { await end(run) }
            throw TextEditing.SessionEnded()
        }
        run.hold(to: stillOn)
        let minted = MintedVersion()
        let made = try await run.file(bytes, name: file.name, mime: file.metadata.mime, sources: sources, in: folder, minted: minted)
        if let pause { await end(run, pause: pause) } else { await end(run) }
        return TextCopy(file: made, versionId: minted.id)
    }
}

/*
 * Who may edit an item seen through shares: the mount covering it, the nearest one up its own
 * workspace's folders (not the widest role anywhere in the workspace). A file shared on its own (the
 * mount is the file itself) isn't edited: its folder can't be listed, and a save needs it.
 */
public enum EditRights {
    /*
     * Whether this person may change an item that isn't a family folder's: their own only when their own
     * workspace is known and is the item's (never assumed before it loads), otherwise through an editor's
     * mount covering it (mayEditShared).
     */
    public static func mayEdit(itemId: String, workspaceId: String, own: String?, roots: [String: String], parent: (String) -> String?) -> Bool {
        if let own, own.lowercased() == workspaceId.lowercased() { return true }
        return mayEditShared(itemId: itemId, roots: roots, parent: parent)
    }

    /*
     * The role of the nearest grant on the item's own chain (the item's own first, then each folder up), as the
     * server picks it: nil when none of the folders known above it is granted. Two shares of one person's drive
     * are two places: an editor's folder never lends its role to what sits in their viewer's folder.
     */
    public static func nearestRole(itemId: String, roots: [String: String], parent: (String) -> String?) -> String? {
        var cursor: String? = itemId
        var steps = 0
        while let id = cursor, steps < 256 {
            if let role = roots[id] { return role }
            cursor = parent(id)
            steps += 1
        }
        return nil
    }

    /*
     * `roots`: the mounts in the item's workspace, by root id, with their roles. `parent`: an item's
     * parent within that same workspace, or nil when not known. True only for an editor's mount that
     * is a folder above the item.
     */
    public static func mayEditShared(itemId: String, roots: [String: String], parent: (String) -> String?) -> Bool {
        // The nearest grant decides the role (the item's own first); a grant on a folder above must exist too, or its
        // folder can't be listed for a save.
        var role: String?
        var folderAbove = false
        var cursor: String? = itemId
        var steps = 0
        while let id = cursor, steps < 256 {
            if let here = roots[id] {
                role = role ?? here
                if id != itemId { folderAbove = true; break }
            }
            cursor = parent(id)
            steps += 1
        }
        return role == "editor" && folderAbove
    }
}

extension Vault {
    /*
     * The file's folder and the file as the server lists them now, in the file's own workspace and
     * folder (TextEditing.target refuses a listing that answers for another): what a save writes into,
     * and the version that is current. The file is nil when it is no longer in its folder.
     */
    /* `file` (by id) as listed in `destination` (its own folder when none is given) and that folder, both as opened. */
    public func editTarget(_ file: Opened, at destination: EditDestination? = nil) async throws -> (folder: Opened, file: Opened?) {
        guard let at = destination ?? EditDestination(of: file) else { throw DriveAPIError.notFound("This file isn’t in a folder.") }
        let listing = try await listChildren(of: at.parentId, in: at.workspaceId)
        let (folder, row) = try TextEditing.target(in: listing, for: file, at: at)
        // Checked again as opened: opening may hand back a newer row this vault holds (one moved since), never the listing's.
        return try TextEditing.held(folder: try open(folder, replacing: true), file: try row.map { try open($0, replacing: true) },
                                    for: file, at: at)
    }

    /*
     * The same for a save, nil when the server itself says that folder isn't there for this person: their share ended, or it
     * is gone or in the Trash. A failure that isn't its own answer throws. A family's folder that isn't there never answers nil,
     * as the family may have let them go, and what was written there isn't carried out of it; one in the Trash still knows them.
     */
    public func editTargetIfThere(_ file: Opened, at destination: EditDestination? = nil) async throws -> (folder: Opened, file: Opened?)? {
        do { return try await editTarget(file, at: destination) } catch DriveAPIError.trashed {
            return nil
        } catch DriveAPIError.notFound(let words) {
            guard !isFamilyWorkspace(file.node.workspaceId), let at = destination ?? EditDestination(of: file),
                  try await answersGone(NodeRef(workspaceId: at.workspaceId, nodeId: at.parentId), isFolder: true) else { throw DriveAPIError.notFound(words) }
            return nil
        }
    }

    /* The top of the person's own files, as the server lists it now: where an edited file goes once its share ended. */
    public func myFiles() async throws -> Opened {
        let (own, root) = (try await workspaceId(), try await rootId())
        let folder = try await listChildren(of: root, in: own).folder
        guard folder.id == root, folder.isFolder, folder.workspaceId.lowercased() == own.lowercased() else { throw TextEditing.WrongFolder() }
        return try open(folder, replacing: true)
    }

    /*
     * The bytes of `file`'s version, the one its row names, read in its own workspace (its key by its
     * ref) into memory: never a copy on disk, never a kept copy of whatever version that happens to be,
     * at most `limit` + 1 bytes. A sign-out (the task cancelled) stops the read.
     */
    public func editBytes(_ file: Opened, limit: UInt64) async throws -> Data {
        let control = RunControl(watchdogMillis: toolWatchdogMillis(), clock: nil)
        defer { control.finish() }
        // A 401 renewing the object's address mid-read: thrown as itself (the session that asked), not the core's read failure.
        let refusals = SessionRefusals()
        let reader = try await toolReader(file, control: control, refusals: refusals)
        let length = min(reader.size(), limit + 1)
        do {
            return try await withTaskCancellationHandler {
                try await withCheckedThrowingContinuation { (done: CheckedContinuation<Data, Error>) in
                    // On a thread of its own: the core's reads wait on the network (StoreSource), never on the cooperative pool.
                    let thread = Thread { done.resume(with: Result { try reader.readAt(offset: 0, length: length) }) }
                    thread.stackSize = 8 << 20
                    thread.start()
                }
            } onCancel: {
                control.cancel()
            }
        } catch {
            if let refused = refusals.refused { throw refused }
            throw error
        }
    }

    /*
     * What a copy of `file` is signed with: its records' verdicts as a copy across takes them (a family
     * folder's by its member list), so an Unverified file's copy stays Unverified; with `named`'s records
     * too when the copy's name and type come from that row.
     */
    /*
     * `contentKnown` false: the text came from a version other than `file`'s (a draft restored from an earlier one), which
     * can't be checked now: the copy's content is re-sealed, never vouched for (TextEditing.contentUnknown).
     */
    public func copySources(of file: Opened, named: Opened? = nil, contentKnown: Bool = true) async throws -> SaveSources {
        // The text's own version (`file`, the row it was read from) and, when the copy takes its name and type from another
        // row (`named`: a save adopted since, perhaps renamed), that row's records too: each checked now, against the trust
        // and members as they are at the copy, and the copy signed as the weakest of them (SaveRun.signing).
        var rows = [file]
        if let named, named.node != file.node { rows.append(named) }
        var sources: [SaveSource] = []
        for row in rows { sources.append(try await copySource(of: row)) }
        if !contentKnown, let first = sources.first { sources[0] = TextEditing.contentUnknown(first) }
        return .from(sources)
    }

    private func copySource(of file: Opened) async throws -> SaveSource {
        guard let version = file.node.currentVersion else { throw DriveAPIError.notFound("This file has no content yet.") }
        let sent = SentBy.carried(file.metadata.attributes)
        if isFamilyWorkspace(file.node.workspaceId) {
            let metadata = try await familyPrior(FamilySync.metadataRecord(of: file.node), in: file.node.workspaceId, copying: true)
            let current = try await familyPrior(FamilySync.versionRecord(version, of: file.node), in: file.node.workspaceId, copying: true)
            return .file(metadata: metadata, version: current, fromLink: false, sent: sent)
        }
        let trusted = try await copySigners()
        return .file(metadata: trusted.metadata(of: file.node), version: trusted.version(version, of: file.node), fromLink: false, sent: sent)
    }
}

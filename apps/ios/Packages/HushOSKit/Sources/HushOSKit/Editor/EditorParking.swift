import Foundation

/*
 * The open editor's work, held by the store rather than by the screens. Unfolding an iPhone Duo or
 * widening a window turns the tabs into a sidebar (MainView's defaultTabBarPlacement), which replaces the
 * tabs' controllers: what they presented is torn down, with no chance to save anything on the way out, and
 * SwiftUI presents the viewer again, new. The viewer finds the editor's work here and presents it again;
 * the editor takes the same text view back, with its text, cursor, scroll and undo. Only in memory, only
 * for the session (the vault) it was held under, and until this person's access to the file is lost (EditAccess): a
 * Close, a sign-out, another session or a family's removal lets it go (DriveStore), and nothing is kept on the phone. One editor's work at a time: a new one is never opened
 * over work not yet taken back (the viewer presents that one first).
 */
@MainActor public final class EditorParking<Owner: AnyObject, Value: AnyObject> {
    private struct Held {
        let owner: ObjectIdentifier
        let key: NodeRef
        let value: Value
    }

    private var current: Held?
    /* Whether the held work's editor is on screen now, or parked while the screens are rebuilt. */
    public private(set) var presented = false
    /* What goes with work whose access is confirmed lost, whichever way that is found out: on screen, parked, or as it is presented again. */
    public var lost: (Value) -> Void = { _ in }

    public init() {}

    /* The editor of `key` is open (on screen) under `owner`: its work is held here, replacing any other. */
    public func hold(_ value: Value, key: NodeRef, owner: Owner) {
        current = Held(owner: ObjectIdentifier(owner), key: key, value: value)
        presented = true
    }

    /* The editor's screen was torn down without a close (an unfold): its work waits, parked. */
    public func park(key: NodeRef) {
        if current?.key == key { presented = false }
    }

    /*
     * The work held for `key` under `owner`, for the editor presented again; nil for another file. Work held
     * under another session, or for a file whose access is now confirmed lost, is let go (and handed to `dropped`
     * to be emptied and closed), never handed over. Access that couldn't be confirmed keeps it (EditAccess).
     */
    public func held(key: NodeRef, owner: Owner, access: (NodeRef, Value) -> EditAccess = { _, _ in .allowed },
                     dropped: (Value) -> Void = { _ in }) -> Value? {
        guard let work = waiting(owner: owner, access: access, dropped: dropped) else { return nil }
        return work.key == key ? work.value : nil
    }

    /* Whatever work waits under `owner` and isn't lost, whichever file: the viewer presents it before any other editor. */
    public func waiting(owner: Owner, access: (NodeRef, Value) -> EditAccess = { _, _ in .allowed },
                        dropped: (Value) -> Void = { _ in }) -> (key: NodeRef, value: Value)? {
        guard let current else { return nil }
        let mine = current.owner == ObjectIdentifier(owner)
        guard mine, access(current.key, current.value) != .lost else {
            self.current = nil
            presented = false
            if mine { lost(current.value) }
            dropped(current.value)
            return nil
        }
        return (current.key, current.value)
    }

    /*
     * Access changed (a family's removal, a share ended, or a refresh that couldn't tell): work whose access is
     * lost goes now, on screen or parked; any other stays, text and all.
     * Returns what went and whether its editor was on screen (which must then end; parked, its close is the
     * caller's to finish).
     */
    @discardableResult public func check(access: (NodeRef, Value) -> EditAccess) -> (value: Value, presented: Bool)? {
        guard let current, access(current.key, current.value) == .lost else { return nil }
        self.current = nil
        lost(current.value)
        let wasPresented = presented
        presented = false
        return (current.value, wasPresented)
    }

    /* The editor of `key` ended on purpose (Close, Discard, Done): its work goes. */
    @discardableResult public func release(key: NodeRef) -> Value? {
        guard let current, current.key == key else { return nil }
        self.current = nil
        presented = false
        return current.value
    }

    /* The session ended (a sign-out, another session): nothing stays. Returns what was held, to be emptied. */
    @discardableResult public func drop() -> Value? {
        let value = current?.value
        current = nil
        presented = false
        return value
    }

    public var isEmpty: Bool { current == nil }
    /* Work whose editor isn't on screen: nobody else answers for it. */
    public var isAway: Bool { current != nil && !presented }
}

/*
 * An editor open as the app locked, for the unlock. `offered`: a draft was offered and not answered. `grant`: the share it was edited
 * through, which nothing tells any more once that share only shows the file. `ends`: how many families had ended when it opened
 * (`FamilyEnds.count`), which goes on counting over the lock.
 */
public struct KeptEditor: Equatable, Sendable {
    public let ref: NodeRef, image: Bool, unsaved: Bool, offered: Bool, grant: String?, ends: Int

    public init(ref: NodeRef, image: Bool, unsaved: Bool, offered: Bool, grant: String?, ends: Int) {
        (self.ref, self.image, self.unsaved, self.offered, self.grant, self.ends) = (ref, image, unsaved, offered, grant, ends)
    }

    /* What the image editor of `ref` takes from `waiting`, once: what it took is still its own (`earlier`) at the next try, where a read failed. */
    public static func take(_ waiting: inout KeptEditor?, for ref: NodeRef, earlier: KeptEditor?) -> KeptEditor? {
        guard let at = waiting, at.image, at.ref == ref else { return earlier }
        waiting = nil
        return at
    }

    /*
     * An image editor went before its picture was open. Its screen was only torn down: it waits as `waiting`, to be presented
     * again; not once its family ended (`ended`).
     */
    public static func left(_ waiting: inout KeptEditor?, _ taken: KeptEditor?, ended: (KeptEditor) -> Bool) {
        waiting = taken ?? waiting
        follow(&waiting, ended: ended)
    }

    /* A family ended with an editor of one of its files still to be opened again: what it had unsaved went with the family. */
    public static func follow(_ waiting: inout KeptEditor?, ended: (KeptEditor) -> Bool) {
        if let at = waiting, ended(at) { waiting = nil }
    }
}

/*
 * One editor's work as the store holds it: the file it was opened on, the text view's box, and either the
 * state the editor had (taken back as it was) or, after Open theirs, the version being read in its place
 * (read again, never the old baseline over an emptied box).
 */
@MainActor public final class ParkedEdit<Box: AnyObject, State> {
    public let file: Opened
    public let box: Box
    /*
     * The file the editor writes now: `file`, until a copy it saved takes its place. Whether the work may stay goes by this one
     * alone, never by the file it was opened from.
     */
    public private(set) var target: Opened
    /* The share that lets this person edit `target` (its id), taken as the editor took the file up; nil for their own file or a family's. */
    public private(set) var grant: String?
    /* How many families had ended when the editor opened (`FamilyEnds.count`): one of its file's since closes it, whatever holds now. */
    public let ends: Int
    public private(set) var state: State?
    public private(set) var reloadFrom: Opened?

    public init(file: Opened, box: Box, grant: String? = nil, ends: Int) {
        self.file = file
        self.box = box
        self.ends = ends
        self.target = file
        self.grant = grant
    }

    /* A copy the editor saved is what it writes from here. Said as the copy lands, before anything can ask about access again. */
    public func moved(to copy: Opened, grant: String?) {
        target = copy
        self.grant = grant
    }

    /* What the editor shows now. */
    public func remember(_ state: State) {
        self.state = state
        reloadFrom = nil
    }

    /* Open theirs: the old text and its baseline are gone, and `file` is being read in their place. */
    public func reload(from file: Opened) {
        state = nil
        reloadFrom = file
    }

    public enum Restore {
        /* Take the editor's state back as it was. */
        case adopt(State)
        /* Read this version afresh, as Open theirs was doing. */
        case read(Opened)
        /* Nothing to take back: open the file as new. */
        case fresh
    }

    public var restore: Restore {
        if let state { return .adopt(state) }
        if let reloadFrom { return .read(reloadFrom) }
        return .fresh
    }
}

/*
 * Whether held editor work may stay, as this phone knows access now. A family's removal empties it (`lost`). A share that
 * ended, or that is a viewer's now, only stops the saves while the person has something unsaved: their own words are never
 * thrown away unasked. With nothing unsaved it is a loss too, and the editor closes. A refresh that couldn't tell (the share listed but its folder not opened, its guard unreadable, a network error, a family
 * folder not writable here right now) keeps the text and stops saves until access is confirmed again.
 */
public enum EditAccess: Sendable, Equatable {
    case allowed
    case uncertain
    /* The share is gone from a listing that answered, or is a viewer's, and there is something unsaved; or a family folder may only be read. */
    case ended
    case viewOnly
    case lost

    /* One share as the last listing that answered had it: its id, its role, and whether its folder opened. */
    public struct Grant: Sendable, Equatable {
        public let id: String
        public let role: String
        public let opened: Bool
        public init(id: String, role: String, opened: Bool) {
            self.id = id
            self.role = role
            self.opened = opened
        }
    }

    /*
     * A file edited through the share `grant` (nil when none was recorded). `listing`: the shares the last listing that
     * answered held, nil before one has. `unsaved`: the person has something in the editor that no save or draft answer
     * has settled.
     */
    public static func share(grant: String?, listing: [Grant]?, unsaved: Bool) -> EditAccess {
        guard let grant, let listing else { return .uncertain }
        guard let held = listing.first(where: { $0.id == grant }) else { return unsaved ? .ended : .lost }
        guard held.opened else { return .uncertain }
        return held.role == "editor" ? .allowed : unsaved ? .viewOnly : .lost
    }

    /* What an editor comes back to after the app lock: the editor, a wait until access is known, a word that it can't open now, or nothing. */
    public enum Return: Sendable, Equatable { case open, wait, say, nothing }

    /*
     * `editable`: the viewer offers Edit. `fits`: the file is still one the editor takes. A file that may certainly only be viewed by now
     * opens all the same for what is unsaved, whose Save then makes a new file ("Save to My files"). One whose share ended has no folder
     * left to open it from, even where it is shared by itself. `stored`: the changes came with the picture they were made on, so what
     * another device put in the file since (too large, no picture) says nothing of them: whoever may edit there (`editTools`) has them back.
     */
    public func returning(editable: Bool, fits: Bool, unsaved: Bool, stored: Bool = false, editTools: Bool = false) -> Return {
        let stored = stored && unsaved
        if editable || stored && editTools { return .open }
        guard fits || stored else { return unsaved ? .say : .nothing }
        switch self {
        case .allowed, .uncertain: return .wait
        case .viewOnly: return unsaved ? .open : .nothing
        case .ended, .lost: return unsaved ? .say : .nothing
        }
    }

    /*
     * A family folder's file: its family removed (the server said so, or the member list forked or refused it) is a
     * loss; otherwise the folder's write verdict now, the same one that offers Edit (nil without an accepted check). One
     * waiting for its new keys can't tell yet.
     */
    public static func family(removed: Bool, write: AreaWrite?) -> EditAccess {
        if removed { return .lost }
        switch write {
        case .writable?: return .allowed
        case .readOnly?: return .viewOnly
        case .keysChanged?, nil: return .uncertain
        }
    }

    /*
     * The same for a save on its way, asked again before its bytes go and before the version is made. `accepted`: the family's last
     * check. A folder that waits for its new keys stops no save that began before it did: the save waits them out itself.
     */
    public static func familyWhileSaving(removed: Bool, accepted: Bool, write: AreaWrite?) -> EditAccess {
        if removed { return .lost }
        guard accepted else { return .uncertain }
        return write == .readOnly ? .viewOnly : .allowed
    }
}

import Foundation
import HushOSCore

/*
 * Who can open the folder photos go into, and what a phone asks about it (docs/photos-design.md 3.3). What is in the
 * sealed record, and what of it counts, is decided in the core (`drive/backup_record.rs`); reading and writing it is
 * Vault+Backup.swift.
 *
 * The rule under all of it: no answer is never "nobody", and never a yes.
 */

/* Where a phone backs up to (`place`), and the folder in it the next photos go into (a year's, or the place itself). */
public struct BackupSpot: Hashable, Sendable {
    public let place: BackupPlace
    public let into: String

    public init(place: BackupPlace, into: String? = nil) {
        self.place = place
        self.into = into ?? place.folder
    }
}

/* Someone who can open a folder, or may be able to: the server's list and this phone's own, together. */
public struct BackupOpener: Hashable, Sendable {
    /* As the server's audience spells them (`person:<account>`, `link:<link>`, `family:<group>`). */
    public let who: String
    /* A person's live shares, as the server names them; none for somebody only this phone's list has. */
    public var shares: [String] = []
    /*
     * A person's address, by the server's word; of somebody only this phone's list has, the one the account keeps of its contact.
     * No name goes with it, a contact's neither: that is what they call themselves, and it may be another's address.
     */
    public var email: String?
    /* The server lets them in as well, so an upload has to name them. */
    public var served = false
    /* One of this account's devices let them in: its own sealed list has them. */
    var noted = false

    var viewer: BackupViewer { BackupViewer(who: who, shares: shares) }
    /*
     * On this phone's list and not on the server's: they left the share themselves, or the server keeps quiet about them.
     * There is no share for the record's yes to name, so what is answered about them stays on this phone.
     */
    var unlisted: Bool { !served && who.hasPrefix("person:") }
}

/* What a phone asks before photos go on: every folder of its own that needs an answer, in one question. */
public struct BackupQuestion: Hashable, Sendable {
    public struct Folder: Hashable, Sendable {
        public let place: BackupPlace
        public let who: [BackupOpener]
    }
    public let folders: [Folder]
    /* What was in the record when it was shown: a take-back since, or another record, and no answer to it stands. */
    let asked: BackupAsked
    /* This phone has just met the record: the answer is for all of its folders that others can open. */
    let first: Bool
    public var isFirst: Bool { first }
}

public enum BackupDecision: Hashable, Sendable {
    /* Photos may go up, and the upload names `audience`. */
    case go(audience: [String])
    /* Somebody can open the folder whom nobody said yes to. */
    case ask
    /* The record can't be gone by. `again`: its first bad answer, which a later look settles. */
    case wait(BackupState)
    /* Someone of a kind this app doesn't know can open the folder. */
    case waitUnknown
}

public struct BackupCheck: Sendable {
    public let decisions: [BackupSpot: BackupDecision]
    /* What to ask, for every `ask` at once. */
    public let question: BackupQuestion?
    /* Another device started the record again, once: its name, empty where the record has none. */
    public let restartedBy: String?
    /* The folders this phone backs up to, as the same look saw them (`Vault.backupPlaces`). */
    public let chosen: [BackupPlace]
}

public enum BackupSaved: Equatable, Sendable {
    case saved
    /* Something was taken back since the question was shown, or the record is another one: look again. */
    case askAgain
    case wait(BackupState)
    /* It would pass the record's limit, so nothing was changed. */
    case full
    /* A choice whose answer came after backup was turned off: it stays off (`BackupDesk.choose`). */
    case off

    /* No later try helps: the record can't be used, and only a new one can (`Vault.startBackupAgain`). */
    public var wantsNewRecord: Bool { self == .wait(.broken) || self == .wait(.older) }
}

/* This phone can't say who can open a folder. Never taken for "nobody". */
public struct BackupUntold: Error {}

/* The server itself says that the backup folder isn't there (`folderGone`), or that it is in the Trash. */
public struct BackupFolderAway: Error {
    public let place: BackupPlace
    public let why: BackupStop
}

/* A folder's sharing as it is now: the folder, everything above it, and who each of those is shared with. */
struct FolderSharing: Sendable {
    /* Somebody this phone's own sealed list has an item shared with: an account's id, or `link:<id>`. */
    struct Noted: Sendable {
        let nodeId: String
        let grantee: String
    }

    /* The folder asked about first, the drive's top folder last. */
    let path: [String]
    /* What this phone's own copy of the tree has above it besides: a server that leaves a folder out doesn't hide its shares. */
    let known: [String]
    let shares: [String: [ShareView]]
    let links: [String: [LinkView]]
    let noted: [Noted]
    /* The family whose folder it is. */
    let family: String?
    /* The addresses of the account's contacts, by their ids. */
    var contacts: [String: String] = [:]

    /*
     * The folders from `folder` up, by the server's answer. Thrown where that is of another folder, or doesn't lead to the
     * top: what was left out may be the shared one.
     */
    static func path(to folder: String, page: [NodeView]) throws -> [String] {
        let path = Array(page.reversed())
        let whole = path.first?.id.lowercased() == folder.lowercased() && path.indices.allSatisfy { at in
            path[at].parentId?.lowercased() == (at + 1 < path.count ? path[at + 1].id.lowercased() : nil)
        }
        guard whole else { throw BackupUntold() }
        return path.map { $0.id.lowercased() }
    }

    /*
     * Everyone who can open what lands in `folder`, one of those on the path: by the shares and links on it and above it,
     * never by one on a folder below it. `byServer`: whether a link is past its end goes by what the server said of it, not by
     * this phone's clock, where the answer is held against the server's own.
     */
    func openers(of folder: String, now: Date = Date(), byServer: Bool = false) throws -> [BackupOpener] {
        guard let at = path.firstIndex(of: folder.lowercased()) else { throw BackupUntold() }
        let below = Set(path[..<at])
        let folders = path[at...] + known.filter { !path.contains($0) && !below.contains($0) }
        var found: [String: BackupOpener] = [:]
        var order: [String] = []
        func add(_ who: String, _ change: (inout BackupOpener) -> Void = { _ in }) {
            if found[who] == nil { order.append(who) }
            change(&found[who, default: BackupOpener(who: who)])
        }
        if let family { add("family:\(family.lowercased())") { $0.served = true } }
        for id in folders {
            for share in shares[id] ?? [] {
                add("person:\(share.grantee.id.lowercased())") {
                    $0.shares.append(share.id.lowercased())
                    $0.email = share.grantee.email
                    $0.served = true
                }
            }
            for link in links[id] ?? [] {
                // The server lists one past its end too, and lets nobody in by it.
                let ended = link.ended == true || (!byServer && parseDate(link.expiresAt).map { $0 <= now } ?? false)
                add("link:\(link.id.lowercased())") { $0.served = $0.served || !ended }
            }
        }
        let over = Set(folders)
        for entry in noted where over.contains(entry.nodeId.lowercased()) {
            let grantee = entry.grantee.lowercased()
            add(grantee.hasPrefix("link:") ? grantee : "person:\(grantee)") { $0.noted = true }
        }
        for (who, one) in found where one.email == nil && who.hasPrefix("person:") { found[who]?.email = contacts[String(who.dropFirst("person:".count))] }
        return order.compactMap { found[$0] }
    }
}

/*
 * What this phone keeps of the record between looks: numbers and random ids, no name of anybody. With the account's other
 * documents in the mirror, so a sign-out deletes it, and nothing is kept after one.
 */
struct BackupKept: Codable, Equatable, Sendable {
    struct Place: Codable, Equatable, Sendable {
        let space: String
        let folder: String
    }
    /* The core's `BackupMark`. */
    struct Mark: Codable, Equatable, Sendable {
        let version: UInt64
        let id: String?
        let agreed: Bool
        let past: [String]
        let unread: UInt64?
    }
    /* A yes to somebody the record can't hold one for (`BackupOpener.unlisted`), as good as the record was when it was given. */
    struct Answered: Codable, Equatable, Sendable {
        let place: Place
        let who: String
        let record: String?
        let undone: UInt64
    }

    var mark: Mark?
    /* This phone's own entry as last seen, to be put back into a record that was started again. */
    var name: String?
    var to: [Place] = []
    var answered: [Answered] = []

    /*
     * Whether `next` may take the mark's place: another look may have moved it on since the one that made `next`. Of one
     * record the later version is the newer; of two, the one that replaced the other.
     */
    static func follows(_ kept: Mark?, _ next: Mark) -> Bool {
        guard let kept, let id = kept.id else { return true }
        return next.id == id ? next.version >= kept.version : next.past.contains(id)
    }

    func hasAnswer(about opener: BackupOpener, at place: BackupPlace, _ asked: BackupAsked) -> Bool {
        asked.record != nil && opener.unlisted
            && answered.contains(Answered(place: Place(place), who: opener.who, record: asked.record, undone: asked.undone))
    }
}

extension BackupKept.Place {
    init(_ place: BackupPlace) { self.init(space: place.space, folder: place.folder) }
    var core: BackupPlace { BackupPlace(space: space, folder: folder) }
}

extension BackupKept.Mark {
    init(_ mark: BackupMark) { self.init(version: mark.version, id: mark.id, agreed: mark.agreed, past: mark.past, unread: mark.unread) }
    var core: BackupMark { BackupMark(version: version, id: id, agreed: agreed, past: past, unread: unread) }
}

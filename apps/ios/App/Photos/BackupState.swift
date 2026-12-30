import Foundation
import HushOSCore
import HushOSKit

/*
 * What photo backup's screens show (docs/photos-design.md 3), and every word of it, in one place: Android's
 * BackupState.kt says the same. Nothing here knows how backup works; whoever runs it says which of these it is.
 */
enum BackupStatus {
    /* Nothing is outstanding: said only then. */
    case done(last: String?, photos: Int, alone: Int = 0)
    /*
     * It ended, and some photos aren't in HushOS (`waits`; `videos`: how many of them are), or no longer are. `deleted`: by the
     * person, for good. `alone`: Live Photos that went without their video, for the phone has none.
     */
    case partly(done: Int, photos: Int, lost: [BackupLoss], waits: [(why: BackupWait, photos: Int, videos: Int)] = [], deleted: Int = 0, alone: Int = 0)
    /* `reopened`: the last run was cut off and has just begun again, that being the day of the one before. */
    case sending(done: Int, photos: Int, reopened: String? = nil, wasClosed: Bool = false, large: BackupLarge? = nil)
    /* The older photos on this phone are compared with HushOS; nothing of them is sent meanwhile. */
    case checking(done: Int, photos: Int)
    /* The older ones that aren't in HushOS, once that is known, and the question about them was put away. What else is wrong is said with it. */
    case older(photos: Int, lost: [BackupLoss] = [], waits: [(why: BackupWait, photos: Int, videos: Int)] = [], deleted: Int = 0, alone: Int = 0)
    /* Nothing is sent or compared for now (the core's `backupHeld`). */
    case held(BackupHold, photos: Int, size: String, large: BackupLarge? = nil)
    /* App lock is on, and HushOS is locked. */
    case locked
    case full(photos: Int)
    /* Only the photos the person chose may be seen. */
    case somePhotos(photos: Int)
    /* The phone doesn't let HushOS read them any more. */
    case unseen
    /* Turned on, and nothing is known yet. */
    case begun
    /* The folder new photos go to needs an answer, or word of who can open it. */
    case folder(name: String, matter: BackupMatter)
}

/* Why some photos aren't sent while all the others are there. */
enum BackupWait {
    /* A file there that doesn't open on this phone may be the very photo. */
    case maybe
    /* A Live Photo whose video says where it was taken while its picture doesn't, or can't be asked. */
    case placeInVideo, placeUnread
    /* One the phone has too little free to get ready. */
    case room
    /* For this server. */
    case tooLarge
    /* It couldn't be read or sent, and the next run tries once more. */
    case again

    /* "Back up anyway" stands under it. */
    var anyway: Bool { self == .maybe || self == .placeInVideo || self == .placeUnread }
}

extension BackupStatus {
    /*
     * What the runs found, as the card says it. `day`: a time as words, "Last photo today, 09:12". Nil where a question has to be
     * named first, which whoever holds it does.
     */
    init?(_ found: BackupFound, folder: String, day: (Date) -> String) {
        let (deleted, alone) = (found.seen.deleted, found.withoutVideo)
        switch found.says() {
        case .done(let photos, let last): self = .done(last: last.map(day), photos: photos, alone: alone)
        case .going(let done, let photos): self = .sending(done: done, photos: photos, large: found.large)
        case .checking(let done, let photos): self = .checking(done: done, photos: photos)
        case .held(let hold, let photos, let size): self = .held(hold, photos: photos, size: formatBytes(Int64(clamping: size)), large: found.large)
        case .full(let photos): self = .full(photos: photos)
        case .older(let photos): self = .older(photos: photos, lost: Self.losses(found, folder), waits: Self.waits(found), deleted: deleted, alone: alone)
        case .partly(let done, let photos):
            self = .partly(done: done, photos: photos, lost: Self.losses(found, folder), waits: Self.waits(found), deleted: deleted, alone: alone)
        case .stuck(.photosClosed): self = .unseen
        case .stuck(let why):
            let matter: BackupMatter? = switch why {
            case .unchecked: .unchecked
            case .trash: .inTrash
            case .gone: .gone
            case .setAside: .cannotAdd
            case .paused: .paused
            case .app: .needsUpdate
            case .server: .oldServer
            default: nil
            }
            guard let matter else { return nil }
            self = .folder(name: folder, matter: matter)
        }
    }

    private static func waits(_ found: BackupFound) -> [(why: BackupWait, photos: Int, videos: Int)] {
        let seen = found.seen
        let all: [(why: BackupWait, photos: Int, videos: Int)] = [
            (.maybe, found.mayBeThere, 0), (.placeInVideo, found.placeInVideo.count, 0), (.placeUnread, found.placeUnread.count, 0),
            (.room, seen.noRoom, seen.videosNoRoom), (.tooLarge, seen.tooLarge, seen.videosTooLarge), (.again, seen.waits, 0),
        ]
        return all.filter { $0.photos > 0 }
    }
    /* Those somebody deleted or changed, and those whose files are lost or damaged; of each the ones this phone still has first. */
    private static func losses(_ found: BackupFound, _ folder: String) -> [BackupLoss] {
        let there = found.lost[.lostThere] ?? 0, broken = found.lost.values.reduce(0, +) - there, seen = found.seen
        let all: [(photos: Int, loss: BackupLoss)] = [
            (seen.lostThere, .removed(photos: seen.lostThere, folder: folder, onPhone: true)), (seen.unreadable, .unreadable(photos: seen.unreadable, onPhone: true)),
            (there - seen.lostThere, .removed(photos: there - seen.lostThere, folder: folder, onPhone: false)),
            (broken - seen.unreadable, .unreadable(photos: broken - seen.unreadable, onPhone: false)),
        ]
        return all.filter { $0.photos > 0 }.map(\.loss)
    }
}

/* Why new photos for the folder wait; all but `joined`, which only tells. */
enum BackupMatter {
    /* Somebody can open it whom the person hasn't said yes to. `by`: who shared it, when that is known. */
    case morePeople(with: String, by: String?)
    /* This phone has just met what the others keep: asked once, naming everyone who can open it. */
    case newPhone(who: String)
    case joined(name: String, family: String)
    case inTrash
    case gone
    /* Still there to look at, and nothing can be added. */
    case cannotAdd
    case cannotOpen
    /* Who can open it couldn't be read: nobody's fault, and nothing to press. */
    case unchecked
    /* The person's other devices keep it in a form this version can't read. */
    case needsUpdate
    /* A server of the person's own that can't take photos this way yet. */
    case oldServer
    /* Another manager of the family paused this person's changes. */
    case paused
}

/* Photos that were in HushOS and no longer are as they were sent. `onPhone`: this phone still has them; false where nobody can say. */
enum BackupLoss {
    case removed(photos: Int, folder: String, onPhone: Bool)
    /* Their files are lost or damaged there. */
    case unreadable(photos: Int, onPhone: Bool)
}

enum BackupMark {
    case done, sending, waiting, people, trash, problem, full

    var symbol: String {
        switch self {
        case .done: "checkmark.icloud"
        case .sending: "icloud.and.arrow.up"
        case .waiting: "clock"
        case .people: "person.2"
        case .trash: "trash"
        case .problem, .full: "exclamationmark.icloud"
        }
    }
}

/* One line under a card. `anyway`: "Back up anyway" stands under it, for these photos. */
struct BackupReason: Identifiable {
    let words: String
    var anyway: BackupWait?
    var id: String { words }
}

struct BackupCard {
    var mark: BackupMark
    var title: String
    var line: String?
    var progress: Double?
    /* The folder a question is about, and who can open it. */
    var folder: (name: String, who: String)?
    var reasons: [BackupReason] = []
    /* Only tells: it stays until the person closes it. */
    var closes = false
    /* Whether anything can be said now of who sees new photos: the row that says so goes when not. */
    var whoKnown = true
}

struct BackupAction: Identifiable {
    let label: String
    /* Never the blue button, where keeping on is what most people want. */
    var quiet = false
    var enabled = true
    let act: () -> Void
    var id: String { label }
}

struct BackupPerson: Identifiable {
    let name: String
    let can: String?
    var id: String { name }
}

/* A folder new photos could go to. `also`: the person's other phones that use it. `takes`: false where nothing can be added. */
struct BackupFolder: Identifiable {
    let id: String
    let name: String
    var also: String?
    var picked = false
    var takes = true
}

/*
 * The folder picker at one place: `name` is nil at the top, where the folders stand under whose they are. `family`: whose
 * folder it is, where everyone in it sees what goes there. `lock`: App lock is on, and this folder's photos wait for it.
 */
struct BackupFolders {
    var name: String?
    var groups: [(title: String?, folders: [BackupFolder])]
    var usable: Bool
    /* Whether a folder can be made here: also at the top, in My files, before any is picked. */
    var makes = true
    var family: String?
    var lock = false
    /* What is in it isn't known yet. */
    var reading = false
}

/* The settings as they stand. */
struct BackupRows {
    var what: String
    var place: String
    /* Who can see the folder's photos: "Only you" only when that is known. */
    var who: String
    /* The same, while others can. */
    var others: String?
    /* Before Turn on, all that pressing it says yes to. */
    var consent: [String] = []
    var on = true
    var fromToday = false
    var videos = true
    var mobileData = false
}

/* What it takes, against the room there is. */
struct BackupSize {
    var photos: Int
    var size: String
    var free: String
    var fits: Bool
    /* How many new photos fit, where all of them don't. */
    var room: Int?
    /* False while it is being measured. */
    var known = true

    /* Each line's label, its value, and whether it falls short. */
    var lines: [(label: String, value: String, short: Bool)] {
        if photos == 0 { return [("Space left", free, false)] }
        if fits { return [("Photos and videos", photos.formatted(), false), ("Size", "About \(size)", false), ("Space left", free, false)] }
        return [("All your photos", "About \(size)", false), ("Space left", free, true)] + (room.map { [("Room for", "About \($0.formatted()) new photos", false)] } ?? [])
    }
}

enum BackupWords {
    /* Who can see the folder's photos, on its row: "You and Maya", or "Everyone in the family". */
    static func who(_ all: [BackupOpener]) -> String {
        if all.isEmpty { return "Only you" }
        if all.allSatisfy(\.isFamily) { return "Everyone in the family" }
        return joined(["You"] + each(all, "the family").map(\.name))
    }
    /* The same in a sentence, without the person: "Sam, and everyone in Lindqvist family, now or later". */
    static func named(_ all: [BackupOpener], family: String?) -> String {
        let people = joined(each(all.filter { !$0.isFamily }, "").map(\.name))
        let words = [people, all.contains(where: \.isFamily) ? "everyone in \(family ?? "the family"), now or later" : ""].filter { !$0.isEmpty }.joined(separator: ", and ")
        return capital(words)
    }
    /* What the person says yes to with a folder others can open: who will see what goes there, by name. */
    static func consent(_ all: [BackupOpener], family: String?) -> [String] {
        if all.isEmpty { return [] }
        let family = all.contains(where: \.isFamily) ? family ?? "the family" : nil
        return ["\(named(all, family: family))\(family == nil ? "" : ",") will see new photos, with location and time."] + (family == nil ? [] : ["Anyone in the family can delete them."])
    }
    /* Each on a row of their own. What a person may do there isn't in what the phone knows of them. */
    static func people(_ all: [BackupOpener], family: String?) -> [BackupPerson] {
        each(all, "").map { one, name in BackupPerson(name: one.isFamily ? family ?? "Your family" : capital(name), can: one.isLink ? "Can view" : nil) }
    }
    /*
     * Everybody who can open it, no two people as one: by their addresses, and those of whom there is none are counted. Links are
     * all the same to whoever reads this.
     */
    private static func each(_ all: [BackupOpener], _ family: String) -> [(one: BackupOpener, name: String)] {
        var seen: Set<String> = []
        let once = all.filter { seen.insert($0.who).inserted }.map { (one: $0, name: opener($0, family)) }
        func isPerson(_ one: BackupOpener) -> Bool { !one.isFamily && !one.isLink }
        let left = Dictionary(grouping: once, by: \.name)
        var said: Set<String> = []
        return once.filter { said.insert($0.name).inserted }.map { its in
            let count = left[its.name]!.count
            return count == 1 || !isPerson(its.one) ? its : (its.one, its.name == somebody ? "\(count) people" : "\(count) people called \(its.name)")
        }
    }
    private static let somebody = "somebody"
    private static func opener(_ one: BackupOpener, _ family: String) -> String {
        if one.isFamily { return "everyone in \(family)" }
        if one.isLink { return "anyone with the link" }
        // By the address, never by a name: nobody but they themselves ever gave one.
        return one.email.flatMap { shownAddress(address: $0) } ?? somebody
    }
    private static func joined(_ all: [String]) -> String { all.count < 2 ? all.joined() : all.dropLast().joined(separator: ", ") + " and " + all.last! }
    /* As a line begins; an address stays as it is. */
    private static func capital(_ words: String) -> String { words.prefix { $0 != " " }.contains("@") ? words : words.prefix(1).uppercased() + words.dropFirst() }

    private static let waiting = "New photos are waiting."

    static func older(_ photos: Int) -> String { photos == 1 ? "1 photo isn’t in HushOS" : "\(photos.formatted()) photos aren’t in HushOS" }

    private static func held(_ hold: BackupHold) -> String {
        switch hold {
        case .offline: "Waiting for a connection"
        case .costly: "Waiting for Wi-Fi"
        case .battery: "Waiting for more battery"
        }
    }

    private static func lines(_ all: [String?]) -> String? {
        let said = all.compactMap(\.self)
        return said.isEmpty ? nil : said.joined(separator: "\n")
    }

    private static func reasons(_ lost: [BackupLoss], _ waits: [(why: BackupWait, photos: Int, videos: Int)], _ alone: Int) -> [BackupReason] {
        lost.map { BackupReason(words: loss($0)) } + waits.map { BackupReason(words: words($0.why, $0.photos, $0.videos), anyway: $0.why.anyway ? $0.why : nil) }
            + (alone > 0 ? [BackupReason(words: LivePhoto.withoutVideo(alone))] : [])
    }
    private static func deleted(_ photos: Int) -> String? { photos == 0 ? nil : "\(photos.formatted()) deleted in HushOS" }

    /* What the phone shows while nobody looks at HushOS: no name, for anyone may read it. */
    static let asks = (title: "New photos are waiting", body: "Backup needs your answer.")
    static let week = (title: "Photos haven’t been backed up for a week", body: "Open HushOS.")

    static func card(_ status: BackupStatus) -> BackupCard {
        switch status {
        case .done(let last, let photos, let alone):
            BackupCard(mark: .done, title: "Backed up", line: [last, items(photos)].compactMap(\.self).joined(separator: " · "), reasons: reasons([], [], alone))
        case .partly(let done, let photos, let lost, let waits, let deleted, let alone):
            // Only photos the person deleted, or that may be there already: nothing went wrong with them.
            BackupCard(mark: !lost.isEmpty || waits.contains { $0.why != .maybe } ? .problem : !waits.isEmpty ? .waiting : deleted > 0 ? .done : .problem,
                       title: "\(done.formatted()) of \(photos.formatted()) backed up", line: Self.deleted(deleted), reasons: reasons(lost, waits, alone))
        case .sending(let done, let photos, let reopened, let wasClosed, let large):
            BackupCard(mark: .sending, title: "Backing up", // None counted yet.
                       line: lines([photos == 0 ? nil : "\(done.formatted()) of \(photos.formatted()) · \(reopened.map { "last backed up \($0)" } ?? "newest first")",
                                    large.map(words), wasClosed ? "HushOS was closed. Open it now and then." : nil]),
                       progress: part(done, photos))
        case .checking(let done, let photos): BackupCard(mark: .sending, title: "Checking older photos", line: "\(done.formatted()) of \(photos.formatted())", progress: part(done, photos))
        case .older(let photos, let lost, let waits, let deleted, let alone):
            BackupCard(mark: .waiting, title: older(photos), line: lines(["Some may be photos you deleted there.", Self.deleted(deleted)]), reasons: reasons(lost, waits, alone))
        case .held(let hold, let photos, let size, let large):
            BackupCard(mark: .waiting, title: held(hold), line: [photos == 0 ? nil : "\(photos.formatted()) waiting, \(size)", large.map(words)].compactMap(\.self).joined(separator: "\n"))
        case .locked: BackupCard(mark: .waiting, title: "Waiting until you unlock HushOS")
        case .full(let photos): BackupCard(mark: .full, title: "HushOS is full", line: photos == 1 ? "1 photo or video isn’t backed up." : "\(items(photos)) aren’t backed up.")
        case .somePhotos: BackupCard(mark: .problem, title: "Only the photos you chose", line: "New photos won’t be backed up.")
        case .unseen: BackupCard(mark: .problem, title: "HushOS can’t see your photos", line: waiting)
        case .begun: BackupCard(mark: .sending, title: "Backing up")
        case .folder(let name, let matter): folder(name, matter)
        }
    }

    /* What the person should know before new photos go to this folder: nothing for one only they can open. */
    static func notes(_ at: BackupFolders) -> [String] {
        (at.family.map { ["Everyone in \($0), now or later, will see new photos, with location and time.", "Anyone in the family can delete them."] } ?? [])
            + (at.lock ? ["Backs up here only while HushOS is unlocked."] : [])
    }

    private static func folder(_ name: String, _ matter: BackupMatter) -> BackupCard {
        switch matter {
        case .morePeople(let with, let by): BackupCard(mark: .people, title: "More people can see \(name)", line: "\(by ?? "Someone") shared it with \(with). \(waiting)")
        case .newPhone(let who):
            BackupCard(mark: .people, title: "Keep backing up to this folder?", line: "\(waiting) The people below will see them, with location and time.", folder: (name, who))
        case .joined(let person, let family): BackupCard(mark: .people, title: "\(person) can now see \(name)", line: "New in \(family).", closes: true)
        case .inTrash: BackupCard(mark: .trash, title: "Your backup folder is in the Trash", line: waiting)
        case .gone: BackupCard(mark: .problem, title: "Your backup folder is gone", line: waiting, whoKnown: false)
        case .cannotAdd: BackupCard(mark: .problem, title: "You can’t add to \(name) any more", line: waiting)
        case .cannotOpen: BackupCard(mark: .problem, title: "You can’t open \(name) any more", line: waiting, whoKnown: false)
        case .unchecked: BackupCard(mark: .waiting, title: "Couldn’t check who can open \(name)", line: "New photos wait until HushOS can.", whoKnown: false)
        case .needsUpdate: BackupCard(mark: .waiting, title: "Update HushOS", line: "To keep backing up to \(name).")
        case .oldServer: BackupCard(mark: .waiting, title: "This server needs an update", line: waiting)
        case .paused: BackupCard(mark: .waiting, title: "New photos are waiting", line: "Another manager paused your changes in this family for now.")
        }
    }

    private static func loss(_ loss: BackupLoss) -> String {
        switch loss {
        case .removed(let photos, let folder, let onPhone):
            (photos == 1 ? "1 backed-up photo was" : "\(photos.formatted()) backed-up photos were") + " deleted or changed in \(folder)." + still(photos, onPhone)
        case .unreadable(let photos, let onPhone):
            "HushOS can’t open " + (photos == 1 ? "1 backed-up photo." : "\(photos.formatted()) backed-up photos.") + still(photos, onPhone)
        }
    }

    private static func words(_ why: BackupWait, _ photos: Int, _ videos: Int) -> String {
        let one = photos == 1, many = photos.formatted()
        return switch why {
        case .maybe: one ? "1 photo may already be in HushOS, in a file that can’t be opened here." : "\(many) photos may already be in HushOS, in files that can’t be opened here."
        case .placeInVideo:
            one ? "1 Live Photo is waiting: its video says where it was taken, its picture doesn’t."
                : "\(many) Live Photos are waiting: their videos say where they were taken, their pictures don’t."
        case .placeUnread:
            one ? "1 Live Photo is waiting: HushOS can’t tell whether its video says where it was taken."
                : "\(many) Live Photos are waiting: HushOS can’t tell whether their videos say where they were taken."
        case .room:
            one ? "\(kind(1, videos)) is waiting: this iPhone doesn’t have enough free space to get it ready."
                : "\(kind(photos, videos)) are waiting: this iPhone doesn’t have enough free space to get them ready."
        case .tooLarge: "\(kind(photos, videos)) \(one ? "is" : "are") too large for this server."
        case .again: one ? "1 photo couldn’t be sent. HushOS will try again." : "\(many) photos couldn’t be sent. HushOS will try again."
        }
    }

    /* What they are, where the reason fits either. A Live Photo is a photo. */
    private static func kind(_ all: Int, _ videos: Int) -> String {
        let one = videos == 0 ? "photo" : videos == all ? "video" : "item"
        return all == 1 ? "1 \(one)" : "\(all.formatted()) \(one)s"
    }

    /* "1 video, 1.2 of 5 GB". */
    private static func words(_ large: BackupLarge) -> String {
        let (sent, size) = (short(large.sent), short(large.size))
        let of = sent.split(separator: " ").last == size.split(separator: " ").last ? String(sent.split(separator: " ").first ?? "") : sent
        return "\(large.videos == 1 ? "1 video" : "\(large.videos.formatted()) videos"), \(of) of \(size)"
    }
    private static func short(_ bytes: UInt64) -> String { formatBytes(Int64(clamping: bytes)).replacing(".0 ", with: " ") }

    private static func still(_ photos: Int, _ onPhone: Bool) -> String {
        !onPhone ? "" : photos == 1 ? " It’s still on this phone." : " They’re still on this phone."
    }

    private static func items(_ photos: Int) -> String { photos == 1 ? "1 photo or video" : "\(photos.formatted()) photos and videos" }
    private static func part(_ done: Int, _ all: Int) -> Double { all <= 0 ? 0 : Double(done) / Double(all) }
}

private extension BackupOpener {
    var isFamily: Bool { who.hasPrefix("family:") }
    var isLink: Bool { who.hasPrefix("link:") }
}

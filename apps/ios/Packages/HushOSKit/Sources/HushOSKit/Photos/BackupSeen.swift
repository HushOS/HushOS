import Foundation
import HushOSCore
import Synchronization

/* How the last run to a folder ended, those a screen says more of first. Kept by its name. */
public enum BackupHalt: String, Codable, CaseIterable, Sendable, Comparable {
    case asks, unsure, unchecked, trash, gone, paused, setAside, app, server, full, photosClosed, offline, costly, battery, later, through

    private var place: Int { Self.allCases.firstIndex(of: self)! }
    public static func < (one: Self, other: Self) -> Bool { one.place < other.place }

    /* Nil where nothing is backed up to that folder any more. */
    init?(_ ends: BackupEnds) {
        switch ends {
        case .through: self = .through
        case .held(.offline): self = .offline
        case .held(.costly): self = .costly
        case .held(.battery): self = .battery
        case .asks: self = .asks
        case .unsure: self = .unsure
        case .notChosen: return nil
        case .unchecked: self = .unchecked
        case .photosClosed: self = .photosClosed
        case .stopped(.trash): self = .trash
        case .stopped(.folderGone): self = .gone
        case .stopped(.paused): self = .paused
        case .stopped(.setAside): self = .setAside
        case .stopped(.full): self = .full
        case .stopped(.app): self = .app
        case .stopped(.server): self = .server
        case .stopped: self = .later
        }
    }
}

/* What a screen says of backup as a whole. The folder's name, and who can open it, it asks elsewhere. */
public enum BackupSays: Equatable, Sendable {
    /* `last`: when the last photo landed, nil where this phone found all of them there. */
    case done(photos: Int, last: Date?)
    case going(done: Int, photos: Int)
    /* Nothing is left to send, and some older photos still have to be compared. */
    case checking(done: Int, photos: Int)
    case held(BackupHold, photos: Int, size: UInt64)
    case full(photos: Int)
    /* All that came since is there, and the person has to say whether these older ones are to go up. */
    case older(photos: Int)
    /* It got to every photo, and some aren't in HushOS. */
    case partly(done: Int, photos: Int)
    /* Nothing goes on before something is done about it. */
    case stuck(BackupHalt)
}

/*
 * What the runs to one folder found, for its screens (docs/photos-design.md 3.6). It is kept after every step, so that it can be
 * said while none goes on, and after the app was closed. Only numbers: no name and no photo, a Live Photo as one.
 */
public struct BackupSeen: Codable, Equatable, Sendable {
    public var inHushOS = 0
    /* Sent as soon as it can be, and those that have to be compared by reading them. Every other one that isn't there has a reason of its own. */
    public var waits = 0
    public var compares = 0
    public var hidden = 0
    public var mayBeThere = 0
    public var tooLarge = 0
    public var noRoom = 0
    /* How many of each are videos; a Live Photo is a photo. */
    public var videosTooLarge = 0
    public var videosNoRoom = 0
    /* Live Photos whose video says where they were taken, or can't be asked. */
    public var placeInVideo = 0
    public var placeUnread = 0
    /* Not there, and the person hasn't said yet whether they are to go up. */
    public var older = 0
    /* The bytes of those that wait or have to be compared. */
    public var size: UInt64 = 0
    public var last: Date?
    /* Of those that were there, how many the phone surely still has, with the very bytes, and HushOS no longer as they were sent: deleted or changed by others, or lost or damaged there. */
    public var lostThere = 0
    public var unreadable = 0
    /* The person deleted them for good in HushOS, and they are on the phone: not sent again, and not backed up. */
    public var deleted = 0
    /* Those HushOS lost that no run found missing yet, and those. */
    public var unsound = 0
    /* Every photo was looked at. Before that the others only stand where the phone's list has them, and nothing is called backed up. */
    public var whole = true
    /* Nil while a run goes on, and of one that was cut off. */
    public var end: BackupHalt?

    /* No run has looked there yet. */
    static let unseen = { var its = BackupSeen(); its.whole = false; return its }()

    public var photos: Int { inHushOS + waits + compares + hidden + mayBeThere + tooLarge + noRoom + placeInVideo + placeUnread + older }
    private var waiting: Int { waits + compares }
    /* A run got to its end, and what it found stands until another finds something else. */
    var settled: Bool { end == .through && whole }
    func nothingNew(since was: BackupSeen) -> Bool { waiting == 0 && others == was.others }
    private var others: BackupSeen {
        var its = self
        (its.inHushOS, its.size, its.last, its.end, its.whole) = (0, 0, nil, nil, true)
        return its
    }

    /* `allLost`: with those the phone has no more (`BackupFound.lost`). */
    public func says(allLost: Int = 0) -> BackupSays {
        let done = inHushOS - unsound
        let over: BackupSays = if older > 0 { .older(photos: older) }
            else if allLost > 0 { .partly(done: done, photos: photos) }
            else if done == photos { whole ? .done(photos: photos, last: last) : .going(done: done, photos: photos) }
            // Nothing else is left, and a file that broke off each time is only read again at night.
            else if done + compares == photos { .checking(done: done, photos: photos) }
            else { .partly(done: done, photos: photos) }
        func held(_ hold: BackupHold) -> BackupSays { waiting == 0 && whole ? over : .held(hold, photos: waiting, size: size) }
        switch end {
        // It goes on by itself in a moment.
        case nil, .later: return waiting == 0 ? over : waits == 0 ? .checking(done: done + older, photos: photos) : .going(done: done, photos: photos)
        case .through: return over
        case .offline: return held(.offline)
        case .costly: return held(.costly)
        case .battery: return held(.battery)
        // Those that are only compared may be there, and need no room.
        case .full: return waits == 0 ? over : .full(photos: waits)
        case let end?: return .stuck(end)
        }
    }

    /* Several libraries that go to the same folder: what holds up any of them is said, also while no run has got to another yet. */
    static func together(_ all: [BackupSeen]) -> BackupSeen {
        let numbers: [WritableKeyPath<BackupSeen, Int>] = [\.inHushOS, \.waits, \.compares, \.hidden, \.mayBeThere, \.tooLarge, \.noRoom, \.videosTooLarge, \.videosNoRoom,
                                                           \.placeInVideo, \.placeUnread, \.older, \.lostThere, \.unreadable, \.deleted, \.unsound]
        var its = all.dropFirst().reduce(into: all.first ?? .unseen) { sum, one in
            for number in numbers { sum[keyPath: number] += one[keyPath: number] }
            sum.size += one.size
            sum.last = [sum.last, one.last].compactMap(\.self).max()
            sum.whole = sum.whole && one.whole
        }
        let ends = all.filter { $0 != .unseen }.map(\.end), over = ends.compactMap(\.self)
        // What needs the person, or its folder back, comes before what goes on by itself.
        if let stuck = over.filter({ $0 != .through && !BackupWatch.goesOn.contains($0) }).min() { its.end = stuck } else {
            its.end = over.count < ends.count ? nil : over.min().flatMap { $0 != .through || ends.count == all.count ? $0 : nil }
        }
        return its
    }

    fileprivate mutating func count(_ stands: BackupStands, _ by: Int) {
        switch stands {
        case .inHushOS: inHushOS += by
        case .waits: waits += by
        case .compares: compares += by
        case .hidden: hidden += by
        case .mayBeThere: mayBeThere += by
        case .tooLarge: tooLarge += by
        case .noRoom: noRoom += by
        case .placeInVideo: placeInVideo += by
        case .placeUnread: placeUnread += by
        case .older: older += by
        }
    }
}

/* The large videos that are partly there, which may take days. `sent`: of their `size`. */
public struct BackupLarge: Equatable, Sendable {
    public let videos: Int
    public let sent: UInt64
    public let size: UInt64
    public init(videos: Int, sent: UInt64, size: UInt64) { (self.videos, self.sent, self.size) = (videos, sent, size) }
}

/* All a screen needs to say how backup to one folder stands, and to ask about what waits for the person's yes. */
public struct BackupFound: Sendable {
    public internal(set) var seen: BackupSeen
    /* What "Back up anyway" is for now: photos that may be in HushOS already (of a Live Photo each half), and Live Photos whose video says where they were taken, or can't be asked. */
    public let asked: [AskedPhoto]
    public let placeInVideo: [PhotoRef: HeldBackup]
    public let placeUnread: [PhotoRef: HeldBackup]
    public let lost: [PhotoLoss: Int]
    public let large: BackupLarge?
    /* How many Live Photos went up without their video, since Photos has none of them. */
    public let withoutVideo: Int
    public var mayBeThere: Int { Set(asked.map(\.photo.id)).count }

    /* With a part of one on its way, or a question about it, not all is there. */
    public func says() -> BackupSays {
        let its = seen.says(allLost: lost.values.reduce(0, +))
        guard case .done(let photos, _) = its else { return its }
        if large != nil { return .going(done: photos, photos: photos) }
        // A question about one the library can't list just now.
        let waits = Set(asked.map(\.photo.id) + placeInVideo.keys.map(\.id) + placeUnread.keys.map(\.id)).count
        return waits > 0 ? .partly(done: photos, photos: photos + waits) : its
    }
}
extension BackupFound {
    /* Nil before the first run. `sources`: the libraries it is about; one no run has got to counts, or the others would be called all there is. */
    init?(_ list: PhotoList, at place: PhotoTarget, of sources: [String]) throws {
        let all = try sources.map { try list.seen(at: place, of: $0) }
        if all.allSatisfy({ $0 == nil }) { return nil }
        try self.init(seen: .together(all.map { $0 ?? .unseen }), asked: list.asked(at: place, of: sources), placeInVideo: list.heldBack(at: place, of: sources, unread: false),
                      placeUnread: list.heldBack(at: place, of: sources, unread: true), lost: list.mirror.photosLost(at: place), large: list.large(at: place, of: sources), withoutVideo: list.alone(at: place))
    }
}

/*
 * Follows one run (`BackupRun.run`: `listed` with the photos of each round, then `told`, then `ended`) and keeps what it found.
 * A photo the run hasn't looked at yet stands where the phone's list has it, or every time the screen would begin at nothing. As
 * long as it finds nothing new, what the last whole run found stays: that one looked at every photo.
 */
final class BackupWatch: Sendable {
    /* `looked`: by this run. */
    private struct Its {
        let stands: BackupStands
        let size: UInt64
        let looked: Bool
        let video: Bool
    }
    private struct Now {
        var all: [PhotoRef: Its] = [:]
        var seen = BackupSeen()
        /* Every file of them. */
        var files: Set<PhotoRef> = []
        /* The library's marks of what HushOS had lost by then. */
        var marks: [PhotoRef: String] = [:]
        /* Those a look found another answer for since they were listed: they may have been edited just now. */
        var changed: Set<String> = []
        var unlooked = 0
        var listed = false
        /* Not listed for now (`PhotoList.apart`): the question about them, or the yes, stands. */
        var apart: [PhotoRef: BackupStands] = [:]
        var kept: BackupSeen?
        /* As it was before the photos were listed (`PhotoList.anew`). */
        var anew: String?

        mutating func put(_ photo: PhotoRef, _ its: Its?) {
            if let was = all.removeValue(forKey: photo) { count(was, -1) }
            guard let its else { return }
            all[photo] = its
            count(its, 1)
        }
        private mutating func count(_ its: Its, _ by: Int) {
            seen.count(its.stands, by)
            if its.video {
                if its.stands == .tooLarge { seen.videosTooLarge += by }
                if its.stands == .noRoom { seen.videosNoRoom += by }
            }
            if its.stands == .waits || its.stands == .compares { seen.size = by > 0 ? seen.size + its.size : seen.size - its.size }
            if !its.looked { unlooked += by }
        }
    }
    /* Whatever these leave undone, the next run does by itself. */
    static let goesOn: Set<BackupHalt?> = [nil, .later, .offline, .costly, .battery]
    /* A database of its own, asked only while `now` is held. */
    nonisolated(unsafe) private let list: PhotoList
    private let place: PhotoTarget
    private let source: String
    private let now: Mutex<Now>

    init(_ list: PhotoList, at place: PhotoTarget, of source: String) {
        (self.list, self.place, self.source) = (list, place, source)
        now = Mutex(Now(kept: try? list.seen(at: place, of: source), anew: try? list.anew()))
    }

    /* Before the choice is read that they are listed by. */
    func lists() { now.withLock { $0.anew = try? list.anew() } }

    func listed(_ photos: [PickedPhoto], marks: [PhotoRef: String], apart: [PhotoRef: BackupStands] = [:]) {
        now.withLock { now in
            (now.marks, now.changed, now.apart) = (marks, [], apart)
            let stood = (try? list.stood(at: place)) ?? { _ in .waits }
            let here = Set(photos.map(\.photo))
            for photo in now.all.keys where !here.contains(photo) { now.put(photo, nil) }
            for (photo, stands) in apart { now.put(photo, Its(stands: stands, size: 0, looked: true, video: false)) }
            for one in photos {
                let was = now.all[one.photo]
                now.put(one.photo, Its(stands: was?.stands ?? stood(one), size: one.size ?? 0, looked: was?.looked == true, video: one.isVideo))
            }
            now.files = Set(photos.flatMap(\.files))
            now.listed = true
            keep(&now, nil)
        }
    }
    func told(_ some: [PhotoRef: BackupStands?]) {
        now.withLock { now in
            for (photo, stands) in some {
                if stands == nil { for role in ["", PhotoRef.video] { now.files.remove(PhotoRef(id: photo.id, role: role)) } }
                if stands != now.all[photo]?.stands { now.changed.insert(photo.id) }
                now.put(photo, (stands ?? now.apart[photo]).map { Its(stands: $0, size: now.all[photo]?.size ?? 0, looked: true, video: now.all[photo]?.video == true) })
            }
            keep(&now, nil)
        }
    }
    /* The files that are listed, none that is gone since. */
    var files: Set<PhotoRef> { now.withLock { $0.files } }
    /* `marks`: once more, for what HushOS was found to have lost since. */
    func ended(_ ends: BackupEnds, marks: [PhotoRef: String]) {
        now.withLock { now in
            now.marks.merge(marks) { _, now in now }
            // A screen's numbers alone: what the disk refuses is said anew by the next step.
            if let end = BackupHalt(ends) { keep(&now, end) } else { try? list.keepSeen(nil, at: place, of: source, anew: now.anew) }
        }
    }

    private func keep(_ now: inout Now, _ end: BackupHalt?) {
        let was = now.kept ?? .unseen
        var seen = was
        // One that stops before it could list anything knows only why.
        if now.listed {
            // Without them it would say that all is well.
            guard let all = try? list.lostOnes(at: place, among: now.files), let files = try? list.mirror.photosLostMarks(at: place) else { return }
            // Under the mark they were read at last: by the row as it is now, for a look may have taken it off. Of a Live Photo each half that is lost.
            let others = Set(files.filter { now.files.contains($0) && (now.changed.contains($0.id) || $1 == nil || $1 != now.marks[$0]) }.map(\.key.id)), sure = all.filter { $0.value != .deleted && !others.contains($0.key.id) }
            seen = now.seen
            seen.lostThere = sure.values.count { $0 == .lostThere }
            seen.unreadable = sure.count - seen.lostThere
            // No edit took their place.
            let there = all.filter { now.all[$0.key]?.stands == .inHushOS }
            (seen.unsound, seen.deleted) = (there.count, there.values.count { $0 == .deleted })
            seen.last = try? list.lastLanded(at: place)
            seen.whole = end == .through || now.unlooked == 0
        }
        seen.end = end
        if was.settled, seen.nothingNew(since: was), Self.goesOn.contains(end) { return }
        try? list.keepSeen(seen, at: place, of: source, anew: now.anew)
        now.kept = seen
    }
}

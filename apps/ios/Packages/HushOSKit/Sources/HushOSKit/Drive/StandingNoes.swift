import Foundation
import os

/*
 * What HushOS last refused of what all files of a drive wait for, for as long as that is its last word on it: this version of the
 * app, the own drive, a family. One for each session, whichever of its vaults heard it: in the Files extension the own drive and
 * the families have one each. It is asked when nobody answered for a file, and once more right before the copy this phone keeps is
 * handed out for that (`DriveAPI.standingNo`).
 *
 * A no stands from the moment it comes. A good answer to the same question takes it off, asked after it came: another one says
 * nothing of it, as a family's own row says nothing of its member list. A 401 is `SessionVerdicts`', on the disk, where another process
 * may lift it too; it stands here only where it couldn't be written (`suspended`).
 */
final class StandingNoes: @unchecked Sendable {
    /* `of`: a family, or the drive a feed is of, by its id in lowercase. */
    enum Whose: Hashable, Sendable {
        case everyone, own, families, of(String)
        static func of(id: String) -> Whose { .of(id.lowercased()) }
    }

    /* A question all files of a drive wait for. */
    private struct Question: Hashable {
        let whose: Whose, asked: String

        static let version = Question(whose: .everyone, asked: "version")
        /* A 401, by its name (`suspended`). */
        var isSession: Bool { whose == .everyone && self != .version }

        init(whose: Whose, asked: String) { (self.whose, self.asked) = (whose, asked) }

        init?(_ request: URLRequest) {
            guard request.httpMethod ?? "GET" == "GET", let parts = request.url?.pathComponents.map({ $0.lowercased() }), let last = parts.last else { return nil }
            let before = parts.dropLast().last ?? ""
            switch last {
            case "workspace": self.init(whose: .own, asked: last)
            case "spaces", "groups": self.init(whose: .families, asked: last)
            case "changes", "rosters", "identities": self.init(whose: .of(before), asked: last)
            default:
                guard before == "groups" else { return nil }
                self.init(whose: .of(last), asked: before)
            }
        }
    }

    private let lock = NSLock()
    private var count: UInt64 = 0
    private var noes: [Question: (at: UInt64, no: DriveAPIError)] = [:]

    private static let sessions = OSAllocatedUnfairLock(initialState: [String: StandingNoes]())
    static func of(_ session: SharedKeychain.Session) -> StandingNoes {
        sessions.withLock { all in
            if let noes = all[session.tag] { return noes }
            let noes = StandingNoes()
            all[session.tag] = noes
            return noes
        }
    }

    /* Taken before a request goes: its answer takes off only what was heard by then. */
    var now: UInt64 { lock.withLock { count } }
    var any: Bool { lock.withLock { !noes.isEmpty } }

    /* Said by whoever reads the answer to `request`, once it could be read: a page, or an answer that isn't whole, is none. */
    func good(_ request: URLRequest, asked: UInt64) {
        guard let question = Question(request) else { return }
        takeOff(asked) { $0 == question || $0.whose == .everyone }
    }

    /* In HushOS's own words, whatever its code: a proxy's page refuses nothing. */
    func heard(_ status: Int, _ body: Data, to request: URLRequest) {
        guard DriveAPI.isNo(status, body), status != 401, DriveAPIError.ownCode(try? JSONSerialization.jsonObject(with: body) as? [String: Any]) != nil else { return }
        let tooOld = status == 426
        // Also where it is only about that request, which is looked into (`served`).
        if tooOld { stands(.version, DriveAPI.tooOld) }
        // Not as one of the item's own (404, 403), for which Files would take the file away.
        if let question = Question(request) { stands(question, tooOld ? DriveAPI.tooOld : .server(DriveAPIError.own, DriveAPIError.noReply)) }
    }

    /* The server serves this version: each 426 heard by `asked` was about its own request. Of the session that says nothing. */
    func served(asked: UInt64) { takeOff(asked) { $0 == .version } }

    /* A 401 by its name in `SessionVerdicts`, which didn't take it: the disk is full. */
    func suspended(_ name: String, _ session: SharedKeychain.Session) { stands(Question(whose: .everyone, asked: name), .notAuthenticated(session: session.tag)) }
    var suspensions: [String] { lock.withLock { noes.keys.filter(\.isSession).map(\.asked) } }
    func lift(_ names: [String]) { takeOff(.max) { $0.isSession && names.contains($0.asked) } }

    /* The last one that stands for any of `whose`, or for everyone. A session that is out goes before any other, as one on the disk does. */
    func no(for whose: Set<Whose>) -> DriveAPIError? {
        lock.withLock {
            let its = noes.filter { $0.key.whose == .everyone || whose.contains($0.key.whose) }
            return (its.first { $0.key.isSession } ?? its.max { $0.value.at < $1.value.at })?.value.no
        }
    }

    private func stands(_ question: Question, _ no: DriveAPIError) {
        lock.withLock {
            count += 1
            noes[question] = (count, no)
        }
    }

    private func takeOff(_ asked: UInt64, _ which: (Question) -> Bool) {
        lock.withLock { noes = noes.filter { $0.value.at > asked || !which($0.key) } }
    }
}

extension DriveAPI {
    /* What HushOS last refused for all files of `whose`, where that still stands, a session that is over or suspended, or may be, included. */
    func standingNo(for whose: Set<StandingNoes.Whose>) -> DriveAPIError? {
        SessionVerdicts.isOut(session) || SessionVerdicts.isUnreadable ? .notAuthenticated(session: session.tag) : standing.no(for: whose)
    }
}

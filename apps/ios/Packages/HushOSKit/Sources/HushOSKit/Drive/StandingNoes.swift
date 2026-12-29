import Foundation
import os

/*
 * What HushOS last refused of what all files of a drive wait for, for as long as that is its last word on it: this version of the
 * app, the own drive, a family. One for each session, whichever of its vaults heard it: in the Files extension the own drive and
 * the families have one each. It is asked in one place, right before a copy this phone keeps is handed out because nobody answered
 * (`no(for:)`).
 *
 * A no stands from the moment it comes. A good answer to the same question takes it off, asked after it came: another one says
 * nothing of it, as a family's own row says nothing of its member list. A 401 isn't kept here: `SessionVerdicts` has it, on the disk,
 * and every gate reads that.
 */
final class StandingNoes: @unchecked Sendable {
    /* `of`: a family, or the drive a feed is of, by its id in lowercase. */
    enum Whose: Hashable, Sendable {
        case everyone, own, families, of(String)
        static func of(id: String) -> Whose { .of(id.lowercased()) }
    }

    /* A question all files of a drive wait for, and what a good answer to it has. */
    private struct Question: Hashable {
        let whose: Whose, asked: String
        var has = ""

        init(whose: Whose, asked: String, has: String = "") { (self.whose, self.asked, self.has) = (whose, asked, has) }

        init?(_ request: URLRequest) {
            guard request.httpMethod ?? "GET" == "GET", let parts = request.url?.pathComponents.map({ $0.lowercased() }), let last = parts.last else { return nil }
            let before = parts.dropLast().last ?? ""
            switch last {
            case "workspace": self.init(whose: .own, asked: last, has: "workspaceId")
            case "changes": self.init(whose: .of(before), asked: last, has: "changes")
            case "spaces", "groups": self.init(whose: .families, asked: last, has: last)
            case "rosters", "identities": self.init(whose: .of(before), asked: last, has: last)
            default:
                guard before == "groups" else { return nil }
                self.init(whose: .of(last), asked: before, has: "members")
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

    /* Taken as a request goes: its answer takes off only what was heard by then. */
    var now: UInt64 { lock.withLock { count } }

    func heard(_ status: Int, _ body: Data, to request: URLRequest, asked: UInt64) {
        let question = Question(request)
        if (200 ..< 300).contains(status) {
            // Read once more only where something stands: a page can be 5 MB.
            guard let question, lock.withLock({ noes.values.contains { $0.at <= asked } }),
                  let json = try? JSONSerialization.jsonObject(with: ItemsSaid.short(body)) as? [String: Any], json[question.has] is String || json[question.has] is [Any] else { return }
            return takeOff(asked) { $0 == question || $0.whose == .everyone }
        }
        // In HushOS's own words, whatever its code: a proxy's page refuses nothing.
        guard DriveAPI.isNo(status, body), status != 401, DriveAPI.ownCode(try? JSONSerialization.jsonObject(with: body) as? [String: Any]) != nil else { return }
        let tooOld = status == 426
        // Also where it is only about that request, which is looked into (`lookedInto`).
        if tooOld { stands(Self.everyone(request), DriveAPI.tooOld) }
        // Not as one of the item's own (404, 403), for which Files would take the file away.
        if let question { stands(question, tooOld ? DriveAPI.tooOld : .server(DriveAPIError.own, DriveAPIError.noReply)) }
    }

    /* The server still serves this version: the 426 to `request`, heard by `asked`, was about that request alone. */
    func lookedInto(_ request: URLRequest, asked: UInt64) {
        let one = Self.everyone(request)
        takeOff(asked) { $0 == one }
    }

    /* The last one that stands for any of `whose`, or for everyone. */
    func no(for whose: Set<Whose>) -> DriveAPIError? {
        lock.withLock { noes.filter { $0.key.whose == .everyone || whose.contains($0.key.whose) }.max { $0.value.at < $1.value.at }?.value.no }
    }

    private static func everyone(_ request: URLRequest) -> Question { Question(whose: .everyone, asked: "\(request.httpMethod ?? "GET") \(request.url?.path ?? "")") }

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

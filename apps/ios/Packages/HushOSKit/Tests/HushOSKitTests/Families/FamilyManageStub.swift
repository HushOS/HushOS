import Foundation
import HushOSCore
@testable import HushOSKit

/*
 * The family stub server's manager routes, as Android's FamilyFixture for #265: the phone's
 * account (the fixture's member) made a manager with the group key sealed to it (route 8), people
 * waiting to join (16) who can be pinned through the contacts lookup, invitations (11, 12, 13),
 * Not now (26), Let them in (17) applied as the server applies it (stale unless built at the
 * head's revision, the roster checked to follow the chain, the person let in), owed grants (22),
 * and settings reads that can fail. Every roster call's bytes and HushOS-Client header are kept.
 */
final class ManageStub: @unchecked Sendable {
    /* Route 2's roles for the phone's account. */
    var listedRoles: [String] = []
    var keySeal: [String: Any]?
    /* The successions the chain carries (managing taken from someone replaces the family's key), served on route 5. */
    var successions: [SignedGroupStatement] = []
    var pendingRows: [[String: Any]] = []
    var pendingAnswer: (Int, Any)?
    var invitationRows: [[String: Any]] = []
    var invitationsAnswer: (Int, Any)?
    /* Answers routes 11, 13 and 26 instead of the server's. */
    var manageAnswer: (Int, Any)?
    /* Scripted answers for route 17, oldest first (each handed the body); then applied as the server would. */
    var admitAnswers: [@Sendable ([String: Any]) -> (Int, Any)?] = []
    /* Scripted answers for route 18 (a role change), oldest first; then applied as the server would. */
    var memberAnswers: [@Sendable ([String: Any]) -> (Int, Any)?] = []
    /* Every route 18 call: whose roles it changes. */
    var memberCalls: [String] = []
    var callBodies: [Data] = []
    /* Folder deletions sent (route 21's delete), by the folder's id. */
    var deletions: [(workspaceId: String, body: Data)] = []
    /* Scripted answers for them, oldest first; then applied as the server would. */
    var deletionAnswers: [@Sendable ([String: Any]) -> (Int, Any)?] = []
    var callClients: [String] = []
    /* Each admission's HushOS-Group-Write, as sent ("" without one). */
    var admitGroupWrites: [String] = []
    var grantPosts: [(workspaceId: String, body: Data)] = []
    var grantsAnswer: (Int, Any)?
    var failSettingsReads = false
    /* People the contacts lookup answers for, by email, and route 6 names. */
    var people: [String: (person: FamilyPerson, name: String)] = [:]
    var invites: [[String: Any]] = []
    var cancelled: [String] = []
    var declined: [String] = []
    /* Runs as a request arrives (method, path), before it is answered. */
    var beforeAnswer: (@Sendable (String, String) -> Void)?
    var identitiesFail = false
    /* Route 7 calls (a settings change), their bodies. */
    var rosterCalls: [Data] = []
    /* Route 33 (taking over) calls, their bodies, its scripted answers (nil: as the server would), and answers lost after it landed. */
    var takeoverCalls: [Data] = []
    var takeoverAnswers: [@Sendable () -> (Int, Any)?] = []
    var loseTakeoverAnswers = 0
    /* Route 31's answer instead of starting one, and who takes over then. */
    var askAnswer: (Int, Any)?
    var asked: String?
    /* Links from the keys a member had to the ones they have, by user id, as route 6 serves them. */
    var links: [String: [[String: Any]]] = [:]
    /* The phone's own account's keys since it replaced them on another device. */
    var renewed: FamilyPerson?
    /* Those it had between its first ones and `renewed`. */
    var between: [FamilyPerson] = []
    /* The addresses the contact lookup was asked for, and what it answers for some of them instead. */
    var lookups: [String] = []
    var lookupAnswers: [String: Int] = [:]
    /* Route 10: a new family key on the list there is, each call's body. */
    var keySuccessions: [[String: Any]] = []
    var successionAnswer: (Int, Any)?
    /* Whether a member list is refused while a folder's key is owed to somebody it has none for (`dueGrants`), as the server does. */
    var asksGrants = false
    var standalone = 0
    /* Links made (POST /nodes/:id/links), their bodies. */
    var linkPosts: [[String: Any]] = []
    /* Shares and links ended: "DELETE <path>" and the workspace the body named. */
    var ended: [(path: String, workspaceId: String?)] = []
    /* Ends carried out whose answer is lost (503 after), counted down; and an answer given instead of ending anything. */
    var loseEndAnswers = 0
    var endRefusal: (Int, Any)?
    /* Items due for new keys (GET /workspaces/:id/rekeys), until a key change of theirs finishes. */
    var due: [String] = []
    /* Key changes started (POST /nodes/:id/rotation), by node, and scripted answers by node instead of starting one. */
    var rotationStarts: [String] = []
    var startAnswers: [String: (Int, Any)] = [:]
    /* Document PUTs answered 503 before anything is stored, counted down. */
    var failDocumentPuts = 0
    /* Document PUTs stored whose answer is lost, counted down. */
    var losePutAnswers = 0
    /* Document reads answered 503, counted down. */
    var failDocumentGets = 0
    /* The item's change number each share and link named, in order: nil for one that named none. */
    var grantsNamed: [Int?] = []
    /* Grants made for one version alone, "<node>/<version>/shares" or "links"; and a refusal answered instead. */
    var versionGrants: [String] = []
    var versionGrantRefusal: (Int, Any)?
    /* Runs as a grant for one version arrives, before the server makes it. */
    var beforeVersionGrant: (@Sendable () -> Void)?
    /* Items a link was made for. */
    var linkedNodes: Set<String> = []
    /* Links by node with their records, as GET /nodes/:id/links serves them until they end; and an answer instead. */
    var nodeLinks: [String: [[String: Any]]] = [:]
    var linksAnswer: (Int, Any)?
    /* What every document PUT is answered with instead. */
    var documentPutRefusal: (Int, Any)?
    /* Document PUTs refused 409 `key-changed`, counted down; and the key version each PUT named. */
    var keyChangedPuts = 0
    var putKeyVersions: [UInt64?] = []
    /* Answers GET /workspaces/:id/rekeys and POST /nodes/:id/shares instead of the server. */
    var rekeysAnswer: (Int, Any)?
    var shareAnswer: (Int, Any)?
    /* Shares by node, as the server keeps them: one per grantee (a new one replaces theirs), each with its record. */
    var nodeShares: [String: [[String: Any]]] = [:]
    /* Each record ever sent for a node and grantee, oldest first: what a stale server could serve instead. */
    var recordHistory: [String: [[String: Any]]] = [:]
    /* Route 24 calls (Replace keys), their bodies. */
    var areaRotationCalls: [Data] = []
    /* Route 7 answers, one per call (nil: as the server would); then applied as the server would. */
    var rosterAnswers: [@Sendable () -> (Int, Any)?] = []
    /* A call that lands puts its folder keys in force too (`landKeys`), and who granted the phone the folder's key then. */
    var landsKeys = false
    var granter: String?
    /* Route 28 calls: the run they name. */
    var previousRoots: [String] = []
    /* Route 28's answer: none set, the key is put again. */
    var previousRootAnswer: (Int, Any)?
    /* Scripted answers for route 24, oldest first (nil: as the server would); then applied as the server would. */
    var areaRotationAnswers: [@Sendable () -> (Int, Any)?] = []
    /* Runs as a document is read, with its kind and how often that kind was read, before it is answered. */
    var beforeDocumentGet: (@Sendable (String, Int) -> Void)?
    var documentGets: [String: Int] = [:]
    /* GET /groups/:id/shares (the managers' list of every share and link): its answer; none set, an empty list. */
    var familyListing: (Int, Any)?
    /* What a read of any of a folder's documents answers in place of what is stored: a body with something missing. */
    var documentAnswer: Any?
    /* Removals sent (route 19), their bodies, and scripted answers, oldest first (nil: as the server would); then applied as the server would. */
    var removeCalls: [Data] = []
    var removeAnswers: [@Sendable ([String: Any]) -> (Int, Any)?] = []
    /* Whose changes were paused (route 27), each time asked; an answer instead; and route 3's `due.holds`. */
    var paused: [String] = []
    var pauseAnswer: (Int, Any)?
    var holds: [[String: Any]] = []
    /* What the removal preview answers: none set, no plan ends. */
    var previewAnswer: (Int, Any)?
    /* Links route 29 serves on the top folder, as the rotation work route serves them. */
    var rootLinks: [[String: Any]] = []
}

/*
 * `body` on a thread with an 8 MB stack, waited for: the core's ML-DSA keys run past a test's or a
 * loading thread's stack (onLargeStack, for code that can't await).
 */
final class LargeStackBox<T>: @unchecked Sendable {
    var run: (() throws -> T)?
    var result: Result<T, Error>?
}

func onLargeStackNow<T>(_ body: () throws -> T) throws -> T {
    try withoutActuallyEscaping(body) { body in
        let box = LargeStackBox<T>()
        box.run = body
        let done = DispatchSemaphore(value: 0)
        let thread = Thread {
            box.result = Result { try box.run!() }
            // Let go of the closure before the caller goes on: it must not outlive the call.
            box.run = nil
            done.signal()
        }
        thread.stackSize = 8 << 20
        thread.start()
        done.wait()
        return try box.result!.get()
    }
}

extension FamilyServer {
    /* The head's revision: each list, and each new family key that came without one. */
    var revision: Int { chain.count + manage.standalone }

    /* The chain as the creator's device accepted it: what their next roster is built over. Under the lock. */
    func creatorChain(_ rosters: [SignedGroupStatement]? = nil, succession: SignedGroupStatement? = nil) throws -> AcceptedRosters {
        let f = family
        let successions = manage.successions + [succession].compactMap { $0 }
        let rosters = rosters ?? chain
        return try onLargeStackNow {
            guard case .accepted(let chain) = try acceptRosters(groupId: f.groupId, firstKeys: try f.firstKeys, anchor: .created, pins: [], rosters: rosters,
                                                               successions: successions, mlDsaKeys: try signerKeys(), me: f.creator.own, cache: nil)
            else { throw FamilyFailure(message: "the creator's chain didn't accept") }
            return chain
        }
    }

    /* Every signer's ML-DSA key by digest, as route 5 serves them: with the account's own once it replaced them. Under the lock. */
    func signerKeys() throws -> [String: String] {
        var keys = try family.signerKeys
        if let own = manage.renewed?.keys.mlDsaPublicKey { keys[try digest(own)] = own }
        return keys
    }

    /* Grace replaced her keys on her own device: route 6 serves them with the link, and route 3 tells managers. */
    func replaceKeys(of email: String, upgrading: Bool = false) throws -> FamilyPerson {
        guard let held = lock.withLock({ manage.people[email] }) else { throw FamilyFailure(message: "nobody with that address") }
        let (person, link) = try onLargeStackNow { upgrading ? try held.person.upgrading() : try held.person.replacingKeys() }
        lock.withLock {
            manage.people[email] = (person, held.name)
            manage.links[person.userId.lowercased()] = [link]
            dueFoldIn.append(person.userId.lowercased())
        }
        return person
    }

    /* The phone's own account did, on another device. */
    func replaceOwnKeys(upgrading: Bool = false) throws -> FamilyPerson {
        let before = lock.withLock { manage.renewed }
        let (person, link) = try onLargeStackNow { [family] in
            let mine = before ?? family.member
            return upgrading ? try mine.upgrading() : try mine.replacingKeys()
        }
        lock.withLock {
            if let before { manage.between.append(before) }
            manage.renewed = person
            manage.links[person.userId.lowercased(), default: []].append(link)
            dueFoldIn.append(person.userId.lowercased())
        }
        return person
    }

    /*
     * The creator makes the phone's account a manager (roster 3, after its admission at 2) and
     * seals the family's key to it: what it needs to let anyone in.
     */
    func memberManages() throws {
        let f = family
        try lock.withLock {
            let accepted = try creatorChain([f.r1, f.r2])
            let members = accepted.roster().members.map { member -> RosterMember in
                var member = member
                if member.userId == f.member.userId.lowercased() { member.roles = [.members] }
                return member
            }
            let r3 = try onLargeStackNow {
                try rosterSign(roster: try rosterNext(chain: accepted, members: members, signerUserId: f.creator.userId, areaKeys: nil, retireAreas: nil, format: nil),
                               groupSeed: f.groupSeed, signer: f.creator.keys)
            }
            chain = [f.r1, f.r2, r3]
            manage.listedRoles = ["members"]
            let head = try creatorChain()
            let digest = rosterDigest(statement: r3.statement)
            let sealed = try onLargeStackNow { try groupKeySeal(seed: f.groupSeed,
                                          ctx: GroupKeySealContext(groupId: f.groupId, groupKeyVersion: 1, holderUserId: f.member.userId.lowercased(),
                                                                   holderKeyVersion: f.member.keys.keyVersion, sealerUserId: f.creator.userId, rosterVersion: 3,
                                                                   rosterDigest: digest),
                                          chain: head, holderKemPublicKey: try base64urlDecode(value: f.member.keys.kemPublicKey!), sealer: f.creator.keys) }
            manage.keySeal = ["groupKeyVersion": 1, "holderKeyVersion": f.member.keys.keyVersion, "sealerUserId": f.creator.userId, "rosterVersion": 3,
                              "rosterDigest": digest, "envelope": base64urlEncode(bytes: sealed)]
        }
    }

    /*
     * The creator signs a member list where `roles` are each person's roles (by user id), the rest as
     * they are: another device's role change (billing moved, a handover half done). Under the lock.
     */
    func creatorSetsRoles(_ roles: [String: [GroupRole]]) throws {
        let f = family
        try lock.withLock {
            let accepted = try creatorChain()
            let members = accepted.roster().members.map { member -> RosterMember in
                var member = member
                if let set = roles[member.userId.lowercased()] { member.roles = set }
                return member
            }
            chain += [try onLargeStackNow {
                try rosterSign(roster: try rosterNext(chain: accepted, members: members, signerUserId: f.creator.userId, areaKeys: nil, retireAreas: nil, format: nil),
                               groupSeed: f.groupSeed, signer: f.creator.keys)
            }]
        }
    }

    /* The creator, on their own device, signs `person`'s entry as `edit` leaves it: let in again, or named with changed keys. */
    func creatorEdits(_ person: String, _ edit: (inout RosterMember) throws -> Void) throws {
        let f = family
        try lock.withLock {
            let accepted = try creatorChain()
            let members = try accepted.roster().members.map { member -> RosterMember in
                var member = member
                if member.userId.lowercased() == person.lowercased() { try edit(&member) }
                return member
            }
            chain += [try onLargeStackNow {
                try rosterSign(roster: try rosterNext(chain: accepted, members: members, signerUserId: f.creator.userId, areaKeys: nil, retireAreas: nil, format: nil),
                               groupSeed: f.groupSeed, signer: f.creator.keys)
            }]
        }
    }

    /* Another manager sets who may share from the family's folders. */
    func creatorSetsSharing(_ policy: SharingPolicy) throws {
        let f = family
        try lock.withLock {
            let accepted = try creatorChain()
            chain += [try onLargeStackNow {
                try rosterSign(roster: try rosterNext(chain: accepted, members: accepted.roster().members, signerUserId: f.creator.userId, areaKeys: nil,
                                                      retireAreas: nil, format: nil, policies: ["sharing": sharingPolicyValue(policy: policy)]),
                               groupSeed: f.groupSeed, signer: f.creator.keys)
            }]
        }
    }

    /* The creator names `userId` the family's stand-in. */
    func creatorNamesStandIn(_ userId: String) throws {
        let f = family
        try lock.withLock {
            let accepted = try creatorChain()
            chain += [try onLargeStackNow {
                try rosterSign(roster: try rosterNext(chain: accepted, members: accepted.roster().members, signerUserId: f.creator.userId, areaKeys: nil,
                                                      retireAreas: nil, format: nil, policies: ["standIn": userId.lowercased()]),
                               groupSeed: f.groupSeed, signer: f.creator.keys)
            }]
        }
    }

    /* The creator lets `person` in on their own: the member list names them, and the server says who they are. */
    func creatorLetsIn(_ person: FamilyPerson, email: String, name: String) throws {
        let f = family
        try lock.withLock {
            manage.people[email] = (person, name)
            let accepted = try creatorChain()
            chain += [try onLargeStackNow {
                let roster = accepted.roster()
                return try rosterSign(roster: try rosterNext(chain: accepted, members: roster.members + [person.entry([], since: roster.rosterVersion + 1)],
                                                             signerUserId: f.creator.userId, areaKeys: nil, retireAreas: nil, format: nil),
                                      groupSeed: f.groupSeed, signer: f.creator.keys)
            }]
        }
    }

    /* The creator changes the member list on their own (a roster that only re-signs it): another manager's win. */
    func creatorChangesTheList() throws {
        let f = family
        try lock.withLock {
            let accepted = try creatorChain()
            chain += [try onLargeStackNow {
                try rosterSign(roster: try rosterNext(chain: accepted, members: accepted.roster().members, signerUserId: f.creator.userId,
                                                      areaKeys: nil, retireAreas: nil, format: nil),
                               groupSeed: f.groupSeed, signer: f.creator.keys)
            }]
        }
    }

    /* Route 16 serves `invitation` (id, invitedBy, statement, signature) with `userId`'s row: the invitation they accepted. */
    func accepted(_ userId: String, invitation: [String: Any]) {
        lock.withLock {
            guard let at = manage.pendingRows.firstIndex(where: { ($0["userId"] as? String) == userId.lowercased() }) else { return }
            manage.pendingRows[at]["invitation"] = invitation
        }
    }

    /* `person` accepted an invitation and waits to be let in, with the identity HushOS serves for them now. */
    func waiting(_ person: FamilyPerson, email: String, name: String) {
        lock.withLock {
            manage.people[email] = (person, name)
            manage.pendingRows.removeAll { $0["userId"] as? String == person.userId.lowercased() }
            manage.pendingRows.append(["userId": person.userId.lowercased(), "name": name, "email": email, "roles": [String](),
                                       "acceptedAt": "2026-11-02T10:00:00.000Z", "identity": Self.served(person), "inFamily": false])
        }
    }

    static func served(_ person: FamilyPerson) -> [String: Any] {
        let keys = person.keys
        return ["keyVersion": keys.keyVersion, "encryptionPublicKey": keys.encryptionPublicKey, "signingPublicKey": keys.signingPublicKey,
                "mlDsaPublicKey": keys.mlDsaPublicKey!, "kemPublicKey": keys.kemPublicKey!, "keysSignature": person.envelope.keysSignature ?? ""]
    }

    var callBodies: [Data] { lock.withLock { manage.callBodies } }
    var deletions: [(workspaceId: String, body: Data)] { lock.withLock { manage.deletions } }
    var callClients: [String] { lock.withLock { manage.callClients } }

    /* The manager routes; nil for anything else. */
    func manageRoute(_ request: URLRequest, method: String, path: String, body: Data?, sent: [String: Any]) -> (Int, Any)? {
        let f = family
        let hook = lock.withLock { manage.beforeAnswer }
        hook?(method, path)
        if method == "GET", path == "/api/auth/settings", lock.withLock({ manage.failSettingsReads }) {
            return (503, ["message": "HushOS is temporarily unavailable."])
        }
        if method == "POST", path == "/api/auth/contacts/lookup" {
            let asked = sent["email"] as? String ?? ""
            if let status = lock.withLock({ manage.lookups.append(asked); return manage.lookupAnswers[asked] }) { return (status, ["message": "No."]) }
            guard let email = sent["email"] as? String, let (person, name) = lock.withLock({ manage.people[email] }) else {
                return (404, ["message": "No HushOS account uses that email."])
            }
            let served = person.envelope
            let link = lock.withLock { manage.links[person.userId.lowercased()]?.last }
            return (200, ["contact": [
                "upgrade": link?["kind"] as? String == "upgrade" ? link as Any : NSNull(),
                "userId": person.userId, "name": name, "email": email, "keyVersion": served.keyVersion, "identityVersion": Int(served.version),
                "encryptionPublicKey": served.encryptionPublicKey, "signingPublicKey": served.signingPublicKey,
                "mlDsaPublicKey": served.mlDsa?.publicKey as Any, "kemPublicKey": served.kem?.publicKey as Any, "keysSignature": served.keysSignature as Any,
            ]])
        }
        if let routed = sharingRoute(method: method, path: path, sent: sent) { return routed }
        let group = "/api/groups/\(f.groupId)"
        guard path.hasPrefix(group) else { return nil }
        let rest = String(path.dropFirst(group.count))
        let parts = rest.split(separator: "/").map(String.init)
        let handled = ["key-seal", "pending", "invitations", "members", "areas"].contains(parts.first ?? "")
            && !(parts.first == "areas" && parts.last != "grants")
        if handled, notMember { return (404, ["code": "not-member", "message": "You are not in this group."]) }
        switch (method, parts) {
        case ("POST", ["key-successions"]):
            return lock.withLock {
                manage.keySuccessions.append(sent)
                if let answer = manage.successionAnswer { return answer }
                guard (sent["expectedRevision"] as? NSNumber)?.intValue == revision else {
                    return (409, ["code": "stale", "message": "Another change to the family landed first."])
                }
                guard let succession = (sent["succession"] as? [String: Any]).flatMap(Self.signed), (try? creatorChain(succession: succession)) != nil else {
                    return (400, ["code": "invalid", "message": "The change was refused."])
                }
                manage.successions.append(succession)
                manage.standalone += 1
                keepSeal(sent)
                return (200, ["ok": true])
            }
        case ("POST", ["rosters"]):
            let scripted = lock.withLock { () -> (@Sendable () -> (Int, Any)?)? in
                manage.rosterCalls.append(body ?? Data())
                manage.callBodies.append(body ?? Data())
                return manage.rosterAnswers.isEmpty ? nil : manage.rosterAnswers.removeFirst()
            }
            if let answer = scripted?() { return answer }
            return lock.withLock { apply(sent, userId: "") }
        case ("POST", ["takeover"]):
            return lock.withLock {
                if let answer = manage.askAnswer { return answer }
                manage.asked = f.member.userId.lowercased()
                return (200, ["userId": f.member.userId.lowercased(), "readyAt": "2026-11-30T09:00:00.000Z"])
            }
        case ("POST", ["takeover", "finish"]):
            let scripted = lock.withLock { () -> (@Sendable () -> (Int, Any)?)? in
                manage.takeoverCalls.append(body ?? Data())
                return manage.takeoverAnswers.isEmpty ? nil : manage.takeoverAnswers.removeFirst()
            }
            if let answer = scripted?() { return answer }
            return lock.withLock {
                // The same call again, its answer lost: as it was answered.
                let known = (sent["roster"] as? [String: Any]).flatMap(Self.signed).map { next in chain.contains { $0.statement == next.statement } } ?? false
                let answer: (Int, Any) = known ? (200, ["replayed": true]) : apply(sent, userId: "")
                if answer.0 == 200 { manage.listedRoles = ["members"] }
                guard manage.loseTakeoverAnswers > 0 else { return answer }
                manage.loseTakeoverAnswers -= 1
                return (503, ["message": "HushOS is temporarily unavailable."])
            }
        case ("PUT", let p) where p.count == 3 && p[0] == "areas" && p[2] == "previous-root":
            return lock.withLock {
                manage.previousRoots.append((sent["rotationId"] as? String) ?? "")
                if let answer = manage.previousRootAnswer { return answer }
                change(f.rootId) { $0["prevKeyEnvelope"] = sent["previousRootKeyEnvelope"] }
                return (200, ["changeSeq": areaChangeSeq])
            }
        case ("GET", ["shares"]):
            return lock.withLock { manage.familyListing ?? (200, ["shares": [Any](), "links": [Any]()]) }
        case ("GET", ["key-seal"]):
            return lock.withLock { manage.keySeal.map { (200, $0 as Any) } ?? (409, ["code": "no-seal", "message": "No seal."] as Any) }
        case ("GET", ["pending"]):
            return lock.withLock { manage.pendingAnswer ?? (200, ["pending": manage.pendingRows]) }
        case ("GET", ["invitations"]):
            return lock.withLock { manage.invitationsAnswer ?? (200, ["invitations": manage.invitationRows]) }
        case ("POST", ["invitations"]):
            return lock.withLock {
                manage.invites.append(sent)
                // The server keeps the id the inviter's statement was signed for.
                return manage.manageAnswer ?? (201, ["id": (sent["id"] as? String) ?? UUID().uuidString.lowercased(), "expiresAt": "2026-11-09T10:00:00.000Z"])
            }
        case ("DELETE", let p) where p.count == 2 && p[0] == "invitations":
            return lock.withLock {
                manage.cancelled.append(p[1])
                if let answer = manage.manageAnswer { return answer }
                manage.invitationRows.removeAll { $0["id"] as? String == p[1] }
                return (200, ["revoked": true])
            }
        case ("POST", let p) where p.count == 3 && p[0] == "members" && p[2] == "decline":
            return lock.withLock {
                manage.declined.append(p[1])
                if let answer = manage.manageAnswer { return answer }
                manage.pendingRows.removeAll { $0["userId"] as? String == p[1] }
                return (200, ["declined": true])
            }
        case ("POST", let p) where p.count == 3 && p[0] == "areas" && p[2] == "delete":
            return lock.withLock {
                manage.deletions.append((p[1], body ?? Data()))
                if !manage.deletionAnswers.isEmpty, let scripted = manage.deletionAnswers.removeFirst()(sent) { return scripted }
                let answer = apply(sent, userId: "")
                // Landed: the server stops serving the folder to everyone (route 25 no longer lists it).
                if answer.0 == 200, p[1] == f.workspaceId.lowercased() { areaListed = false }
                return answer
            }
        case ("POST", let p) where p.count == 3 && p[0] == "areas" && p[2] == "grants":
            return lock.withLock {
                manage.grantPosts.append((p[1], body ?? Data()))
                return manage.grantsAnswer ?? (200, ["ok": true])
            }
        case ("POST", let p) where p.count == 3 && p[0] == "members" && p[2] == "admit":
            let write = request.value(forHTTPHeaderField: "HushOS-Group-Write") ?? ""
            let scripted = lock.withLock { () -> (@Sendable ([String: Any]) -> (Int, Any)?)? in
                manage.callBodies.append(body ?? Data())
                manage.callClients.append(request.value(forHTTPHeaderField: "HushOS-Client") ?? "")
                manage.admitGroupWrites.append(write)
                return manage.admitAnswers.isEmpty ? nil : manage.admitAnswers.removeFirst()
            }
            if let scripted, let answer = scripted(sent) { return answer }
            // The server refuses an admission from a client below family-write 3 (it may give an invitation's roles).
            if (Int(write) ?? 0) < 3 { return (426, ["code": "unsupported", "message": "Update HushOS to do this."]) }
            return lock.withLock { apply(sent, userId: p[1]) }
        case ("POST", let p) where p.count == 3 && p[0] == "members" && p[2] == "remove":
            let scripted = lock.withLock { () -> (@Sendable ([String: Any]) -> (Int, Any)?)? in
                manage.removeCalls.append(body ?? Data())
                return manage.removeAnswers.isEmpty ? nil : manage.removeAnswers.removeFirst()
            }
            if let scripted, let answer = scripted(sent) { return answer }
            return lock.withLock { apply(sent, userId: "") }
        case ("POST", let p) where p.count == 3 && p[0] == "members" && p[2] == "hold":
            return lock.withLock {
                manage.paused.append(p[1])
                return manage.pauseAnswer ?? (200, ["heldUntil": "2026-12-22T10:15:00.000Z"])
            }
        case ("POST", let p) where p.count == 3 && p[0] == "members" && p[2] == "remove-preview":
            return lock.withLock { manage.previewAnswer ?? (200, ["plans": [Any]()]) }
        case ("PATCH", let p) where p.count == 2 && p[0] == "members":
            let scripted = lock.withLock { () -> (@Sendable ([String: Any]) -> (Int, Any)?)? in
                manage.callBodies.append(body ?? Data())
                manage.callClients.append(request.value(forHTTPHeaderField: "HushOS-Client") ?? "")
                manage.memberCalls.append(p[1])
                return manage.memberAnswers.isEmpty ? nil : manage.memberAnswers.removeFirst()
            }
            if let scripted, let answer = scripted(sent) { return answer }
            return lock.withLock { apply(sent, userId: p[1]) }
        default:
            return nil
        }
    }

    /* The routes sharing from a family folder uses: links, ending one, key changes of an item. Documents: FamilyServer.documentRoute. */
    func sharingRoute(method: String, path: String, sent: [String: Any]) -> (Int, Any)? {
        let parts = path.split(separator: "/").map(String.init)
        // /api/drive/nodes/:id/versions/:versionId/shares and /links: made as the plain routes make them, only while that is
        // the file's current version and no other is left.
        if method == "POST", parts.count == 7, parts[0] == "api", parts[2] == "nodes", parts[4] == "versions", ["shares", "links"].contains(parts[6]) {
            lock.withLock { manage.beforeVersionGrant }?()
            let refusal = lock.withLock { () -> (Int, Any)? in
                if let refusal = manage.versionGrantRefusal { return refusal }
                guard tree[parts[3]]?.currentVersion?.id == parts[5], earlier[parts[3]]?.isEmpty ?? true else {
                    return (409, ["code": "stale", "message": "This file changed since you last saw it.", "data": ["versionMoved": true]])
                }
                manage.versionGrants.append("\(parts[3])/\(parts[5])/\(parts[6])")
                return nil
            }
            return refusal ?? sharingRoute(method: method, path: "/api/drive/nodes/\(parts[3])/\(parts[6])", sent: sent)
        }
        // A share or a link names the item's change number as its maker saw it, and moves it (packages/db createShare, createLink).
        if method == "POST", parts.count == 5, parts[0] == "api", parts[2] == "nodes", ["shares", "links"].contains(parts[4]) {
            let stale = lock.withLock { () -> Bool in
                let named = (sent["changeSeq"] as? NSNumber)?.intValue
                manage.grantsNamed.append(named)
                guard let node = tree[parts[3]], manage.shareAnswer == nil else { return false }
                if let named, named != node.changeSeq { return true }
                tree[parts[3]] = node.with()
                return false
            }
            if stale { return (409, ["code": "stale", "message": "This item changed since you last saw it."]) }
        }
        // /api/drive/nodes/:id/links
        if method == "GET", parts.count == 5, parts[0] == "api", parts[2] == "nodes", parts[4] == "links" {
            return lock.withLock { manage.linksAnswer ?? (200, ["links": manage.nodeLinks[parts[3]] ?? []]) }
        }
        if method == "POST", parts.count == 5, parts[0] == "api", parts[2] == "nodes", parts[4] == "links" {
            return lock.withLock {
                manage.linkPosts.append(sent)
                manage.linkedNodes.insert(parts[3])
                var link: [String: Any] = ["id": sent["linkId"] as? String ?? "", "keyEpoch": sent["keyEpoch"] ?? 1, "secretEnvelope": sent["secretEnvelope"] ?? NSNull(),
                                           "hasPassword": sent["hasPassword"] ?? false, "expiresAt": sent["expiresAt"] ?? NSNull(), "useCount": 0,
                                           "lastUsedAt": NSNull(), "createdAt": "2026-12-01T10:00:00.000Z", "kdfVersion": Int(linkKdfVersion())]
                let made = link
                link["record"] = sent["record"] ?? NSNull()
                manage.nodeLinks[parts[3], default: []].append(link)
                return (201, ["link": made, "changeSeq": tree[parts[3]]?.changeSeq ?? NSNull()] as [String: Any])
            }
        }
        // GET /api/drive/workspaces/:id/rekeys: what is due and has no finished key change.
        if method == "GET", parts.count == 5, parts[0] == "api", parts[2] == "workspaces", parts[4] == "rekeys" {
            return lock.withLock {
                if let answer = manage.rekeysAnswer { return answer }
                let left = manage.due.filter { rotations.runs[$0]?.finished != true || !(rotations.runs[$0]?.applied.contains($0) ?? false) }
                return (200, ["nodes": left.map { ["nodeId": $0] }])
            }
        }
        // POST /api/drive/nodes/:id/rotation: a key change of the item and what is under it, one above its key now.
        if method == "POST", parts.count == 5, parts[0] == "api", parts[2] == "nodes", parts[4] == "rotation" {
            return lock.withLock {
                let nodeId = parts[3]
                manage.rotationStarts.append(nodeId)
                if let answer = manage.startAnswers[nodeId] { return answer }
                guard let node = tree[nodeId] else { return (404, ["code": "not-found", "message": "This item no longer exists."]) }
                let target = node.keyEpoch + 1
                rotations.runs[nodeId] = RotationStub.Run(id: UUID().uuidString.lowercased(), workspaceId: node.workspaceId, target: target, applied: [])
                return (200, ["rotation": ["nodeId": nodeId, "targetEpoch": target]])
            }
        }
        if method == "POST", parts.count == 5, parts[0] == "api", parts[2] == "nodes", parts[4] == "shares", let answer = lock.withLock({ manage.shareAnswer }) {
            return answer
        }
        // POST and GET /api/drive/nodes/:id/shares: made (replacing the grantee's own), and listed with their records.
        if parts.count == 5, parts[0] == "api", parts[2] == "nodes", parts[4] == "shares" {
            let nodeId = parts[3]
            return lock.withLock {
                if method == "GET" { return (200, ["shares": manage.nodeShares[nodeId] ?? []]) }
                guard method == "POST", let grantee = sent["granteeUserId"] as? String else { return nil }
                let person = manage.people.first { $0.value.person.userId.lowercased() == grantee.lowercased() }
                let share: [String: Any] = [
                    "id": UUID().uuidString.lowercased(), "role": sent["role"] ?? "viewer", "keyEpoch": sent["keyEpoch"] ?? 1,
                    "createdAt": "2026-12-01T10:00:00.000Z", "suite": 4,
                    "grantee": ["id": grantee.lowercased(), "name": person?.value.name ?? "", "email": person?.key ?? ""],
                    "record": sent["record"] ?? NSNull(),
                ]
                manage.nodeShares[nodeId, default: []].removeAll { ($0["grantee"] as? [String: Any])?["id"] as? String == grantee.lowercased() }
                manage.nodeShares[nodeId, default: []].append(share)
                if let record = sent["record"] as? [String: Any] { manage.recordHistory["\(nodeId)/\(grantee.lowercased())", default: []].append(record) }
                return (201, ["share": share, "changeSeq": tree[nodeId]?.changeSeq ?? NSNull()] as [String: Any])
            }
        }
        // GET /api/groups/:id/areas/:ws/root (route 29) and POST .../rotations (route 24, Replace keys).
        if parts.count == 6, parts[0] == "api", parts[1] == "groups", parts[2] == family.groupId, parts[3] == "areas" {
            if method == "GET", parts[5] == "root" {
                return lock.withLock {
                    guard let root = tree[family.rootId] else { return (404, ["message": "No root."]) }
                    var json = node(json: root)
                    json["depth"] = 0
                    json["shares"] = [Any]()
                    json["links"] = manage.rootLinks
                    return (200, json)
                }
            }
            if method == "POST", parts[5] == "rotations" {
                let scripted = lock.withLock { () -> (@Sendable () -> (Int, Any)?)? in
                    manage.areaRotationCalls.append((try? JSONSerialization.data(withJSONObject: sent)) ?? Data())
                    return manage.areaRotationAnswers.isEmpty ? nil : manage.areaRotationAnswers.removeFirst()
                }
                if let answer = scripted?() { return answer }
                return lock.withLock { apply(sent, userId: "") }
            }
        }
        // DELETE /api/drive/shares/:id and /api/drive/links/:id
        if method == "DELETE", parts.count == 4, parts[0] == "api", parts[1] == "drive", ["shares", "links"].contains(parts[2]) {
            return lock.withLock {
                if let refusal = manage.endRefusal { return refusal }
                // Ended already: what the server tells someone who may end it.
                if manage.ended.contains(where: { $0.path == path }) { return (404, ["code": "ended", "message": "This was already stopped."]) }
                for node in manage.nodeShares.keys { manage.nodeShares[node]?.removeAll { $0["id"] as? String == parts[3] } }
                for node in manage.nodeLinks.keys { manage.nodeLinks[node]?.removeAll { $0["id"] as? String == parts[3] } }
                manage.ended.append((path, sent["workspaceId"] as? String))
                if manage.loseEndAnswers > 0 {
                    manage.loseEndAnswers -= 1
                    return (503, ["message": "HushOS is temporarily unavailable."])
                }
                return (200, ["revoked": true])
            }
        }
        return nil
    }

    /* The family's new key as sealed to the phone's account, a holder who stays: what route 8 serves from now on. Under the lock. */
    private func keepSeal(_ body: [String: Any]) {
        guard var seal = (body["seals"] as? [[String: Any]])?.first(where: { ($0["holderUserId"] as? String)?.lowercased() == family.member.userId.lowercased() }) else { return }
        seal["holderUserId"] = nil
        seal["sealerUserId"] = family.member.userId.lowercased()
        manage.keySeal = seal
    }

    /*
     * A roster call applied as the server applies it: `stale` unless built at the head's revision,
     * `invalid` unless its roster follows the chain, then appended and the person let in. Under the lock.
     */
    func apply(_ body: [String: Any], userId: String) -> (Int, Any) {
        guard (body["expectedRevision"] as? NSNumber)?.intValue == revision else {
            return (409, ["code": "stale", "message": "Another change to the family landed first."])
        }
        // A take-over's own statement travels where a succession does.
        let succession = ((body["succession"] ?? body["takeover"]) as? [String: Any]).flatMap(Self.signed)
        guard let wire = body["roster"] as? [String: Any], let next = Self.signed(wire), let accepted = try? creatorChain(chain + [next], succession: succession) else {
            return (400, ["code": "invalid", "message": "The change was refused.", "data": ["reason": "roster-chain"]])
        }
        // Departures come first: no other list lands before one that marks everyone who left.
        let marked = Set(accepted.roster().members.filter { $0.status == .left }.map { $0.userId.lowercased() })
        let pending = dueMarkLeft.filter { !marked.contains($0.lowercased()) }
        guard pending.isEmpty else {
            return (409, ["code": "left-due", "message": "Someone left the family and must be marked left first.", "data": ["userIds": pending]])
        }
        if manage.asksGrants {
            let given = Set((body["grants"] as? [[String: Any]] ?? []).compactMap { ($0["granteeUserId"] as? String)?.lowercased() })
            let owed = dueGrants.filter { !given.contains($0["userId"] ?? "") }
            guard owed.isEmpty else { return (409, ["code": "grants-due", "message": "Grants are due.", "data": ["missing": owed]]) }
            dueGrants = []
        }
        dueMarkLeft = []
        chain += [next]
        let served = Dictionary((manage.people.values.map(\.person) + [manage.renewed ?? family.member]).map { ($0.userId.lowercased(), $0.keys.keyVersion) }, uniquingKeysWith: { a, _ in a })
        dueFoldIn.removeAll { id in accepted.roster().members.contains { $0.userId.lowercased() == id && $0.keyVersion == served[id] } }
        if let succession { manage.successions.append(succession) }
        keepSeal(body)
        if manage.landsKeys {
            let rotations = (body["rotations"] as? [[String: Any]] ?? []) + [body["rotation"] as? [String: Any]].compactMap { $0 }
            for rotation in rotations { landKeys(rotation, grants: body["grants"] as? [[String: Any]] ?? []) }
        }
        manage.pendingRows.removeAll { ($0["userId"] as? String)?.lowercased() == userId.lowercased() }
        return (200, ["version": chain.count, "digest": rosterDigest(statement: next.statement), "revision": chain.count, "groupKeyVersion": 1, "replayed": false])
    }

    /*
     * The folder's new key in force, as the server stores it with the list: the top folder re-keyed under it with its key
     * before beside it, the phone's own grant and the one its call made for its account, and the walk begun. Under the lock.
     */
    private func landKeys(_ rotation: [String: Any], grants: [[String: Any]]) {
        let f = family
        guard let version = (rotation["toVersion"] as? NSNumber)?.uint64Value, let target = (rotation["targetEpoch"] as? NSNumber)?.uint64Value,
              let root = rotation["root"] as? [String: Any], let rotated = root["rotated"] as? [String: Any], let before = tree[f.rootId] else { return }
        change(f.rootId) { json in
            json["prevKeyEnvelope"] = rotation["previousRootKeyEnvelope"]
            json["prevKeyEpoch"] = before.keyEpoch
            json["prevParentKeyEpoch"] = version
            json["keyEnvelope"] = root["keyEnvelope"]
            json["keyEpoch"] = target
            json["parentKeyEpoch"] = version
            json["metadataEnvelope"] = rotated["metadataEnvelope"]
            json["metadataSignature"] = rotated["metadataSignature"]
            json["metadataSigner"] = ["id": f.member.userId]
            if let rekey = rotated["metadataRekey"] as? [String: Any] {
                json["metadataRekey"] = ["origin": ["envelope": before.metadataEnvelope, "signer": before.metadataSigner.map { ["id": $0.id] } ?? NSNull(),
                                                    "signature": before.metadataSignature ?? "", "keyEnvelope": rekey["originKeyEnvelope"] ?? ""] as [String: Any],
                                         "signature": rekey["signature"] ?? ""]
            }
        }
        rotations.runs[f.rootId] = RotationStub.Run(id: UUID().uuidString.lowercased(), workspaceId: f.workspaceId, target: target, applied: [f.rootId])
        areaVersion = version
        dueRotations = []
        selfGrant = rotation["selfGrant"] as? [String: Any]
        if let mine = grants.first(where: { ($0["granteeUserId"] as? String)?.lowercased() == f.member.userId.lowercased() }),
           let at = (mine["rosterVersion"] as? NSNumber)?.uint64Value, let digest = mine["rosterDigest"] as? String,
           let envelope = (mine["envelope"] as? String).flatMap({ try? base64urlDecode(value: $0) }) {
            areaGrant = (at, digest, envelope)
            manage.granter = f.member.userId
        }
    }

    static func signed(_ wire: [String: Any]) -> SignedGroupStatement? {
        guard let statement = (wire["statement"] as? String).flatMap({ try? base64urlDecode(value: $0) }),
              let signature = wire["signature"] as? [String: Any],
              let ed = (signature["ed25519"] as? String).flatMap({ try? base64urlDecode(value: $0) }),
              let mlDsa = (signature["mlDsa"] as? String).flatMap({ try? base64urlDecode(value: $0) }),
              let signer = (wire["signerSignature"] as? String).flatMap({ try? base64urlDecode(value: $0) }) else { return nil }
        return SignedGroupStatement(statement: statement, signature: GroupSignature(ed25519: ed, mlDsa: mlDsa), signerSignature: signer)
    }
}

extension FamilyPerson {
    /* The same account under new keys (they reset their account, or changed it on another device). */
    init(userId: String, keyVersion: UInt64) throws {
        self.userId = userId
        root = try randomBytes(length: 32)
        envelope = try identityCreate(userId: userId, accountKey: root, keyVersion: keyVersion)
        keys = try identityOpen(userId: userId, accountKey: root, envelope: envelope)
    }
}

/* A scripted route 17 answer: always `status` with `body`. */
func answering(_ status: Int, _ body: [String: Any]) -> @Sendable ([String: Any]) -> (Int, Any)? {
    nonisolated(unsafe) let body = body
    return { _ in (status, body) }
}

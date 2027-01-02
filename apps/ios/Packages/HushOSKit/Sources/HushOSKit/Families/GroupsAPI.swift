import Foundation
import HushOSCore

/*
 * The group routes a member reads (docs/groups-server.md 4): the account's families (2), one
 * family with its members (3), the member list a page at a time (5), every member's identity
 * and succession links (6), and every space the account can open (25). The same paths and
 * shapes as the web's `apps/web/src/lib/groups/api.ts`; nothing here is trusted until the core
 * has accepted it (FamilySync).
 */

/*
 * A refusal with what decides it: the status, the server's code and its words. Status 0 is no
 * answer at all (an unknown outcome, never a refusal). Only 404 `not-member` lets a client wipe
 * a family (groups-server 0.9).
 */
public struct GroupsAPIError: Error, LocalizedError, Equatable, Sendable {
    public let status: Int
    public let code: String?
    public let message: String
    /* The caller's own family an `in-family` refusal names (`data.family`), when it names one. */
    public var family: Invitation.Family? = nil
    /* `data.reason` (an `in-family` about the newcomer, a `seats` refusal's why) and `data.invitee` (a `no-plan` for someone invited). */
    public var reason: String? = nil
    public var invitee = false
    /* Route 20's `ends-lapsed`: the plans this person pays for that leaving ends (`data.plans`), each with an id and a name. */
    public var plans: [FamilyLapsedPlan] = []
    /* More files wait in what a leave would end, sent through links, than was told. */
    public var waiting: FilesWaiting? = nil

    public var isNotMember: Bool { status == 404 && code == "not-member" }

    /* A refusal as the server words it: `{ message, code, data }`. */
    static func refusal(status: Int, body data: Data) -> GroupsAPIError {
        let body = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        let detail = body?["data"] as? [String: Any]
        let family = (detail?["family"] as? [String: Any]).flatMap { family -> Invitation.Family? in
            guard let groupId = family["groupId"] as? String, let name = family["name"] as? String else { return nil }
            return Invitation.Family(groupId: groupId, name: name)
        }
        return GroupsAPIError(status: status, code: DriveAPIError.ownCode(body), message: body?["message"] as? String ?? "Please try again.",
                              family: family, reason: detail?["reason"] as? String, invitee: detail?["invitee"] as? Bool == true,
                              plans: FamilyLapsedPlan.list(in: detail?["plans"]), waiting: FilesWaiting(status: status, body: body))
    }

    /* What the families screens say, as the web's errorCopy words it for a read. */
    public var errorDescription: String? {
        if status == 0 { return GroupsAPIError.noAnswer }
        // Before the code, which is the same as an app's that is too old.
        if status == 501 { return "Families aren’t available on this server." }
        switch code {
        case "not-member": return "You’re not in this family any more."
        case "rate-limited": return "Too many tries. Try again later."
        case "unsupported": return "Update HushOS to do this."
        default: break
        }
        return "Something went wrong. Try again in a moment."
    }

    public static let noAnswer = "Couldn’t reach HushOS. Check your connection and try again."
}

/* Route 14's answer: an invitation as the server describes it to the signed-in invitee. */
public struct Invitation: Codable, Sendable, Equatable {
    public struct Family: Codable, Sendable, Equatable {
        public let groupId: String
        public let name: String
    }
    public struct Inviter: Codable, Sendable, Equatable {
        public let id: String
        public let name: String
        public let email: String?
    }
    /* The invitee's own family (one per account): they leave it before they can accept. Never this one. */
    public let inFamily: Family?
    public let invitationId: String
    public let groupId: String
    public let kind: String
    public let name: String
    public let inviter: Inviter?
    public let expiresAt: String
}

/* The family's stand-in taking it over (docs/groups-design.md 3.7): who, and from when they can, as the server has it now. */
public struct FamilyTakeover: Codable, Sendable, Equatable, Hashable {
    public let userId: String
    public let readyAt: String
    public var ready: Date? { parseDate(readyAt) }
}

/* Route 2's row: one family this account accepted an invitation to or is in. */
public struct GroupSummary: Codable, Sendable, Equatable, Identifiable, Hashable {
    public let id: String
    public let kind: String
    public let name: String
    public let roles: [String]
    /* `accepted` (waiting to be let in) or `active`. */
    public let state: String
    public let rosterVersion: Int
    public let groupKeyVersion: Int
    /* While one runs; a server from before sends none. */
    public var takeover: FamilyTakeover? = nil
}

/* Route 3: the family's members as the server names them (rosters carry no names), with seats. */
public struct GroupDetail: Codable, Sendable, Equatable {
    public struct Member: Codable, Sendable, Equatable, Identifiable, Hashable {
        public let userId: String
        public let name: String
        public let email: String?
        public let state: String
        public let roles: [String]
        public var id: String { userId }
    }
    public struct Seats: Codable, Sendable, Equatable {
        public let used: Int
        public let limit: Int
    }
    /*
     * Route 3's due work: the grants owed (any member holding a folder's key fills them) and, told to managers only, who
     * has left without the member list saying so yet and the folders owed new keys (FamilyDue.swift).
     */
    public struct Due: Codable, Sendable, Equatable {
        public struct Owed: Codable, Sendable, Equatable {
            public let workspaceId: String
            public let userId: String
        }
        public let grants: [Owed]?
        public let markLeft: [String]?
        public var rotations: [String]? = nil
        /* Whose changes are paused while they are removed, and by whom: told to managers. */
        public struct Hold: Codable, Sendable, Equatable {
            public let userId: String
            public let heldBy: String?
        }
        public var holds: [Hold]? = nil
        /* The members whose keys aren't the ones the member list names: told to managers. */
        public var foldIn: [String]? = nil

        /* Whether it names who left, whose keys are other ones and who is owed a folder's key, as every manager is told: without all three it says nothing about any. */
        var whole: Bool {
            guard let markLeft, let foldIn, let grants else { return false }
            return (markLeft + foldIn + grants.map(\.userId)).allSatisfy { FamilyRecords.valid($0.lowercased()) }
        }

        /* The folders to give new keys now: none until members' own new keys are on the member list, whose keys they go to. */
        public var keyChanges: [String] { (foldIn ?? []).isEmpty ? rotations ?? [] : [] }
    }
    /* The member list's version as the server has it now. */
    public struct Head: Codable, Sendable, Equatable {
        public let version: Int
    }
    public let members: [Member]
    public let seats: Seats?
    public let due: Due?
    public let head: Head?
    public var takeover: FamilyTakeover? = nil

    /* What is due, as a manager is told it; anything less is no answer. */
    func managersDue() throws -> Due { try Self.managersDue(due) }

    static func managersDue(_ due: Due?) throws -> Due {
        guard let due, due.whole else { throw GroupsAPIError(status: 0, code: nil, message: GroupsAPIError.noAnswer) }
        return due
    }
}

/* A signed roster or succession as route 5 serves it, base64url throughout. */
public struct SignedStatementWire: Codable, Sendable, Equatable {
    public struct Signature: Codable, Sendable, Equatable {
        public let ed25519: String
        public let mlDsa: String
    }
    public let statement: String
    public let signature: Signature
    public let signerSignature: String

    func signed() throws -> SignedGroupStatement {
        SignedGroupStatement(
            statement: try base64urlDecode(value: statement),
            signature: GroupSignature(ed25519: try base64urlDecode(value: signature.ed25519), mlDsa: try base64urlDecode(value: signature.mlDsa)),
            signerSignature: try base64urlDecode(value: signerSignature)
        )
    }
}

/* Route 5's page. */
public struct RosterPage: Codable, Sendable {
    public struct FirstKeys: Codable, Sendable, Equatable {
        public let ed25519PublicKey: String
        public let mlDsaPublicKey: String
    }
    public struct Head: Codable, Sendable, Equatable {
        public let version: Int
        public let digest: String
    }
    public let rosters: [SignedStatementWire]
    public let successions: [SignedStatementWire]
    public let firstKeys: FirstKeys
    public let signerKeys: [String: String]
    public let head: Head?
    public let next: Int?
}

/* Route 6's row: a member's current identity (none for an account that is gone) and the links from their earlier ones. */
public struct MemberIdentity: Decodable, Sendable {
    public struct Identity: Codable, Sendable, Equatable {
        public let keyVersion: UInt64
        public let encryptionPublicKey: String
        public let signingPublicKey: String
        public let mlDsaPublicKey: String
        public let kemPublicKey: String
        /* Their own signature over those keys, which the member list takes new ones by. */
        public var keysSignature: String? = nil

        var served: ServedKeys {
            ServedKeys(keyVersion: keyVersion, encryptionPublicKey: encryptionPublicKey, signingPublicKey: signingPublicKey,
                       mlDsaPublicKey: mlDsaPublicKey, kemPublicKey: kemPublicKey)
        }
    }
    public let userId: String
    /* Nil once their account is gone, which only an explicit null says. */
    public let identity: Identity?
    /*
     * The ML-KEM key the member list still names, where it isn't `identity`'s: an earlier identity's. A take-over seals the
     * family's new key to it; everything else goes on using `identity`'s.
     */
    let listedKemPublicKey: String?
    /* The links from their earlier ones, as the core reads them. */
    let links: [IdentityLink]
    /* What their own upgrade replaced and its link doesn't name. */
    let upgradedFrom: UpgradedFrom?
    /* Whether the server answered for them: their identity and its links, or that null. Anything else is no answer (`fetchIdentities`). */
    let answered: Bool

    private enum CodingKeys: String, CodingKey { case userId, identity, listedKemPublicKey, links }

    /* One field of a link: which there are is the core's to say. */
    private enum Field: Codable {
        case text(String), number(UInt64), fields([String: String]), other

        init(from decoder: any Decoder) throws {
            let value = try decoder.singleValueContainer()
            self = if let text = try? value.decode(String.self) { .text(text) } else if let number = try? value.decode(UInt64.self) { .number(number) } else if let fields = try? value.decode([String: String].self) {
                .fields(fields)
            } else { .other }
        }

        func encode(to encoder: any Encoder) throws {
            var value = encoder.singleValueContainer()
            switch self {
            case .text(let text): try value.encode(text)
            case .number(let number): try value.encode(number)
            case .fields(let fields): try value.encode(fields)
            case .other: try value.encodeNil()
            }
        }
    }

    public init(from decoder: Decoder) throws {
        let row = try decoder.container(keyedBy: CodingKeys.self)
        userId = try row.decode(String.self, forKey: .userId)
        listedKemPublicKey = try row.decodeIfPresent(String.self, forKey: .listedKemPublicKey)
        if row.contains(.identity), try row.decodeNil(forKey: .identity) {
            (identity, links, upgradedFrom, answered) = (nil, [], nil, true)
        } else if let identity = try? row.decode(Identity.self, forKey: .identity), let served = try? row.decode([[String: Field]].self, forKey: .links),
                  // One this app can't read refuses them all: nothing is judged around it.
                  let json = try? String(decoding: JSONEncoder().encode(served), as: UTF8.self), let links = try? identityLinksRead(json: json) {
            (self.identity, self.links, upgradedFrom, answered) = (identity, links, upgradedFromRead(json: json), true)
        } else {
            (identity, links, upgradedFrom, answered) = (nil, [], nil, false)
        }
    }

    /* Their keys as a member list entry's `commitment` puts them; nil when they make none. */
    var commitment: String? {
        guard let identity, let keys = try? pinOfServed(served: identity.served, verified: false) else { return nil }
        return keyCommitment(pin: keys)
    }

    /* As the core takes them into the member list; nil for an account that is gone, or keys served without their signature. */
    var memberKeys: MemberKeys? {
        guard let identity, let signature = identity.keysSignature else { return nil }
        return MemberKeys(
            userId: userId.lowercased(),
            identity: PublicIdentity(keyVersion: identity.keyVersion, encryptionPublicKey: identity.encryptionPublicKey, signingPublicKey: identity.signingPublicKey,
                                     mlDsaPublicKey: identity.mlDsaPublicKey, kemPublicKey: identity.kemPublicKey, keysSignature: signature),
            links: links)
    }
}

struct IdentitiesPage: Decodable, Sendable {
    let identities: [MemberIdentity]
    let next: String?
}

/* Route 25: every space this account can open, its own first, then each family's areas. */
public struct SpaceList: Codable, Sendable {
    public struct Space: Codable, Sendable, Equatable {
        public let kind: String
        public let groupId: String?
        public let name: String?
    }
    public struct AreaGrant: Codable, Sendable, Equatable {
        public let workspaceKeyVersion: UInt64
        public let granteeKeyVersion: UInt64
        public let granterUserId: String
        public let rosterVersion: UInt64
        public let rosterDigest: String
        public let envelope: String
    }
    public struct Rotation: Codable, Sendable, Equatable {
        public let id: String?
        public let nodeId: String
        public let targetEpoch: UInt64
    }
    public struct Area: Codable, Sendable {
        public let workspaceId: String
        /* A family folder's: the seed its id is derived from under the family. The personal space has none. */
        public let idSeed: String?
        public let workspaceKeyVersion: UInt64
        public let changeSeq: Int?
        public let root: NodeView?
        public let rotation: Rotation?
        public let grant: AreaGrant?
        /*
         * This account's own wrap of the folder's key (route 23's), in the personal grant's shape.
         * One that doesn't decode is none: the ledger ignores a bad self-grant anyway, and a
         * malformed one must not keep the whole list from loading.
         */
        public let selfGrant: GrantView?

        private enum CodingKeys: String, CodingKey { case workspaceId, idSeed, workspaceKeyVersion, changeSeq, root, rotation, grant, selfGrant }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            workspaceId = try c.decode(String.self, forKey: .workspaceId)
            idSeed = try c.decodeIfPresent(String.self, forKey: .idSeed)
            workspaceKeyVersion = try c.decode(UInt64.self, forKey: .workspaceKeyVersion)
            changeSeq = try c.decodeIfPresent(Int.self, forKey: .changeSeq)
            root = try c.decodeIfPresent(NodeView.self, forKey: .root)
            // One that doesn't read is still a key change running here (the folder says so), never walked on its word, and never
            // a reason the whole list doesn't load.
            if try !c.contains(.rotation) || c.decodeNil(forKey: .rotation) {
                rotation = nil
            } else {
                rotation = (try? c.decode(Rotation.self, forKey: .rotation)).flatMap { $0.nodeId.isEmpty || $0.targetEpoch == 0 ? nil : $0 }
                    ?? Rotation(id: nil, nodeId: "", targetEpoch: 0)
            }
            grant = try c.decodeIfPresent(AreaGrant.self, forKey: .grant)
            selfGrant = (try? c.decodeIfPresent(GrantView.self, forKey: .selfGrant)) ?? nil
        }
    }
    public struct Entry: Codable, Sendable {
        public let space: Space
        public let areas: [Area]
    }
    public let spaces: [Entry]
}

public final class GroupsAPI: Sendable {
    let drive: DriveAPI

    public init(drive: DriveAPI) { self.drive = drive }

    /* A family id goes into a path only as a lowercase UUID. */
    private func id(_ groupId: String) throws -> String {
        guard FamilyRecords.valid(groupId) else { throw GroupsAPIError(status: 400, code: "invalid", message: "Please try again.") }
        return groupId
    }

    private func get<T: Decodable>(_ path: String, query: [URLQueryItem] = [], as type: T.Type) async throws -> T {
        let (request, asked) = (try drive.apiRequest(path, query: query), drive.standing.now)
        let status: Int
        let data: Data
        do {
            (status, data) = try await drive.send(request)
        } catch DriveAPIError.transport {
            throw GroupsAPIError(status: 0, code: nil, message: GroupsAPIError.noAnswer)
        }
        if status == 401 { throw DriveAPIError.notAuthenticated(session: drive.session.tag) }
        // A read is refused so only below the server's minimum for the app; a write's own 426 names what that write needs.
        // Without the server's code it is a proxy's, and said as one that didn't answer.
        if status == 426, GroupsAPIError.refusal(status: status, body: data).code != nil {
            await drive.heardTooOld(data)
            throw DriveAPIError.server(426, AppUpdate.words)
        }
        guard (200 ..< 300).contains(status) else { throw GroupsAPIError.refusal(status: status, body: data) }
        do {
            let answer = try JSONDecoder().decode(type, from: data)
            drive.standing.good(request, asked: asked)
            return answer
        } catch is DecodingError where (try? JSONSerialization.jsonObject(with: data)) == nil {
            // Every route answers with JSON. A page in its place (a Wi-Fi sign-in), or nothing, is no answer.
            throw GroupsAPIError(status: 0, code: nil, message: GroupsAPIError.noAnswer)
        }
    }

    private func post<T: Decodable>(_ path: String, body: [String: Any], as type: T.Type) async throws -> T {
        let status: Int
        let data: Data
        do {
            var request = try drive.apiRequest(path)
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONSerialization.data(withJSONObject: body)
            (status, data) = try await drive.send(request)
        } catch DriveAPIError.transport {
            throw GroupsAPIError(status: 0, code: nil, message: GroupsAPIError.noAnswer)
        }
        if status == 401 { throw DriveAPIError.notAuthenticated(session: drive.session.tag) }
        guard (200 ..< 300).contains(status) else { throw GroupsAPIError.refusal(status: status, body: data) }
        return try JSONDecoder().decode(type, from: data)
    }

    /*
     * 14: what the mailed invitation is, for this account (no chain, no member list). The token
     * goes in the body, never a path or query, so it reaches no log; one that isn't a token is
     * refused here as the server would (410 `gone`).
     */
    public func openInvitation(_ token: String) async throws -> Invitation {
        guard AppLinks.isToken(token) else { throw GroupsAPIError(status: 410, code: "gone", message: "This invitation is no longer open.") }
        return try await post("/invitations/open", body: ["token": token], as: Invitation.self)
    }

    /* 15: the invitation bound to this account, which must hold the invited address. Lets nobody in: the words and the join code come next. */
    /*
     * 20: this account leaves the family. `endsLapsed`: the plans an `ends-lapsed` refusal named, confirmed
     * by id (always sent, possibly empty). `waiting`: what they were told waits in its folders, sent through links, where the
     * family ends with them; with more there the server refuses. `endLinks`: turn those links off first, so that nothing more
     * comes in; only once they were asked again. True when leaving ended the family (the last one in it).
     */
    func leave(_ groupId: String, endsLapsed: [String], waiting: [WaitingTold], endLinks: Bool) async throws -> Bool {
        struct Reply: Decodable {
            let state: String
            var dissolved: Bool? = nil
        }
        var body: [String: Any] = ["endsLapsed": endsLapsed, "waiting": waiting.wire]
        if endLinks { body["endLinks"] = true }
        return try await post("/groups/\(try id(groupId))/leave", body: body, as: Reply.self).dissolved == true
    }

    public func acceptInvitation(_ token: String) async throws -> String {
        guard AppLinks.isToken(token) else { throw GroupsAPIError(status: 410, code: "gone", message: "This invitation is no longer open.") }
        struct Reply: Decodable { let groupId: String }
        let groupId = try await post("/invitations/accept", body: ["token": token], as: Reply.self).groupId.lowercased()
        guard FamilyRecords.valid(groupId) else { throw GroupsAPIError(status: 400, code: "invalid", message: "Please try again.") }
        return groupId
    }

    /* 2 */
    public func listGroups() async throws -> [GroupSummary] {
        struct Reply: Decodable { let groups: [GroupSummary] }
        return try await get("/groups", as: Reply.self).groups
    }

    /* 3. No check goes by it: whatever doesn't read as one is no answer, asked for again. */
    public func group(_ groupId: String) async throws -> GroupDetail {
        do {
            return try await get("/groups/\(try id(groupId))", as: GroupDetail.self)
        } catch is DecodingError {
            throw GroupsAPIError(status: 0, code: nil, message: GroupsAPIError.noAnswer)
        }
    }

    /*
     * The same as a manager acts on it: who left, and whose keys aren't the ones the member list names. The server tells every
     * manager both, so an answer without them is none, never "nobody".
     */
    func managersDue(_ groupId: String) async throws -> GroupDetail.Due {
        try await group(groupId).managersDue()
    }

    /* GET /groups/:id/shares: every share and link made from the family's folders (docs/family-sharing-design.md 5, managers only). */
    public func familyShares(_ groupId: String) async throws -> FamilySharesListing {
        try await get("/groups/\(try id(groupId))/shares", as: FamilySharesListing.self)
    }

    /* The same as a repair of a folder's list goes by it (`repairList`): what is live, and each one's record. */
    func familyLiveShares(_ groupId: String) async throws -> [FamilyLiveShare] {
        try await get("/groups/\(try id(groupId))/shares", as: FamilyLiveShares.self).rows
    }

    /* 29: a family folder's top folder as a holder's roster rotation re-keys it (as Drive's rotation work serves a node). */
    func areaRoot(_ groupId: String, workspaceId: String) async throws -> RotationWorkNode {
        guard FamilyRecords.valid(workspaceId.lowercased()) else { throw GroupsAPIError(status: 400, code: "invalid", message: "Invalid folder.") }
        return try await get("/groups/\(try id(groupId))/areas/\(workspaceId.lowercased())/root", as: RotationWorkNode.self)
    }

    /* 5: the rosters after `after` (none: from version 1). */
    public func rosters(_ groupId: String, after: Int) async throws -> RosterPage {
        try await get("/groups/\(try id(groupId))/rosters", query: after > 0 ? [URLQueryItem(name: "after", value: String(after))] : [], as: RosterPage.self)
    }

    /* 6 */
    func identities(_ groupId: String, after: String?) async throws -> IdentitiesPage {
        try await get("/groups/\(try id(groupId))/identities", query: after.map { [URLQueryItem(name: "after", value: $0)] } ?? [], as: IdentitiesPage.self)
    }

    /* 25 */
    public func spaces() async throws -> [SpaceList.Entry] {
        try await get("/drive/spaces", as: SpaceList.self).spaces
    }

    /*
     * 23: this account's self-grant of a family folder's current key, as the ledger wrapped it
     * (`FamilyAreaOpened.selfGrantToStore`). 409 `area-moved` means the folder's key changed
     * meanwhile: the next sync wraps the new one.
     */
    func putSelfGrant(_ groupId: String, workspaceId: String, grant: WorkspaceGrant) async throws {
        guard FamilyRecords.valid(workspaceId) else { throw GroupsAPIError(status: 400, code: "invalid", message: "Please try again.") }
        let status: Int
        let data: Data
        do {
            var request = try drive.apiRequest("/groups/\(try id(groupId))/areas/\(workspaceId)/self-grant")
            request.httpMethod = "PUT"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONSerialization.data(withJSONObject: ["grant": Auth.json(grant)])
            (status, data) = try await drive.send(request)
        } catch DriveAPIError.transport {
            throw GroupsAPIError(status: 0, code: nil, message: GroupsAPIError.noAnswer)
        }
        if status == 401 { throw DriveAPIError.notAuthenticated(session: drive.session.tag) }
        guard (200 ..< 300).contains(status) else { throw GroupsAPIError.refusal(status: status, body: data) }
    }
}

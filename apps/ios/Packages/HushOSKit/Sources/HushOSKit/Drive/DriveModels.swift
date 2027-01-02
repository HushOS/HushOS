import Foundation
import HushOSCore

/* The Drive API's views, as the server returns them (packages/drive/src/api.ts). */

/*
 * The account the server says wrote a record, by id alone (round 3: no name or email, so a
 * signer is never named from what the server claims). The signature is what a reader checks;
 * a name comes only from this person's own pins (see `Writer`).
 */
public struct Signer: Codable, Sendable, Equatable, Hashable, Identifiable {
    public let id: String

    public init(id: String) { self.id = id }
}

/*
 * An id of a row the server sent. The app names folders on disk by these (kept files, opened
 * copies), the version's before its envelope was opened: one that could be a path is refused
 * as the row is decoded, where every row comes in.
 */
@propertyWrapper
public struct RowId: Codable, Sendable, Equatable, Hashable {
    public let wrappedValue: String

    public init(wrappedValue: String) { self.wrappedValue = wrappedValue }

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        let id = try container.decode(String.self)
        guard (1 ... 64).contains(id.utf8.count), id.utf8.allSatisfy({ (48 ... 57).contains($0) || (65 ... 90).contains($0) || (97 ... 122).contains($0) || $0 == 45 || $0 == 95 }) else {
            throw DecodingError.dataCorruptedError(in: container, debugDescription: "Not an id.")
        }
        wrappedValue = id
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(wrappedValue)
    }
}

public struct VersionView: Codable, Sendable, Equatable, Hashable {
    @RowId public var id: String
    public let objectId: String
    public let contentKeyEnvelope: String
    public let status: String
    public let contentSuite: UInt32
    public let chunkCount: Int
    public let contentNonce: String
    public let plaintextSize: String?
    public let ciphertextSize: String?
    public let readyAt: String?
    /* When it was sent: the day a photo that tells none of its own stands at (`Vault.photoRow`). Absent from an older server. */
    public var createdAt: String? = nil
    /* The account that sealed the content-key envelope and its signature (base64url); null before signatures, absent on link routes. */
    public var signer: Signer? = nil
    public var signature: String? = nil
    /* What a rotation kept of the version's writer (a family folder's walk); null when none did. */
    public var rekey: RekeyView? = nil
    /* Whether the store holds the version's bytes: `missing` when the server found them gone. */
    public var objectStatus: String? = nil
    /* A key change took its envelope along as it was, since nothing opened it (absent otherwise). */
    public var unopened: Bool? = nil
    /* What it holds came through a link that lets people add files, and is still that (absent otherwise). */
    public var byLink: Bool? = nil
}

/*
 * A re-keyed record (docs/integrity-design.md, "Re-keyed records"): the envelope its writer
 * signed (its origin), who the server says that writer is and their signature, the key that
 * opens the origin wrapped under the node key, and the re-keyer's signature over the binding.
 */
public struct RekeyView: Codable, Sendable, Equatable, Hashable {
    public struct Origin: Codable, Sendable, Equatable, Hashable {
        public let envelope: String
        public let signer: Signer?
        public let signature: String
        public let keyEnvelope: String
    }
    public let origin: Origin
    public let signature: String
}

public struct NodeView: Codable, Sendable, Equatable, Hashable {
    @RowId public var id: String
    @RowId public var workspaceId: String
    /* Null on the root; for key wrapping the root's parent is the workspace id. */
    public let parentId: String?
    public let kind: String
    public let keyEpoch: UInt64
    public let parentKeyEpoch: UInt64
    public let keyEnvelope: String
    public let metadataVersion: UInt64
    public let metadataEnvelope: String
    public private(set) var currentVersion: VersionView?
    public let trashedAt: String?
    public let changeSeq: Int?
    public let createdAt: String?
    public let updatedAt: String?
    /* How the row's envelopes are sealed; absent (from an older server) means 1. */
    public var envelopeSuite: Int? = nil
    /* The account that wrote the metadata envelope and its signature; null before signatures, absent on link routes. */
    public var metadataSigner: Signer? = nil
    public var metadataSignature: String? = nil
    /* What a rotation kept of the metadata's writer, as on versions. */
    public var metadataRekey: RekeyView? = nil
    /* The key envelope before a running rotation reached the node, which a family folder's ledger keeps. */
    public var prevKeyEnvelope: String? = nil
    public var prevKeyEpoch: UInt64? = nil
    public var prevParentKeyEpoch: UInt64? = nil
    /* A key change took the name along as it was, since nothing opened it; and one went by the item, since nothing opened its key
       (docs/drive-design.md, "Items that don't open in a key change"). Absent otherwise. */
    public var metadataUnopened: Bool? = nil
    public var frozen: Bool? = nil

    public var isFolder: Bool { kind == "folder" }

    /*
     * The answer to a change of a file's name or place, with the version the file had: the server leaves it out there. Taken
     * as it comes, the file has no contents until the feed is read, and a save after it would seem to start from nothing.
     */
    func keeping(_ version: VersionView?) -> NodeView {
        guard !isFolder, currentVersion == nil else { return self }
        var row = self
        row.currentVersion = version
        return row
    }
}

public struct GrantView: Codable, Sendable, Equatable {
    public let version: UInt32
    public let workspaceId: String
    public let keyVersion: UInt64
    public let workspaceKeyVersion: UInt64
    public let wrappingSalt: String
    public let wrappingNonce: String
    public let encryptedKey: String

    var grant: WorkspaceGrant {
        WorkspaceGrant(
            version: version, workspaceId: workspaceId, keyVersion: keyVersion,
            workspaceKeyVersion: workspaceKeyVersion, wrappingSalt: wrappingSalt,
            wrappingNonce: wrappingNonce, encryptedKey: encryptedKey
        )
    }
}

public struct WorkspaceView: Codable, Sendable, Equatable {
    public let workspaceId: String
    public let changeSeq: Int?
    public let grant: GrantView?
    public let root: NodeView?
}

public struct Listing: Codable, Sendable {
    public let folder: NodeView
    public let ancestors: [NodeView]
    public let children: [NodeView]
    public let nextCursor: String?
}

public struct TrashListing: Codable, Sendable {
    public struct Item: Codable, Sendable {
        public let node: NodeView
        public let ancestors: [NodeView]
        public let parentTrashed: Bool
        /* Whether this person may delete it for good, all in it included; nil from a server that lets every member. */
        public let mayDelete: Bool?
    }
    public let items: [Item]
    public let nextCursor: String?
}

public struct VersionURL: Decodable, Sendable {
    public let url: String
    public let urlExpiresAt: String?
    /* The file as it is now, which may have another version by then, or be somewhere else. A link's visitor is told less of it, and an older server nothing. */
    public let node: NodeView?
    /* Whether it says anything of the file: without a `node`, that couldn't be read. */
    let saysFile: Bool

    private enum CodingKeys: CodingKey { case url, urlExpiresAt, node }
    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        url = try c.decode(String.self, forKey: .url)
        urlExpiresAt = try c.decodeIfPresent(String.self, forKey: .urlExpiresAt)
        node = try? c.decode(NodeView.self, forKey: .node)
        saysFile = c.contains(.node)
    }
}

public struct EpochRange: Codable, Sendable {
    public let from: UInt64
    public let to: UInt64
}

public struct NodeResponse: Codable, Sendable { public let node: NodeView }
public struct FoldersResponse: Codable, Sendable { public let nodes: [NodeView] }

public struct PartUrl: Codable, Sendable {
    public let partNumber: Int
    public let length: Int
    public let url: String
}

public struct UploadView: Codable, Sendable {
    public let id: String
    public let nodeId: String
    public let versionId: String
    public let status: String
    public let chunkCount: Int
    /* When the server closes it if it hasn't landed. */
    public var expiresAt: String? = nil
}

public struct UploadBegun: Codable, Sendable {
    public let upload: UploadView
    public let parts: [PartUrl]
    public let urlExpiresAt: String
}

public struct PartUrls: Codable, Sendable {
    public let parts: [PartUrl]
    public let urlExpiresAt: String
    /* When the server closes the upload now: asking gives it more time (nil from a server that gives none). */
    public var uploadExpiresAt: String? = nil
}

public struct UploadCompleted: Codable, Sendable {
    public let status: String
    public let node: NodeView?
}

/* What aborting an upload answers: `{ aborted: true }`, the same whether or not it had already ended. */
public struct UploadAborted: Codable, Sendable {
    public let aborted: Bool
}

public struct NodeChange: Codable, Sendable {
    public let kind: String
    public let changeSeq: Int
    public let node: NodeView?
    public let nodeId: String?
    public let parentId: String?
}

public struct ChangeFeed: Codable, Sendable {
    public let changes: [NodeChange]
    public let resync: Bool
    public let nextCursor: Int
    public let hasMore: Bool
    /* Something a move or a rename replaced waits for this account's device (Vault+Kept); from a server that keeps it, to a drive's owner or a family's manager. */
    var kept: Bool? = nil
    /* Something a member's batch of a key change replaced waits to be compared (Vault+Replaced); to a family's manager alone. */
    var replaced: Bool? = nil
    var head: Int? = nil
}

public struct ThumbnailUrls: Codable, Sendable {
    public struct Entry: Codable, Sendable {
        public let versionId: String
        public let url: String
    }
    public let urls: [Entry]
}

/* Who ended the key an earlier version is under, and the keys they were trusted by then: it counts while they still are. `closer`: nil for one under the file's present key. */
public struct ConfirmedBy: Codable, Sendable, Hashable {
    let closer: String?
    let keys: [Data]
}

public struct VersionListView: Codable, Sendable, Identifiable, Hashable {
    @RowId public var id: String
    public let objectId: String
    public let contentKeyEnvelope: String
    public let status: String
    public let contentSuite: UInt32
    public let contentNonce: String
    public let plaintextSize: String?
    public let ciphertextSize: String?
    public let current: Bool
    public let supersededAt: String?
    public let createdAt: String
    public var signer: Signer? = nil
    public var signature: String? = nil
    /* What a family folder's walk kept of the version's writer; null when none did (judged by the family, FamilySync.verdicts(of:in:)). */
    public var rekey: RekeyView? = nil
    /* A key change went by it: nothing opened it then. */
    public var unopened: Bool? = nil
    /* Whether this person may delete it (the current one: once it is replaced); nil from a server that lets every member. */
    public var mayDelete: Bool? = nil
    /* Which of the file's keys its record is under, as the server has it, and that key where it is a past one (`FileVersions`). */
    public var keyId: String? = nil
    public var keyEpoch: UInt64? = nil
    public var pastKey: PastKeyView? = nil
    /* The current version of the list this row came in: what the person saw one made of it take the place of. */
    public var shownOver: String? = nil
    /* By whom what its signature says counts, as the versions list read it (`shownVersions`); nil where it doesn't. A family's says so with its verdict. */
    public var confirmed: ConfirmedBy? = nil
    /* The file's key as it is now wasn't known when this was read: what opened it says nothing, and it couldn't be checked. */
    public var unsure: Bool? = nil
    /* The epoch of the key its record is under, or of the present one its past key is under, whichever is later. */
    var seenEpoch: UInt64 { max(keyEpoch ?? 0, pastKey?.keyEpoch ?? 0) }

    public var deletable: Bool { mayDelete != false }
    /* The folder its readable copy is in: this record's own, so what is said of one is never shown over a copy made from another. */
    public var copyName: String { "\(id)-\(contentKeyEnvelope.suffix(22))" }
}

public struct VersionsResponse: Codable, Sendable { public let versions: [VersionListView] }

public struct StorageBreakdown: Decodable, Sendable {
    /* How far a deletion goes, as these figures count: the server's text, only ever sent back as it is. */
    public enum UpTo: Sendable, Equatable {
        /* A server from before it. */
        case unsaid
        /* There are none. */
        case nothing
        case said(String)
    }

    public let trashBytes: String
    public let trashItems: Int
    public let supersededBytes: String
    public let supersededVersions: Int
    /* Every version Remove deletes, those of files in the Trash too; nil from a server from before it (`removable`). */
    public let removableBytes: String?
    /* When the last of those was replaced. */
    public let removableUpTo: UpTo
    /* What these figures of the Trash were read at: nothing for an app to read, compare or show. */
    public let trashUpTo: UpTo

    enum CodingKeys: CodingKey { case trashBytes, trashItems, supersededBytes, supersededVersions, removableBytes, removableUpTo, trashUpTo }

    public init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        trashBytes = try values.decode(String.self, forKey: .trashBytes)
        trashItems = try values.decode(Int.self, forKey: .trashItems)
        supersededBytes = try values.decode(String.self, forKey: .supersededBytes)
        supersededVersions = try values.decode(Int.self, forKey: .supersededVersions)
        removableBytes = try values.decodeIfPresent(String.self, forKey: .removableBytes)
        func upTo(_ key: CodingKeys) throws -> UpTo { !values.contains(key) ? .unsaid : try values.decodeIfPresent(String.self, forKey: key).map(UpTo.said) ?? .nothing }
        removableUpTo = try upTo(.removableUpTo)
        trashUpTo = try upTo(.trashUpTo)
    }
}

public struct EmptyTrashResult: Codable, Sendable {
    public let purged: Int
    public let remaining: Int
    /* Earlier versions only: those of files in the Trash counted too; nil from a server that doesn't say. */
    public var removable: Int? = nil

    var left: Int { removable ?? remaining }
}

public struct SharedWithMeView: Codable, Sendable, Identifiable {
    public struct Granter: Codable, Sendable {
        public let id: String
        public let name: String
        public let email: String
        public let encryptionPublicKey: String
        /* The granter's current identity: the Ed25519 and ML-DSA keys a share is checked against, and its version for the succession chain. */
        public var signingPublicKey: String? = nil
        public var keyVersion: UInt64? = nil
        public var identityVersion: Int? = nil
        public var mlDsaPublicKey: String? = nil
        public var kemPublicKey: String? = nil
        public var keysSignature: String? = nil
        /* The link of their own upgrade: a share signed with the keys it replaced still opens. */
        public var upgrade: ServedUpgrade? = nil
    }
    public let id: String
    public let workspaceId: String
    public let role: String
    public let keyEpoch: Int
    public let shareEnvelope: String
    public let prevShareEnvelope: String?
    public let prevKeyEpoch: Int?
    public let createdAt: String
    public let granter: Granter
    public let node: NodeView
    /* A share from a family folder (docs/family-sharing-design.md 5): the family, who made it, and their record. */
    public var family: FromFamily? = nil

    public struct FromFamily: Codable, Sendable {
        public let name: String
        /* Who made it, with the identity the record is checked under; nil when their account is gone. */
        public let sharedBy: Granter?
        public let record: Record
    }

    public struct Record: Codable, Sendable, Hashable {
        public let statement: String
        public let signature: String
        public let granterMlDsaPublicKey: String
        var signed: SignedShareRecord { SignedShareRecord(statement: statement, signature: signature, granterMlDsaPublicKey: granterMlDsaPublicKey) }
    }
}

public struct SharesResponse: Codable, Sendable { public let shares: [SharedWithMeView] }

/* Everybody a list of shares names, once, with their keys and the link of their own upgrade; a row holds the id. */
struct SharePeople: Sendable {
    private let byId: [String: SharedWithMeView.Granter]

    init(_ people: [SharedWithMeView.Granter]) {
        byId = Dictionary(people.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    }

    /* A list that names somebody it doesn't have is no list: nobody's share is left out unsaid. */
    subscript(id: String) -> SharedWithMeView.Granter {
        get throws {
            guard let person = byId[id] else { throw ContactError.message("What’s shared couldn’t be read. Try again.") }
            return person
        }
    }
}

/* GET /shares/received: what `GET /shares` lists, with its people beside the rows. */
struct SharesReceived: Decodable, Sendable {
    struct Row: Decodable, Sendable {
        struct Family: Decodable, Sendable {
            let name: String
            let sharedById: String?
            let record: SharedWithMeView.Record
        }
        let id: String
        let workspaceId: String
        let role: String
        let keyEpoch: Int
        let shareEnvelope: String
        let prevShareEnvelope: String?
        let prevKeyEpoch: Int?
        let createdAt: String
        let granterId: String
        let node: NodeView
        let family: Family?
    }
    let shares: [Row]
    let people: [SharedWithMeView.Granter]

    func views() throws -> [SharedWithMeView] {
        let people = SharePeople(people)
        return try shares.map { row in
            SharedWithMeView(id: row.id, workspaceId: row.workspaceId, role: row.role, keyEpoch: row.keyEpoch, shareEnvelope: row.shareEnvelope,
                             prevShareEnvelope: row.prevShareEnvelope, prevKeyEpoch: row.prevKeyEpoch, createdAt: row.createdAt,
                             granter: try people[row.granterId], node: row.node,
                             family: try row.family.map { family in
                                 .init(name: family.name, sharedBy: try family.sharedById.map { try people[$0] }, record: family.record)
                             })
        }
    }
}

/* The server writes ISO 8601 with fractional seconds; metadata dates may omit them. */
public func parseDate(_ value: String?) -> Date? {
    guard let value else { return nil }
    return serverDate(value) ?? isoDates.date(value)
}

/*
 * The one form the server writes and the apps seal, "2026-12-24T09:41:07.123Z" or without the fraction, read by its digits:
 * a formatter takes 0.1 ms, which for Recent in a drive of 50,000 files kept the vault from everything else for seconds, at
 * every look. Nil for anything else, and for a day or an hour there isn't: what those are is the formatters' to say.
 */
private func serverDate(_ value: String) -> Date? {
    var value = value
    return value.withUTF8 { text in
        guard text.count == 20 || text.count == 24, text[text.count - 1] == UInt8(ascii: "Z") else { return nil }
        func number(_ at: Range<Int>) -> Int? {
            var read = 0
            for byte in text[at] {
                guard byte >= UInt8(ascii: "0"), byte <= UInt8(ascii: "9") else { return nil }
                read = read * 10 + Int(byte - UInt8(ascii: "0"))
            }
            return read
        }
        for (at, mark) in [(4, "-"), (7, "-"), (10, "T"), (13, ":"), (16, ":")] as [(Int, Unicode.Scalar)] where text[at] != UInt8(ascii: mark) { return nil }
        guard let year = number(0 ..< 4), let month = number(5 ..< 7), let day = number(8 ..< 10),
              let hour = number(11 ..< 13), let minute = number(14 ..< 16), let second = number(17 ..< 19),
              year >= 1600, (1 ... 12).contains(month), hour < 24, minute < 60, second < 60 else { return nil }
        let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0)
        let days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
        guard day >= 1, day <= days[month - 1] else { return nil }
        var thousandths = 0
        if text.count == 24 {
            guard text[19] == UInt8(ascii: "."), let read = number(20 ..< 23) else { return nil }
            thousandths = read
        }
        let before = year - 1
        let passed = before * 365 + before / 4 - before / 100 + before / 400 + days[..<(month - 1)].reduce(0, +) + day - 1
        // 719,162 days from the first of January of the year 1 to that of 1970.
        let seconds = (passed - 719_162) * 86_400 + hour * 3_600 + minute * 60 + second
        return Date(timeIntervalSince1970: Double(seconds) + Double(thousandths) / 1_000)
    }
}

/*
 * Two formatters, made once, for every other form. A new one for each date cost a phone minutes of a whole core when Recent
 * sorted a drive of 10,000 items, two dates for every comparison. One parse at a time, whatever the formatter's own rules for
 * threads.
 */
private final class ISODates: @unchecked Sendable {
    private let lock = NSLock()
    private let fractional: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()
    private let whole = ISO8601DateFormatter()

    func date(_ value: String) -> Date? {
        lock.withLock { fractional.date(from: value) ?? whole.date(from: value) }
    }
}
private let isoDates = ISODates()

extension NodeView {
    /*
     * Whether this is an older version of the same node than `held`: the server's change order
     * first, then key epoch, then metadata version. What keeps a family row (the vault's cache,
     * the verdicts) keeps the newer one when answers arrive out of order.
     */
    public func isOlder(than held: NodeView) -> Bool {
        if let a = changeSeq, let b = held.changeSeq, a != b { return a < b }
        if keyEpoch != held.keyEpoch { return keyEpoch < held.keyEpoch }
        return metadataVersion < held.metadataVersion
    }
}

/* A copy asked for one version of a file whose row now names another: nothing is written, the caller asks again. */
public struct VersionChanged: WordedError {
    public var errorDescription: String? { "It changed meanwhile. Try again." }
}

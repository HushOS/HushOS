import Foundation
import Testing
@testable import HushOSKit

/* What is said and reckoned of a file's earlier versions, held to e2e/fixtures/versions/cases.json, as the web and Android are. */
@Suite struct VersionCasesTests {
    static func cases(_ name: String) throws -> [[String: Any]] {
        let all = try JSONSerialization.jsonObject(with: Data(contentsOf: Checkout.file("e2e/fixtures/versions/cases.json")))
        return try #require((all as? [String: Any])?[name] as? [[String: Any]])
    }

    static func decoded<T: Decodable>(_ type: T.Type, _ sent: Any?, over base: [String: Any]) throws -> T {
        let object = base.merging(try #require(sent as? [String: Any])) { $1 }
        return try JSONDecoder().decode(type, from: JSONSerialization.data(withJSONObject: object))
    }

    /* Fails if something else is taken for the wait for room, or waited out for another time; or if somebody else's 503, with no code and words of HushOS's, is. */
    @Test func theWaitForRoomIsReadAsTheOthersReadIt() throws {
        let rows = try Self.cases("makingRoom")
        #expect(!rows.isEmpty)
        for row in rows {
            let status = try #require(row["status"] as? Int), data = try #require(row["data"])
            let waits = MakingRoom(status: status, body: ["code": "unavailable", "message": "HushOS is making room.", "data": data])
            #expect(waits.map { $0.wait * 1000 } == (row["waitsMs"] as? NSNumber)?.doubleValue, "\(row)")
            #expect(MakingRoom(status: status, body: ["data": data]) == nil)
        }
    }

    @Test func theStoragePageAddsUpAsTheOthersDo() throws {
        let rows = try Self.cases("storage")
        #expect(!rows.isEmpty)
        for row in rows {
            let name = try #require(row["name"] as? String)
            let account = try Self.decoded(StorageAllowance.self, row["account"], over: ["workspaceId": "w", "quotaBytes": "100000", "reservedBytes": "0", "availableBytes": "1"])
            let figures = try Self.decoded(StorageBreakdown.self, row["drive"], over: ["trashItems": 1, "supersededVersions": 1])
            func number(_ key: String) -> Int64? { (row[key] as? NSNumber)?.int64Value }
            #expect([account.used, account.own] == [number("used"), number("own")], "\(name)")
            let parts = figures.parts(of: account.own, makeRoom: account.versionsMakeRoom)
            #expect([parts.files, parts.versions, parts.trash] == [number("files"), number("versions"), number("trash")], "\(name)")
            #expect(figures.removable.any == row["any"] as? Bool, "\(name)")
            #expect((row["upTo"] as? String).map(StorageBreakdown.UpTo.said) == { if case .said = figures.removableUpTo { figures.removableUpTo } else { nil } }(), "\(name)")
            if let says = row["says"] as? String {
                let words = says.replacingOccurrences(of: "{size}", with: number("size").map(formatSpace) ?? "")
                #expect(figures.asked(shown: parts.versions)?.words == words, "\(name)")
            } else {
                #expect(figures.asked(shown: parts.versions) == nil, "\(name)")
            }
        }
    }
}

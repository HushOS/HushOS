import Foundation
import Testing
@testable import HushOSKit

extension OnFakeDrive {
    /* What counts as the server's answer. */
    @Suite struct DriveAnswersTests {
        /*
         * The three readers a family's check goes through, each row the status, the body and what the reply is to them: the group
         * routes', a family folder's listing and the sign-in's. Android's table (DriveAnswersTest.kt) has the same rows. The
         * sign-in's refusals have words and not always a code; and what it reads without the field asked for is never taken for
         * the account having none. Fails if a reply is an answer to one phone and none to the other, if something in front of the
         * server closes a family, or if HushOS's own refusal leaves one open.
         */
        @Test func whatIsAnAnswer() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            let rows = """
                200 page none none none
                200 nothing none none none
                200 list answer answer none
                200 other answer answer none
                403 coded answer answer answer
                403 unknown answer answer answer
                403 code none none none
                403 words none none answer
                403 list none none none
                403 page none none none
                404 coded answer answer answer
                404 code none none none
                404 words none none answer
                404 page none none none
                404 nothing none none none
                408 coded none none none
                426 coded answer answer answer
                426 words none none answer
                426 page none none none
                429 coded none none none
                501 coded answer answer answer
                501 page answer answer answer
                502 page none none none
                503 coded none none none
                """
            let codes = [403: "forbidden", 404: "not-found", 429: "rate-limited", 426: "unsupported", 501: "unsupported"]
            let readers: [(String, () async throws -> Void)] = [
                ("groups", { _ = try await phone.sync.list() }),
                ("listing", { _ = try await phone.vault.children(of: family.rootId) }),
                ("sign-in", { _ = try await Auth.identity() }),
            ]
            for row in rows.split(separator: "\n").map({ $0.split(separator: " ").map(String.init) }) {
                let status = try #require(Int(row[0]))
                let body: Any = switch row[1] {
                case "coded": ["code": codes[status] ?? "unavailable", "message": "Not now."]
                case "unknown": ["code": "not-today", "message": "Not now."]
                case "code": ["code": "blocked"]
                case "words": ["message": "Not now."]
                case "list": [Any]()
                case "other": ["else": 1]
                case "page": Data("<!doctype html><title>Sign in</title>".utf8)
                default: Data()
                }
                server.lock.withLock { server.groupsAnswer = (status, body) }
                server.keptRoute = { _, rest, _, _ in rest == ["identity"] || rest.last == "children" ? (status, body) : nil }
                for ((reader, read), said) in zip(readers, row.dropFirst(2)) {
                    do {
                        try await read()
                        Issue.record("\(row): \(reader) read it")
                    } catch {
                        #expect((FamilySync.transient(error) ? "none" : "answer") == said, "\(row): \(reader), \(error)")
                    }
                }
            }
            server.keptRoute = nil
        }
    }
}

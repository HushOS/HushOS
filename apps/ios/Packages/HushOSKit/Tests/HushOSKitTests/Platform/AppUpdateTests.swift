import Foundation
import Synchronization
import Testing
@testable import HushOSKit

/* What raises "Update HushOS" over the whole app, and what takes it back. */
@Suite struct AppUpdateTests {
    private static let refusal = (426, #"{"message":"Update HushOS to keep using it.","code":"unsupported"}"#)
    private static let served = (401, #"{"message":"Words a server may change any day.","code":"forbidden"}"#)

    private func origin() -> String { "http://\(UUID().uuidString.lowercased()).test" }
    private func api(_ origin: String) -> DriveAPI {
        DriveAPI(session: .init(origin: origin, token: "t", userId: "u"), configuration: AnswerProtocol.configuration)
    }
    private func ask(_ origin: String, _ answer: (Int, String)?) async {
        AnswerProtocol.answers.set(origin, answer)
        await AppUpdate.ask(origin, transport: AnswerProtocol.configuration)
    }

    /*
     * Fails if the drive's refusal, or a family read's, leaves the person at screens that can't load, or if one server's says
     * anything about another. A family's write, or something in front of the server, never takes the app away.
     */
    @Test func onlyTheServersOwnRefusalOfTheVersionRaisesIt() async {
        let drive = origin(), abort = origin(), family = origin(), write = origin(), proxy = origin()
        for each in [drive, abort, family, write] { AnswerProtocol.answers.set(each, Self.refusal) }
        AnswerProtocol.answers.set(proxy, (426, "<html>Upgrade required</html>"))
        _ = try? await api(drive).workspace()
        await api(abort).abortUpload(uploadId: "up", workspaceId: "w")
        _ = try? await GroupsAPI(drive: api(family)).listGroups()
        _ = try? await GroupsAPI(drive: api(write)).acceptInvitation(String(repeating: "A", count: 43))
        _ = try? await api(proxy).workspace()
        #expect([drive, abort, family, write, proxy].map(AppUpdate.owed) == [true, true, true, false, false])
    }

    /*
     * The app is locked while the server says so to photo backup. Fails if the pass goes on to ask it whether it serves this version at
     * all, or if the next one to ask doesn't hear it.
     */
    @Test func aPassBehindTheLockAsksNoMore() async {
        let here = origin(), asks = Mutex(0)
        AnswerProtocol.answers.set(here, Self.refusal)
        // Open for the one request that it asks.
        let turn = BackupTurn { if asks.withLock({ $0 += 1; return $0 }) > 1 { throw SessionOver(locked: true) } }
        await #expect(throws: DriveAPIError.self) { try await BackupTurn.$current.withValue(turn) { try await api(here).workspace() } }
        #expect(!AppUpdate.owed(here))
        _ = try? await api(here).workspace()
        #expect(AppUpdate.owed(here))
    }

    /*
     * One thing this version can't do (restoring a version sealed with an old key), refused with the same status and code. Fails
     * if that shuts the person out of the whole app while the server still serves it, or while nobody says so.
     */
    @Test func oneThingRefusedTakesOnlyThatAway() async {
        for said in [Self.served, (503, #"{"message":"Unavailable"}"#), (426, "<html>Upgrade required</html>"), nil] as [(Int, String)?] {
            let here = origin()
            AnswerProtocol.answers.set(here, said)
            AnswerProtocol.answers.refuse(here, (426, #"{"message":"Update HushOS to restore this version.","code":"unsupported"}"#))
            await #expect(throws: DriveAPIError.self) { try await api(here).restoreVersion("v", workspaceId: "w") }
            #expect(!AppUpdate.owed(here), "\(String(describing: said))")
        }
    }

    /*
     * Asked again: only an answer the server gives to a version it serves ends it. Fails if no network, a server in trouble or a
     * hotel's sign-in page brings back screens that can't load, or if the app stays shut once the server answers. The session never
     * goes along, so no answer can end it.
     */
    @Test func itStaysUntilTheServerAnswersThisVersion() async {
        let here = origin()
        AnswerProtocol.answers.set(here, Self.refusal)
        _ = try? await api(here).workspace()
        for (answer, stays) in [(nil, true), (Self.refusal, true), ((503, #"{"message":"Unavailable"}"#), true), ((401, "<html>Sign in to the Wi-Fi</html>"), true),
                                ((401, #"{"message":"Unauthorized"}"#), true),
                                ((200, "<html></html>"), true), (Self.served, false)] as [((Int, String)?, Bool)] {
            await ask(here, answer)
            #expect(AppUpdate.owed(here) == stays, "\(String(describing: answer))")
            #expect(AnswerProtocol.answers.cookie(here) == nil)
        }
        AnswerProtocol.answers.set(here, Self.refusal)
        _ = try? await api(here).workspace()
        #expect(AppUpdate.owed(here))
        await ask(here, (401, Self.served.1.replacing("forbidden", with: "signed-out")))
        #expect(!AppUpdate.owed(here), "the families' code for it")
    }

    /*
     * Fails if the updated app opens on the screen that asks for the update, or keeps what was said of the last version; or if
     * the server's address is in the settings a backup takes.
     */
    @Test func theUpdatedAppOwesNothing() async {
        let here = origin()
        AnswerProtocol.answers.set(here, Self.refusal)
        _ = try? await api(here).workspace()
        #expect(AppUpdate.owed(here))
        #expect(!AppGroup.defaults.dictionaryRepresentation().keys.contains { $0.contains(here) })
        AppUpdate.lock.withLock { _ = Unbacked.write(AppUpdate.kept().merging([here: "ios/0.0.1"]) { $1 }, AppUpdate.file) }
        #expect(!AppUpdate.owed(here))
        await ask(here, nil)
        #expect(AppUpdate.kept()[here] == nil)
    }
}

/* Answers each server with what a test set for it; none set is no network. */
private final class AnswerProtocol: URLProtocol {
    final class Answers: @unchecked Sendable {
        private let lock = NSLock()
        private var all: [String: (Int, String)] = [:]
        private var one: [String: (Int, String)] = [:]
        private var cookies: [String: String] = [:]
        /* What anything but the workspace is answered with. */
        func refuse(_ origin: String, _ answer: (Int, String)) { lock.withLock { one[origin] = answer } }
        func set(_ origin: String, _ answer: (Int, String)?) { lock.withLock { all[origin] = answer; cookies[origin] = nil } }
        func of(_ request: URLRequest) -> (Int, String)? {
            let origin = "http://\(request.url?.host() ?? "")"
            return lock.withLock { cookies[origin] = request.value(forHTTPHeaderField: "Cookie"); return request.url?.path().hasSuffix("/drive/workspace") == true ? all[origin] : one[origin] ?? all[origin] }
        }
        func cookie(_ origin: String) -> String? { lock.withLock { cookies[origin] } }
    }
    static let answers = Answers()
    static var configuration: URLSessionConfiguration {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [AnswerProtocol.self]
        return configuration
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        guard let (status, body) = Self.answers.of(request) else { client?.urlProtocol(self, didFailWithError: URLError(.notConnectedToInternet)); return }
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: nil)!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

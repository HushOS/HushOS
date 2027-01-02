import Foundation

/*
 * A begin's amend refused for the amend alone (409 `stale` with `amendRefused`): the editing session's version is still
 * current but no longer takes an amend (past the hour). The save path saves a new version in the same session instead.
 */
public struct AmendRefused: Error, Equatable, Sendable {
    public init() {}
}

/*
 * A family folder's document sealed under a key version other than the folder's current one (409 `key-changed`):
 * a key change this device hasn't caught up with. Waited out by checking the family again, never shown as is.
 */
public struct DocumentKeyChanged: WordedError, Equatable, Sendable {
    public let message: String
    public var errorDescription: String? { message }
}

/*
 * A delete held to a version (`DELETE /nodes/:id/history/beneath/:currentId`, `/nodes/:id/while-only/:versionId`) that the
 * server has no route for: nothing deleted.
 */
public struct HeldDeleteUnsupported: Error, LocalizedError, Sendable {
    public var errorDescription: String? { "This server needs updating before it can delete earlier versions safely." }
}

/*
 * A share or link this person may end, ended already (DELETE's 404 `ended`): an earlier End landed and its answer was
 * lost, or someone else ended it. Only that code: a plain 404 also means no access, or an id the server never had.
 */
struct GrantEnded: Error {}

/* Nothing is left of an upload at the server, or it takes no more of it, by the server's own word: the file goes from its beginning. */
struct UploadOver: Error {}

public enum DriveAPIError: Error, LocalizedError, Sendable {
    /* A 401: the session the request went under (`SharedKeychain.Session.tag`) is over; nil when it isn't known. */
    case notAuthenticated(session: String? = nil)
    case server(Int, String)
    /* The status of a failure of this app's own, which is no server's: a key or a row it doesn't hold. */
    static let own = 590
    case transport(String)
    case notFound(String)
    /* The item, or a folder above it, is in the trash: the server's `trashed` code. */
    case trashed(String)
    /* A row or document sealed in an envelope suite newer than this app reads. */
    case newerEnvelope
    /* A Drive key change has not reached the folder or the file yet: the server's 409 `rotating`, a wait (uploads wait it out). */
    case rotating(String)
    /* Envelopes under a key epoch or a version that is no longer the item's: the server's 409 `stale`. */
    case stale(String)
    /*
     * A move's source, which is the file left alone and its copy released: it changed since it was listed (`changed`), or
     * another upload of it is running and the same move goes through once that ended. Never the folder it goes to.
     */
    case notMoved(String, changed: Bool)
    /* A completion whose node moved while its parts were in flight (a key change re-keyed it or its folder, or a newer version): 409 `conflict` with `conflicted`. */
    case conflicted(String)
    /*
     * The API refused the write (403 with a `code`, such as a group manager's pause): final, never
     * retried. A 403 from the store (an expired part address) carries no code and stays `server(403, _)`,
     * which is signed again and retried.
     */
    case forbidden(String)
    /*
     * A family manager paused this person's changes for now (403 `held`): refused until the hold lifts, never retried
     * meanwhile, and nothing about access ended (never taken for `forbidden`'s lost access).
     */
    case held(String)

    public var errorDescription: String? {
        switch self {
        case .newerEnvelope: return "Made by a newer HushOS. Update to open it."
        case .notAuthenticated: return "Sign in to HushOS to see your files."
        // Out of room, in the app's own words: the server's mention plans, which the app never points to
        // (App Review 3.1.3(f)). Android says the same.
        case .server(402, _), .server(413, _), .server(507, _): return Self.noRoom
        case .server(_, let message), .notFound(let message), .trashed(let message), .rotating(let message), .stale(let message), .notMoved(let message, _), .conflicted(let message), .forbidden(let message), .held(let message): return message
        case .transport: return AuthError.unreachable
        }
    }

    public static let noRoom = "Not enough storage. Free up space to upload it."
    /* What a 409 `expired` says, whatever the server's words: the upload wasn't finished in time and is closed (UploadSetback). */
    static let uploadExpired = "This upload expired. Start it again."
    /* A file over the server's own limit, which no room or retry changes. */
    static let fileTooLarge = "This file is over this server’s limit."
    /* A refusal with no message of its own (a proxy's error page, an empty body). */
    public static let noReply = "Something went wrong. Try again in a moment."
    /*
     * The server refused this account's drive, whatever its own words. A screen that waits for the drive says it in its list's
     * place (DriveStore.unloaded); what a person did says what didn't happen (ErrorWords.say's `otherwise`).
     */
    public static let unloaded = "Couldn’t load your files. Try again."

    /* The server's own word that an item is gone, by which `DiskSaver.gone` knows it. */
    static let itemGone = DriveAPIError.notFound("This item no longer exists.")

    public static func refusesDrive(_ error: Error) -> Bool {
        if case DriveAPIError.notFound(unloaded) = error { return true }
        return false
    }

    /*
     * Whether a reply that is no success says nothing of what was asked: none at all (0), a timeout, too many tries, a server in
     * trouble, or a 4xx without a code, which each of HushOS's own comes with: a hotel's page or a proxy's. A 501 is the server's
     * word for what it doesn't offer, and a 401 is about the session. The web's rule (platform/no-answer.ts).
     */
    static func saysNothing(_ status: Int, code: String?) -> Bool {
        if [0, 408, 429].contains(status) { return true }
        if status >= 500 { return status != 501 }
        return (400 ..< 500).contains(status) && status != 401 && code == nil
    }

    /* The code of one of HushOS's drive or group routes' refusals, which comes with words. Either alone is somebody else's, and none. */
    static func ownCode(_ body: [String: Any]?) -> String? {
        guard body?["message"] is String, let code = body?["code"] as? String, !code.isEmpty else { return nil }
        return code
    }

    /* What `ask` asks of this account's drive itself: a not-found there is the drive's, never an item's. */
    static func ofDrive<T: Sendable>(_ ask: @Sendable () async throws -> T) async throws -> T {
        do { return try await ask() } catch DriveAPIError.notFound { throw DriveAPIError.notFound(unloaded) }
    }
}

/*
 * The Drive API over URLSession with the session cookie the app or the
 * sign-in sheet left in the keychain. Every method is one route; the vault
 * turns their envelopes into keys and names.
 */
public final class DriveAPI: Sendable {
    /*
     * `HushOS-Client` on every request: the HushOS version of this build (CFBundleShortVersionString,
     * MARKETING_VERSION in project.yml), which the server compares with its minimum for `ios`
     * (packages/drive's checkClient). The app and its extensions carry the same version. A bundle
     * without one (a unit-test host) says 0.0.0, older than any minimum. Builds before 1.0.0 sent
     * the Drive protocol number here ("ios/3").
     */
    public static let clientHeader: String = {
        let version = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? ""
        let valid = version.wholeMatch(of: #/[0-9]+\.[0-9]+\.[0-9]+/#) != nil
        // A minimum a server sets is for one client: the Mac app has its own version, and its own name.
        #if os(macOS)
        let client = "macos/"
        #else
        let client = "ios/"
        #endif
        return client + (valid ? version : "0.0.0")
    }()

    public let session: SharedKeychain.Session
    private let http: URLSession
    /* The last check every write passes right before it is sent (the vault's final gate, Vault.finalGate). */
    let writeGate = WriteGateBox()
    /* Cut off, and refused from then on, as the session ends (Vault.close). */
    let calls = SessionCalls()
    /* Hears what the server says of items before whoever asked does (`exchange`): the vault that answers for the Files app. */
    let ear = ItemsEar()
    /* Counts the noes about an item, for the file it was asked for, in whichever task: one that came is an answer, however long what is made of it takes (`answered(within:)`). */
    @TaskLocal static var noes: Vault.Counter?
    /* The noes to all files of a drive, which stand for every vault of this session. */
    var standing: StandingNoes { .of(session) }
    static let tooOld = DriveAPIError.server(426, AppUpdate.words)

    /*
     * A request that got no answer: the network's (`transport`, the offline line, retried by the
     * queue), unless the task waiting for it was cancelled, which stays a cancellation and is never
     * shown (a tab switched mid-load once marked every file "Couldn't check"). A request the
     * system cancelled under a running task is no answer, not a cancellation (`ErrorWords`).
     */
    static func noAnswer(_ error: Error) -> Error {
        ErrorWords.isCancellation(error) ? CancellationError() : DriveAPIError.transport(error.localizedDescription)
    }

    /* `configuration` is for tests, which answer with a stub URLProtocol instead of a server. */
    public init(session: SharedKeychain.Session, configuration: URLSessionConfiguration = .ephemeral) {
        self.session = session
        self.http = URLSession(configuration: configuration)
    }

    private var cookieName: String {
        session.origin.hasPrefix("https:") ? "__Host-hushos-session" : "hushos-session"
    }

    private func request(_ path: String, query: [URLQueryItem] = [], base: String = "/api/drive") throws -> URLRequest {
        guard var components = URLComponents(string: session.origin + base + path) else {
            throw DriveAPIError.server(500, "Bad API path")
        }
        if !query.isEmpty { components.queryItems = query }
        guard let url = components.url else { throw DriveAPIError.server(500, "Bad API path") }
        var request = URLRequest(url: url)
        request.httpShouldHandleCookies = false
        request.setValue("\(cookieName)=\(session.token)", forHTTPHeaderField: "Cookie")
        request.setValue(DriveAPI.clientHeader, forHTTPHeaderField: "HushOS-Client")
        request.setValue(session.origin, forHTTPHeaderField: "Origin")
        request.timeoutInterval = 30
        return request
    }

    private func mutation(_ path: String, method: String = "POST", query: [URLQueryItem] = [], body: [String: Any]) throws -> URLRequest {
        var request = try request(path, query: query)
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        return request
    }

    /* The workspace a write names: its body's `workspaceId`, or a `/workspaces/<id>/` path. */
    static func workspace(of request: URLRequest) -> String? {
        if let body = request.httpBody, let json = try? JSONSerialization.jsonObject(with: body) as? [String: Any],
           let workspaceId = json["workspaceId"] as? String { return workspaceId }
        let parts = request.url?.pathComponents ?? []
        if let at = parts.firstIndex(of: "workspaces"), parts.indices.contains(at + 1) { return parts[at + 1] }
        return nil
    }

    /* Nothing goes out under a session that is over or suspended, whichever process heard so (SessionVerdicts). */
    private func sessionStands() throws {
        try calls.standing()
        guard !SessionVerdicts.isOut(session) else { throw DriveAPIError.notAuthenticated(session: session.tag) }
    }

    /*
     * Every request, right before it is sent. Last whether the pass of photo backup it is for may still work: the gate before it
     * may have taken a while (`BackupTurn.mayWork`).
     */
    private func gate(_ request: URLRequest) async throws {
        try await mayWrite(request)
        try BackupTurn.current?.mayWork()
    }

    /*
     * Every Drive write: the vault's final gate (a family folder proven, or a
     * guard owed, since the write decided how to write). An abort, a look or a question about copies (photo
     * backup) writes nothing, and goes; the group routes are the families' own.
     */
    private func mayWrite(_ request: URLRequest) async throws {
        try sessionStands()
        guard let method = request.httpMethod, method != "GET", let url = request.url, url.path.contains("/api/drive/"),
              !["abort", "look", "reports"].contains(url.lastPathComponent), !url.path.hasSuffix("/copies/check"), let workspaceId = Self.workspace(of: request) else { return }
        try await writeGate.check(workspaceId)
    }

    /*
     * A request whose outcome must not be lost (a share or link made): stopped with the task that asks up to and through the
     * gate, and from the moment its bytes go, marked here, run to its answer whatever becomes of that task.
     */
    final class Dispatch: @unchecked Sendable {
        private let lock = NSLock()
        private var gone = false
        var went: Bool { lock.withLock { gone } }
        /* Done as its bytes go, after everything that could still stop it. */
        private var going: (@Sendable () -> Void)?
        func whenGoing(_ body: @escaping @Sendable () -> Void) { lock.withLock { going = body } }
        func go() { lock.withLock { gone = true; return going }?() }
        /* The server itself said no to it (`isItsOwn`). After any other answer nobody knows what became of it. */
        private var no = false
        var refused: Bool { lock.withLock { no } }
        func refuse() { lock.withLock { no = true } }
        /* It was answered without a word of HushOS's own (`DriveAPIError.saysNothing`), by the answer's code and not by its words. */
        private var nothing = false
        var unsaid: Bool { lock.withLock { nothing } }
        func saidNothing() { lock.withLock { nothing = true } }
    }

    /* Sent in the same turn as the last look at the task's cancel, and deaf to it from then on. */
    private func dispatch(_ request: URLRequest, _ dispatch: Dispatch, _ hears: Hears401) async throws -> (Data, URLResponse) {
        try Task.checkCancellation()
        try calls.standing()
        dispatch.go()
        let outlasts = SessionCalls.outlasts
        return try await withCheckedThrowingContinuation { [calls] done in
            let task = http.dataTask(with: request) { data, response, error in
                if calls.isOver(outlasts: outlasts) {
                    done.resume(throwing: calls.said)
                } else if let data, let response {
                    done.resume(returning: (data, response))
                } else {
                    done.resume(throwing: DriveAPIError.transport((error ?? URLError(.unknown)).localizedDescription))
                }
            }
            calls.begun(task)
            hears.watch(task)
            task.resume()
        }
    }

    /* The answer, or that there was none. One that comes once the session is over is nobody's: a write may have landed all the same. */
    private func answer(_ request: URLRequest, _ hears: Hears401? = nil) async throws -> (Data, URLResponse) {
        try calls.standing()
        do {
            let answer = try await http.data(for: request, delegate: hears ?? calls.watching)
            try calls.standing()
            return answer
        } catch {
            try calls.standing()
            throw DriveAPI.noAnswer(error)
        }
    }

    private func perform<T: Decodable>(_ request: URLRequest, as type: T.Type, kept: Dispatch? = nil, certain: Bool = false, worded: Bool = false, sent: Dispatch? = nil) async throws -> T {
        let data = try await performData(request, kept: kept, certain: certain, worded: worded, sent: sent)
        do {
            return try JSONDecoder().decode(type, from: data)
        } catch is DecodingError where (try? JSONSerialization.jsonObject(with: data)) == nil {
            // Every route answers with JSON. A page in its place (a Wi-Fi sign-in), or nothing, is no answer.
            throw DriveAPIError.transport(DriveAPIError.noReply)
        }
    }

    /*
     * Whether a 403, 404 or 410 is this server's own answer about what was asked for (its error, with its code), not a page from
     * something in front of it: a hotel's sign-in page, a proxy, a server without the route. That one says 501 `unsupported`.
     */
    private static func isOwnRefusal(_ status: Int, _ body: [String: Any]?) -> Bool {
        if status == 403, held(code: body?["code"] as? String, message: body?["message"] as? String) { return true }
        guard let code = DriveAPIError.ownCode(body) else { return false }
        if status == 501 { return code == "unsupported" }
        return code == "not-found" || (code == "forbidden" && status != 404)
    }

    /*
     * The same of any status: the server's refusals each come with a code of its own and its words (packages/drive/src/protocol.ts).
     * One added since isn't known here, and counts as somebody else's: nothing is given up on it.
     */
    private static func isItsOwn(_ status: Int, _ body: [String: Any]?) -> Bool {
        if [403, 404, 410, 501].contains(status) { return isOwnRefusal(status, body) }
        return (400 ..< 500).contains(status) && DriveAPIError.ownCode(body).map(refusals.contains) == true
    }
    private static let refusals: Set = [
        "conflict", "stale", "parent-trashed", "trashed", "over-quota", "too-large", "unsupported", "invalid", "expired", "rotating",
        "frozen", "key-changed", "bad-signature", "family-sharing", "policy", "audience-changed",
    ]

    /* A 426's body: whether the app is too old for the server altogether (AppUpdate). Over with the session, which then says nothing. */
    func heardTooOld(_ body: Data) async {
        let asked = standing.now
        let serves = await AppUpdate.heard(body, session.origin) { request in
            // A pass of photo backup that may not work any more leaves the question to whoever asks next.
            try BackupTurn.current?.mayWork()
            return try await answer(request)
        }
        if serves == true { standing.served(asked: asked) }
    }

    /*
     * Every answer of the server, of every route, comes in here. Only `heardTooOld` asks past it, which is of nobody's items.
     * What it says of items goes to `ear` here, before it goes to anybody, and before a refusal becomes an error.
     */
    private func exchange(_ request: URLRequest, _ kept: Dispatch? = nil) async throws -> (status: Int, data: Data) {
        let hears = Hears401(session, calls)
        let (data, response): (Data, URLResponse)
        if let kept {
            (data, response) = try await dispatch(request, kept, hears)
        } else {
            (data, response) = try await answer(request, hears)
        }
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        hears.heard(status)
        if let noes = Self.noes, Self.isNo(status, data) { _ = noes.next() }
        standing.heard(status, data, to: request)
        try await ear.heard(request, status, data)
        return (status, data)
    }

    /* Whether an answer may decide against what was asked (`Offline.unanswered` says it of the error made of it). */
    static func isNo(_ status: Int, _ body: Data) -> Bool {
        if (200 ..< 300).contains(status) || [0, 408, 429].contains(status) || status >= 500 && status != 501 { return false }
        return status == 401 || status == 426 || (try? JSONSerialization.jsonObject(with: body)) != nil
    }

    /* `perform` without the decoding: the body as it came, once the status said it is an answer. */
    private func performData(_ request: URLRequest, kept: Dispatch? = nil, certain: Bool = false, worded: Bool = false, sent: Dispatch? = nil) async throws -> Data {
        try await gate(request)
        sent?.go()
        let (status, data) = try await exchange(request, kept)
        if status == 401 { throw DriveAPIError.notAuthenticated(session: session.tag) }
        guard (200 ..< 300).contains(status) else {
            let body = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
            let message = body?["message"] as? String
            if let sent, DriveAPI.isItsOwn(status, body) { sent.refuse() }
            if let kept, DriveAPIError.saysNothing(status, code: DriveAPIError.ownCode(body)) { kept.saidNothing() }
            if let waits = FilesWaiting(status: status, body: body) { throw waits }
            // Only this server says `ended`.
            if status == 404, request.httpMethod == "DELETE", body?["code"] as? String == "ended" { throw GrantEnded() }
            // `certain`: a no takes something away here (the drive's rows, a kept copy), so only the server's own is one.
            if certain, [403, 404, 410, 501].contains(status), !DriveAPI.isOwnRefusal(status, body) { throw DriveAPIError.transport(DriveAPIError.noReply) }
            // `worded`: a no closes what is open here and takes nothing, so any of HushOS's is one, its code unknown here or not.
            if worded, ![408, 429].contains(status), DriveAPIError.saysNothing(status, code: DriveAPIError.ownCode(body)) {
                throw DriveAPIError.transport(DriveAPIError.noReply)
            }
            // The same of an upload that is asked about: out of time, or finished or let go of. Any other 409 is about something else.
            if certain, status == 409, message != nil, request.url?.path.contains("/uploads/") == true, let code = body?["code"] as? String, code == "expired" || code == "conflict" { throw UploadOver() }
            // A delete held to a version that the server has no route for, which deleted nothing: its 501 `unsupported`
            // for a Drive route it doesn't define, or an older one's 404 that isn't the route's own "no such version".
            if let path = request.url?.path, path.contains("/beneath/") || path.contains("/while-only/"),
               status == 501 || (status == 404 && body?["code"] as? String != "not-found") {
                throw HeldDeleteUnsupported()
            }
            if status == 426 {
                await heardTooOld(data)
                throw DriveAPIError.server(426, AppUpdate.words)
            }
            // One without the server's words is from something in between, and says nothing of the item (`DiskSaver.gone`).
            if status == 404 { throw DriveAPIError.notFound(message ?? DriveAPIError.noReply) }
            if status == 409, body?["code"] as? String == "trashed" { throw DriveAPIError.trashed(message ?? "This item is in the trash.") }
            if status == 409, body?["code"] as? String == "key-changed" {
                throw DocumentKeyChanged(message: message ?? "This folder is being updated. Try again in a moment.")
            }
            if status == 409, body?["code"] as? String == "rotating" { throw DriveAPIError.rotating(message ?? "This folder is being updated. Try again in a moment.") }
            if status == 409, body?["code"] as? String == "expired" { throw DriveAPIError.server(409, DriveAPIError.uploadExpired) }
            if status == 413, body?["code"] as? String == "too-large" { throw DriveAPIError.server(413, DriveAPIError.fileTooLarge) }
            if status == 409, body?["code"] as? String == "conflict", (body?["data"] as? [String: Any])?["conflicted"] as? Bool == true {
                throw DriveAPIError.conflicted(message ?? "This file changed while it was uploading.")
            }
            if status == 403, DriveAPI.held(code: body?["code"] as? String, message: message) { throw DriveAPIError.held(message ?? DriveAPI.legacyHeld) }
            if status == 403, body?["code"] is String { throw DriveAPIError.forbidden(message ?? "You can’t change this.") }
            // An editing session's amend the server no longer takes, its version still current (docs/editing-design.md
            // section 6): not a key that moved, so never waited out or looked up again; the save goes as a new version.
            if status == 409, body?["code"] as? String == "stale", (body?["data"] as? [String: Any])?["amendRefused"] as? Bool == true {
                throw AmendRefused()
            }
            // A family share to someone in the family, or over another member's live share (docs/family-sharing-design.md).
            if status == 409, body?["code"] as? String == "member" { throw DriveAPIError.server(409, FamilySharingWords.member) }
            if status == 409, body?["code"] as? String == "shared-by-other" { throw DriveAPIError.server(409, FamilySharingWords.sharedByOther) }
            // The caps: 1,000 active shares on one item, and on links, of an item or a whole family: the server says which.
            if status == 409, body?["code"] as? String == "too-many-shares" { throw DriveAPIError.server(409, FamilySharingWords.tooManyShares) }
            if status == 409, body?["code"] as? String == "too-many-links" { throw DriveAPIError.server(409, message ?? "Turn a link off first.") }
            if status == 409, body?["code"] as? String == "stale" {
                // `data.move`: true, or why it only has to wait. A server from before it says so in its words alone.
                let move = (body?["data"] as? [String: Any])?["move"]
                if move != nil || message?.hasPrefix(DriveAPI.moveChanged) == true { throw DriveAPIError.notMoved(message ?? DriveAPI.moveChanged, changed: !(move is String)) }
            }
            if status == 409, body?["code"] as? String == "stale" { throw DriveAPIError.stale(message ?? "This item changed. Refresh and try again.") }
            throw DriveAPIError.server(status, message ?? DriveAPIError.noReply)
        }
        return data
    }

    /* DELETE of a share or link: done too when it has ended already (GrantEnded). A 404 that isn't the server's own is no answer. */
    func endGrant(_ path: String, workspaceId: String, kept: Dispatch? = nil) async throws {
        struct Revoked: Decodable { let revoked: Bool }
        do { _ = try await perform(try mutation(path, method: "DELETE", body: ["workspaceId": workspaceId]), as: Revoked.self, kept: kept, certain: true) } catch is GrantEnded {}
    }

    private func query(_ workspaceId: String, _ more: [URLQueryItem] = []) -> [URLQueryItem] {
        [URLQueryItem(name: "workspaceId", value: workspaceId)] + more
    }

    /* Routes added by other files of this package. */
    func requestPublic(_ path: String, query: [URLQueryItem] = []) throws -> URLRequest { try request(path, query: query) }
    func mutationPublic(_ path: String, method: String = "POST", query: [URLQueryItem] = [], body: [String: Any]) throws -> URLRequest {
        try mutation(path, method: method, query: query, body: body)
    }
    func performDataPublic(_ request: URLRequest, certain: Bool = false) async throws -> Data { try await performData(request, certain: certain) }
    func performPublic<T: Decodable>(_ request: URLRequest, as type: T.Type, kept: Dispatch? = nil, certain: Bool = false) async throws -> T {
        try await perform(request, as: type, kept: kept, certain: certain)
    }

    /* A route outside `/api/drive` (the group routes), with the same cookie and headers. */
    func apiRequest(_ path: String, query: [URLQueryItem] = []) throws -> URLRequest { try request(path, query: query, base: "/api") }

    /* The status and body as they came, for callers that read the refusal's code themselves; no answer at all throws `transport`. */
    func send(_ request: URLRequest) async throws -> (status: Int, data: Data) {
        try await gate(request)
        return try await exchange(request)
    }

    // MARK: Reads

    /* No grant is the server's own `null`. An answer without the field, or that doesn't read as a workspace, is none. */
    public func workspace() async throws -> WorkspaceView {
        let (request, asked) = (try request("/workspace"), standing.now)
        let data = try await DriveAPIError.ofDrive { try await performData(request, certain: true) }
        guard let body = try? JSONSerialization.jsonObject(with: data) as? [String: Any], body["grant"] != nil,
              let view = try? JSONDecoder().decode(WorkspaceView.self, from: data) else { throw DriveAPIError.transport(DriveAPIError.noReply) }
        standing.good(request, asked: asked)
        return view
    }

    /*
     * The key change running in this account's own drive `workspaceId`, whichever device began it. An answer about another
     * drive, or one that doesn't say (`RunningRotation`), is no answer and is thrown: taken for none, it would cross off a key
     * change that still runs.
     */
    func runningRotation(in workspaceId: String) async throws -> RunningRotation {
        let running = try await perform(try request("/workspace"), as: RunningRotation.self)
        guard running.workspaceId.lowercased() == workspaceId.lowercased() else { throw DriveAPIError.server(502, "HushOS didn’t say whether a key change is running.") }
        return running
    }

    /*
     * `certain`: asked to know whether it is gone, so any 404 but the server's own is no answer (as `versions`). `worded`: asked for
     * a screen that a no closes, so any 4xx without a code and words is none.
     */
    public func children(of nodeId: String, workspaceId: String, after: String?, certain: Bool = false, worded: Bool = false) async throws -> Listing {
        var query = query(workspaceId)
        if let after { query.append(URLQueryItem(name: "after", value: after)) }
        return try await perform(try request("/nodes/\(nodeId)/children", query: query), as: Listing.self, certain: certain, worded: worded)
    }

    /* `certain`: asked to know whether it is gone, so any 404 but the server's own is no answer (as `versions`). */
    public func versionURL(_ versionId: String, workspaceId: String, certain: Bool = false) async throws -> VersionURL {
        try await perform(try request("/versions/\(versionId)/url", query: query(workspaceId)), as: VersionURL.self, certain: certain)
    }

    public func versions(of nodeId: String, workspaceId: String, certain: Bool = false) async throws -> [VersionListView] {
        try await perform(try request("/nodes/\(nodeId)/versions", query: query(workspaceId)), as: VersionsResponse.self, certain: certain).versions
    }

    public func trashListing(workspaceId: String, after: String?, certain: Bool = false) async throws -> TrashListing {
        let query = after.map { [URLQueryItem(name: "after", value: $0)] } ?? []
        return try await perform(try request("/workspaces/\(workspaceId)/trash", query: query), as: TrashListing.self, certain: certain)
    }

    public func storage(workspaceId: String) async throws -> StorageBreakdown {
        try await perform(try request("/workspaces/\(workspaceId)/storage"), as: StorageBreakdown.self)
    }

    /* A page of the own drive's change feed as the server sent it, for the shared crate to read (it keeps each row byte for byte). */
    func changesBody(workspaceId: String, since: UInt64, limit: UInt32) async throws -> String {
        let (request, asked) = (try request("/workspaces/\(workspaceId)/changes", query: [
            URLQueryItem(name: "since", value: String(since)),
            URLQueryItem(name: "limit", value: String(limit)),
        ]), standing.now)
        let data = try await DriveAPIError.ofDrive { try await performData(request, certain: true) }
        // Whoever asked reads it later: read here only where a no stands.
        if standing.any, (try? JSONDecoder().decode(ChangeFeed.self, from: data)) != nil { standing.good(request, asked: asked) }
        return String(decoding: data, as: UTF8.self)
    }

    /* A page of what moves and renames replaced, or with `item` that one alone, as the server sent it: the core reads it whole. */
    func kept(workspaceId: String, after: String? = nil, item: String? = nil) async throws -> Data {
        let query = [after.map { URLQueryItem(name: "after", value: $0) }, item.map { URLQueryItem(name: "item", value: $0) }]
        // `certain`, as the other pages of what is kept: a no ends what was asked for (`NotServed`), so only the server's own is one.
        return try await performData(try request("/workspaces/\(workspaceId)/kept", query: query.compactMap { $0 }), certain: true)
    }

    /* The device says so in as many words: every kept key that opens is the present one. The server drops what it kept. */
    func confirmKept(workspaceId: String, items: [(id: String, changeSeq: UInt64)]) async throws -> [KeptConfirmed] {
        struct Answer: Decodable { let results: [KeptConfirmed] }
        let wire = items.map { ["id": $0.id, "changeSeq": $0.changeSeq, "everyKeptKeyIsThePresentOne": true] as [String: Any] }
        return try await perform(try mutation("/workspaces/\(workspaceId)/kept/confirm", body: ["items": wire]), as: Answer.self).results
    }

    /* `certain`: a no takes this device's copy, so any 404 but the server's own is no answer (as `children`). */
    public func changes(workspaceId: String, since: Int, limit: Int = 500, certain: Bool = false) async throws -> ChangeFeed {
        let (request, asked) = (try request("/workspaces/\(workspaceId)/changes", query: [
            URLQueryItem(name: "since", value: String(since)),
            URLQueryItem(name: "limit", value: String(limit)),
        ]), standing.now)
        let feed = try await perform(request, as: ChangeFeed.self, certain: certain)
        standing.good(request, asked: asked)
        return feed
    }

    public func thumbnails(workspaceId: String, versionIds: [String]) async throws -> ThumbnailUrls {
        try await perform(try request("/thumbnails", query: query(workspaceId, [
            URLQueryItem(name: "versions", value: versionIds.joined(separator: ",")),
        ])), as: ThumbnailUrls.self)
    }

    public func sharedWithMe() async throws -> [SharedWithMeView] {
        do {
            return try await perform(try request("/shares/received"), as: SharesReceived.self, certain: true).views()
        } catch DriveAPIError.server(501, _) {
            // Its own `unsupported`: a server from before that list, where nobody has upgraded their keys.
            return try await perform(try request("/shares"), as: SharesResponse.self).shares
        }
    }

    /*
     * One byte range of a stored object, from its presigned URL. Streamed and counted: a store
     * that ignores the Range and sends the whole object is cut off as soon as it says so (its
     * length) or passes the length asked for, never buffered whole. Cancelling the calling task
     * cancels the request.
     */
    public func range(_ url: URL, _ range: ByteRange) async throws -> Data { try await load(url, range, take: nil) }

    /* The same, never held here: each piece goes to `take` as it comes. What it throws ends the request, and is thrown. */
    func range(_ url: URL, _ range: ByteRange, take: @escaping @Sendable (Data) throws -> Void) async throws { _ = try await load(url, range, take: take) }

    private func load(_ url: URL, _ range: ByteRange, take: (@Sendable (Data) throws -> Void)?) async throws -> Data {
        try calls.standing()
        try BackupTurn.current?.mayWork()
        var request = URLRequest(url: url)
        request.setValue("bytes=\(range.start)-\(range.end)", forHTTPHeaderField: "Range")
        request.timeoutInterval = 120
        let load = RangeLoad(limit: Int(range.end - range.start + 1), take: take)
        let task = http.dataTask(with: request)
        task.delegate = load
        calls.begun(task)
        let answer: RangeLoad.Answer
        do {
            answer = try await withTaskCancellationHandler {
                try await load.start(task)
            } onCancel: {
                load.cancel(task)
            }
        } catch {
            try calls.standing()
            throw DriveAPI.noAnswer(error)
        }
        try calls.standing()
        if let refused = answer.refused { throw refused }
        if answer.over { throw DriveAPIError.server(answer.status, "The store sent more than was asked for") }
        guard answer.status == 206 || answer.status == 200 else { throw DriveAPIError.server(answer.status, "Range request failed") }
        return answer.data
    }

    // MARK: Writes

    public func allocateEpochs(workspaceId: String, count: Int) async throws -> EpochRange {
        try await perform(try mutation("/workspaces/\(workspaceId)/epochs", body: ["count": count]), as: EpochRange.self)
    }

    /* The drive's top folder, made once; when two devices race, the server keeps one and returns it to both. */
    public func createRoot(workspaceId: String, root: [String: Any]) async throws -> (created: Bool, root: NodeView) {
        struct Reply: Decodable { let created: Bool; let root: NodeView }
        let reply = try await perform(try mutation("/workspaces/\(workspaceId)/root", body: root), as: Reply.self)
        return (reply.created, reply.root)
    }

    public func createFolders(workspaceId: String, folders: [[String: Any]]) async throws -> [NodeView] {
        try await perform(try mutation("/folders", body: ["workspaceId": workspaceId, "folders": folders]), as: FoldersResponse.self).nodes
    }

    /* `metadataSignature` is over `metadataVersion + 1`, the version the server stores. */
    /* `changeSeq`: as a move's (`Rewrapped`). */
    public func rename(nodeId: String, workspaceId: String, metadataVersion: UInt64, keyEpoch: UInt64, metadataEnvelope: String, metadataSignature: String,
                       changeSeq: Int? = nil) async throws -> NodeView {
        var body: [String: Any] = ["workspaceId": workspaceId, "metadataVersion": metadataVersion, "keyEpoch": keyEpoch, "metadataEnvelope": metadataEnvelope,
                                   "metadataSignature": metadataSignature]
        if let changeSeq { body["changeSeq"] = changeSeq }
        return try await perform(try mutation("/nodes/\(nodeId)/metadata", body: body), as: NodeResponse.self).node
    }

    /* A file's name record as it is put in with a new version: as a rename's (`rename`), over the one it was read at. */
    struct CompletedName: Sendable, Equatable {
        let metadataVersion: UInt64
        let keyEpoch: UInt64
        let metadataEnvelope: String
        let metadataSignature: String
        let changeSeq: Int?

        var wire: [String: Any] {
            var wire: [String: Any] = ["metadataVersion": metadataVersion, "keyEpoch": keyEpoch, "metadataEnvelope": metadataEnvelope,
                                       "metadataSignature": metadataSignature]
            if let changeSeq { wire["changeSeq"] = changeSeq }
            return wire
        }
    }

    /* A node's key wrapped under a new parent's, and the epochs of both keys: the server refuses either that isn't current (409 `stale`). */
    public struct Rewrapped: Sendable, Equatable {
        public let parentKeyEpoch: UInt64
        public let keyEnvelope: String
        /* Of the key in `keyEnvelope`: without it the server can't tell an envelope of a key from before a key change. */
        public let keyEpoch: UInt64
        /*
         * The change number of the very row whose envelope opened to the key in `keyEnvelope` (`Vault.seen`), or, putting a kept
         * key back, of the row the present one was found wrong in. It tells the server this device knows what it replaces, which
         * it then doesn't keep: a number read beside a key opened earlier could throw away the only copy of the right one. Nil
         * from a device that isn't sure, and what it replaces is kept (SeenChange, packages/drive/src/api.ts).
         */
        public var changeSeq: Int? = nil
        /* The key is the item's present one, as in any move. Never said of a kept key put back: the item then needs new keys. */
        public var sameKey = false

        var wire: [String: Any] {
            var wire: [String: Any] = ["parentKeyEpoch": parentKeyEpoch, "keyEnvelope": keyEnvelope, "keyEpoch": keyEpoch]
            if let changeSeq { wire["changeSeq"] = changeSeq }
            if sameKey { wire["sameKey"] = true }
            return wire
        }
    }

    public func move(nodeId: String, workspaceId: String, parentId: String, wrapped: Rewrapped) async throws -> NodeView {
        let body = wrapped.wire.merging(["workspaceId": workspaceId, "parentId": parentId]) { _, place in place }
        return try await perform(try mutation("/nodes/\(nodeId)/parent", body: body), as: NodeResponse.self).node
    }

    public func copy(sourceNodeId: String, workspaceId: String, body: [String: Any]) async throws -> NodeView {
        var full = body
        full["workspaceId"] = workspaceId
        return try await perform(try mutation("/nodes/\(sourceNodeId)/copy", body: full), as: NodeResponse.self).node
    }

    /* One request of a selection to the trash, or back in place (Undo): up to TrashBatch.maxBatch ids of one workspace. */
    public func trashBatch(workspaceId: String, ids: [String]) async throws -> [TrashBatch.Answer] {
        let (status, data) = try await send(try mutation("/workspaces/\(workspaceId)/trash-batch", body: ["nodeIds": ids]))
        return try TrashBatch.answers(status: status, data: data, session: session.tag)
    }

    public func restoreBatch(workspaceId: String, ids: [String]) async throws -> [TrashBatch.Answer] {
        let (status, data) = try await send(try mutation("/workspaces/\(workspaceId)/restore-batch", body: ["nodeIds": ids]))
        return try TrashBatch.answers(status: status, data: data, session: session.tag)
    }

    public func trash(nodeId: String, workspaceId: String) async throws -> NodeView {
        try await perform(try mutation("/nodes/\(nodeId)/trash", body: ["workspaceId": workspaceId]), as: NodeResponse.self).node
    }

    /* Back in place, or under the root with a fresh envelope when the old parent is gone. */
    public func restore(nodeId: String, workspaceId: String, toRoot: Rewrapped?) async throws -> NodeView {
        var body: [String: Any] = ["workspaceId": workspaceId]
        if let toRoot { body["toRoot"] = toRoot.wire }
        return try await perform(try mutation("/nodes/\(nodeId)/restore", body: body), as: NodeResponse.self).node
    }

    /* `waiting`: what the person was told waits in it, sent through links; nil where nobody was asked. With more there the server refuses (`FilesWaiting`). */
    func purge(nodeId: String, workspaceId: String, waiting: [WaitingTold]?) async throws {
        struct Purged: Decodable { let purged: Bool }
        var body: [String: Any] = ["workspaceId": workspaceId]
        if let waiting { body["waiting"] = waiting.wire }
        _ = try await perform(try mutation("/nodes/\(nodeId)", method: "DELETE", body: body), as: Purged.self)
    }

    /*
     * Deletes forever what a clean-up made, each item only while it is still that (packages/drive/src/api.ts, purge-batch).
     * Sent without `nodeIds`, so a server from before it refuses the body (422; 413 where it is past that server's smaller
     * cap) and deletes nothing: Unsupported.
     */
    public func purgeMade(workspaceId: String, made: [(id: String, as: MadeAndTrashed)]) async throws -> [TrashBatch.Answer] {
        let items = made.map { id, what in
            ["id": id, "trashedAt": what.trashedAt, "key": what.made.key, "count": what.made.count, "digest": what.made.digest] as [String: Any]
        }
        let (status, data) = try await send(try mutation("/workspaces/\(workspaceId)/purge-batch", body: ["made": items]))
        if status == 413 || status == 422 { throw TrashBatch.Unsupported() }
        return try TrashBatch.answers(status: status, data: data, session: session.tag)
    }

    /*
     * Deletes forever one item set aside and in the trash, only while the server still has it so, at the change number given.
     * Like `purgeMade`, refused by a server from before it. `waiting` as `purge`'s.
     */
    func purgeFrozen(workspaceId: String, frozen: ItemAt, waiting: [WaitingTold]) async throws -> TrashBatch.Answer? {
        let item = ["id": frozen.id, "changeSeq": frozen.changeSeq] as [String: Any]
        let (status, data) = try await send(try mutation("/workspaces/\(workspaceId)/purge-batch", body: ["frozen": [item], "waiting": waiting.wire]))
        if status == 413 || status == 422 { throw TrashBatch.Unsupported() }
        return try TrashBatch.answers(status: status, data: data, session: session.tag).first
    }

    /* Every file's earlier versions deleted now, a batch at a time, as the trash is emptied. `upTo`: only those replaced by then. A page that isn't HushOS's is no answer (`worded`). */
    func discardSuperseded(workspaceId: String, upTo: String?) async throws -> EmptyTrashResult {
        try await perform(try mutation("/workspaces/\(workspaceId)/versions/discard-superseded", body: upTo.map { ["upTo": $0] } ?? [:]), as: EmptyTrashResult.self, worded: true)
    }

    /* One batch of what was `shown` of the Trash. A page that isn't HushOS's is no answer here either. */
    func emptyTrash(workspaceId: String, _ shown: TrashShown) async throws -> EmptyTrashResult {
        var body: [String: Any] = ["waiting": shown.waiting.wire]
        if let upTo = shown.upTo { body["upTo"] = upTo }
        return try await perform(try mutation("/workspaces/\(workspaceId)/trash/empty", body: body), as: EmptyTrashResult.self, worded: true)
    }

    /* Deletes an earlier version now rather than when its time is over; the current one is never touched. */
    func discardVersion(_ versionId: String, workspaceId: String) async throws {
        struct Done: Decodable {}
        _ = try await perform(try mutation("/versions/\(versionId)", method: "DELETE", body: ["workspaceId": workspaceId]), as: Done.self)
    }

    /*
     * Removes a file just made, only while `versionId` is its one version, it is still in the folder it was saved into
     * (`parentId`) under the name and tags it was made with (a new file's first metadata version), and nobody has a share or
     * link on it, checked in the delete's own transaction (409 `stale` otherwise, nothing removed). Deleted for good, or in the trash where this
     * person may only trash. On a route of its own: a server from before has none (HeldDeleteUnsupported), and the plain
     * routes, which take whatever the file has become with it, are never tried instead.
     */
    public func removeFile(_ nodeId: String, whileOnly versionId: String, savedInto parentId: String, workspaceId: String) async throws {
        struct Removed: Decodable { let removed: String }
        let body: [String: Any] = ["workspaceId": workspaceId, "parentId": parentId, "metadataVersion": 1]
        _ = try await perform(try mutation("/nodes/\(nodeId)/while-only/\(versionId)", method: "DELETE", body: body), as: Removed.self)
    }

    public func restoreVersion(_ versionId: String, workspaceId: String) async throws -> NodeView {
        try await perform(try mutation("/versions/\(versionId)/restore", body: ["workspaceId": workspaceId]), as: NodeResponse.self).node
    }

    public func beginUpload(workspaceId: String, body: [String: Any]) async throws -> UploadBegun {
        var full = body
        full["workspaceId"] = workspaceId
        return try await perform(try mutation("/uploads", body: full), as: UploadBegun.self)
    }

    public func partUrls(uploadId: String, workspaceId: String, from: Int, count: Int, certain: Bool = false) async throws -> PartUrls {
        try await perform(try request("/uploads/\(uploadId)/parts", query: query(workspaceId, [
            URLQueryItem(name: "from", value: String(from)),
            URLQueryItem(name: "count", value: String(count)),
        ])), as: PartUrls.self, certain: certain)
    }

    /* `name`: the file's record, put in with its version in one step (docs/drive-design.md, "Complete"). */
    /* `sent`: marked as the request goes, past the gate that may still refuse it here. */
    func completeUpload(uploadId: String, workspaceId: String, parts: [[String: Any]], name: CompletedName? = nil, sent: Dispatch? = nil) async throws -> UploadCompleted {
        var body: [String: Any] = ["workspaceId": workspaceId, "parts": parts]
        if let name { body["name"] = name.wire }
        return try await perform(try mutation("/uploads/\(uploadId)/complete", body: body), as: UploadCompleted.self, sent: sent)
    }

    public func abortUpload(uploadId: String, workspaceId: String) async {
        // Best effort: the server aborts on receipt.
        _ = await abortUploadFate(uploadId: uploadId, workspaceId: workspaceId)
    }

    /* The uploads the server said it let go of. That is final, and it may not say so twice: once this person's access is over it refuses. */
    private let aborted = Aborted()
    private final class Aborted: @unchecked Sendable {
        private let lock = NSLock()
        private var ids: Set<String> = []
        func add(_ id: String) { lock.withLock { _ = ids.insert(id) } }
        func has(_ id: String) -> Bool { lock.withLock { ids.contains(id) } }
    }

    /*
     * The server's answer to an abort, for a clean-up that must know (the save path): aborted, gone (no
     * such upload), finished (it landed), finishing (still completing: ask again), denied (not this
     * person's any more), or unknown (no answer).
     */
    /* `held`: a family manager paused changes (403 `held`): nothing ended, asked again after the hold. */
    /*
     * A family manager's pause: 403 `held`, or, from a server before the code, 403 `forbidden` with these words (as the
     * legacy abort answers are read by their words).
     */
    static let moveChanged = "This file changed while it was being moved, so it stayed where it was."
    static let legacyHeld = "A group manager has paused changes to this folder."
    static func held(code: String?, message: String?) -> Bool { code == "held" || message == legacyHeld }

    public enum AbortFate: Sendable, Equatable {
        case aborted, gone, finished, finishing, denied, held, unknown

        /*
         * Its upload's reservation may still be held: no answer, still finishing, or a family manager's pause (refused,
         * nothing ended). Its id is kept and asked again later.
         */
        public var unsettled: Bool { self == .unknown || self == .finishing || self == .held }
    }

    /* An older server's abort refusals (packages/drive/src/server.ts abortUpload), before it named them in `data.upload`. */
    static let abortFinishing = "This upload is finishing and cannot be cancelled."
    static let abortFinished = "This upload already finished."

    /* Only in the server's own words, never those of a page in front of it. */
    public func abortUploadFate(uploadId: String, workspaceId: String) async -> AbortFate {
        if aborted.has(uploadId) { return .aborted }
        guard let request = try? mutation("/uploads/\(uploadId)/abort", body: ["workspaceId": workspaceId]),
              let (status, data) = try? await send(request) else { return .unknown }
        if status == 426 { await heardTooOld(data) }
        if status == 403 || status == 404, !Self.isOwnRefusal(status, try? JSONSerialization.jsonObject(with: data) as? [String: Any]) { return .unknown }
        switch status {
        case 200 ..< 300:
            guard (try? JSONDecoder().decode(UploadAborted.self, from: data))?.aborted == true else { return .unknown }
            aborted.add(uploadId)
            return .aborted
        case 404: return .gone
        // A session the server no longer knows says nothing of the upload: no answer, asked again.
        case 401: return .unknown
        case 403:
            let body = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
            return DriveAPI.held(code: body?["code"] as? String, message: body?["message"] as? String) ? .held : .denied
        case 409:
            let body = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
            if let upload = (body?["data"] as? [String: Any])?["upload"] as? String {
                switch upload {
                case "completing": return .finishing
                case "completed": return .finished
                default: return .unknown
                }
            }
            // A self-hosted server from before `data.upload` says which only in words.
            switch body?["message"] as? String {
            case Self.abortFinishing: return .finishing
            case Self.abortFinished: return .finished
            default: return .unknown
            }
        default: return .unknown
        }
    }

    /* PUTs one encrypted part, sent from its file, to its presigned URL; the ETag is what completion needs. */
    public func putPart(_ url: URL, file: URL) async throws -> String {
        var request = URLRequest(url: url)
        request.httpMethod = "PUT"
        request.timeoutInterval = 300
        let response: URLResponse
        // As `answer`: none is sent once the session is over, and one on its way then stops the upload, tried again by nobody.
        // Its address was given for a while, so the store would take it all the same.
        try sessionStands()
        do {
            (_, response) = try await http.upload(for: request, fromFile: file, delegate: calls.watching)
        } catch {
            try calls.standing()
            throw DriveAPI.noAnswer(error)
        }
        try calls.standing()
        guard let http = response as? HTTPURLResponse, (200 ..< 300).contains(http.statusCode) else {
            throw DriveAPIError.server((response as? HTTPURLResponse)?.statusCode ?? 0, "Part upload failed")
        }
        guard let etag = http.value(forHTTPHeaderField: "ETag") else {
            throw DriveAPIError.server(500, "The store returned no ETag")
        }
        return etag
    }
}

/* The vault's final gate, as the API it writes through holds it: set once by the vault that owns the API. */
final class WriteGateBox: @unchecked Sendable {
    private let lock = NSLock()
    private var gate: (@Sendable (String) async throws -> Void)?

    func set(_ gate: @escaping @Sendable (String) async throws -> Void) { lock.withLock { self.gate = gate } }

    func check(_ workspaceId: String) async throws {
        if let gate = lock.withLock({ gate }) { try await gate(workspaceId) }
    }
}

/* One range request's body, gathered as it arrives (or handed on to `take`) and given up once it passes `limit`. */
final class RangeLoad: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    struct Answer: Sendable {
        let status: Int
        let data: Data
        let over: Bool
        /* What `take` threw. */
        let refused: Error?
    }

    private let limit: Int
    private let lock = NSLock()
    private var status = 0
    private var data = Data()
    private var received = 0
    private var over = false
    private var refused: Error?
    private let take: (@Sendable (Data) throws -> Void)?
    private var continuation: CheckedContinuation<Answer, Error>?
    /*
     * An end that came before start() was waiting: a caller cancelled before it began, or a task
     * that completed first. Kept for start() to take, never dropped, or the caller waits forever.
     */
    private var early: Result<Answer, Error>?

    init(limit: Int, take: (@Sendable (Data) throws -> Void)? = nil) {
        self.limit = limit
        self.take = take
    }

    func start(_ task: URLSessionDataTask) async throws -> Answer {
        try await withCheckedThrowingContinuation { continuation in
            let ended = lock.withLock { () -> Result<Answer, Error>? in
                if let early { return early }
                self.continuation = continuation
                return nil
            }
            if let ended { continuation.resume(with: ended) } else { task.resume() }
        }
    }

    /* The caller was cancelled: before start() or after, it gets a CancellationError, once. */
    func cancel(_ task: URLSessionDataTask) {
        let waiting = lock.withLock { () -> CheckedContinuation<Answer, Error>? in
            defer { continuation = nil }
            if continuation == nil, early == nil { early = .failure(CancellationError()) }
            return continuation
        }
        task.cancel()
        waiting?.resume(throwing: CancellationError())
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping @Sendable (URLSession.ResponseDisposition) -> Void) {
        let expected = response.expectedContentLength
        let tooLong = lock.withLock { () -> Bool in
            status = (response as? HTTPURLResponse)?.statusCode ?? 0
            if expected > Int64(limit) { over = true }
            if !over, take == nil, expected > 0 { data.reserveCapacity(Int(expected)) }
            return over
        }
        completionHandler(tooLong ? .cancel : .allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive chunk: Data) {
        let ended = lock.withLock { () -> Bool in
            received += chunk.count
            if received > limit {
                over = true
                data = Data()
            } else if take == nil { data.append(chunk) }
            return over || refused != nil
        }
        if ended { return dataTask.cancel() }
        guard let take else { return }
        // Not under the lock: it writes to the disk, and a cancelled caller doesn't wait for that.
        do { try take(chunk) } catch {
            lock.withLock { refused = error }
            dataTask.cancel()
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        let (continuation, result) = lock.withLock { () -> (CheckedContinuation<Answer, Error>?, Result<Answer, Error>) in
            let answer = Answer(status: status, data: data, over: over, refused: refused)
            let result: Result<Answer, Error> = answer.over || refused != nil || error == nil ? .success(answer) : .failure(error!)
            let waiting = self.continuation
            self.continuation = nil
            if waiting == nil, early == nil { early = result }
            return (waiting, result)
        }
        continuation?.resume(with: result)
    }
}


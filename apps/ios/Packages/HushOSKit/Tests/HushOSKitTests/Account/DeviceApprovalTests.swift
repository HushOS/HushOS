import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

/*
 * Approve on another device as the second step (docs/two-step-design.md 12). What these hold:
 *
 * - the asking phone posts only its commitment, reveals nothing before another device opened the
 *   request, reveals once, and answers the step only with an approved request (`step-pending`
 *   keeps it waiting and is never an error);
 * - once approved, an answer the step never judged (no reply, a gateway's 5xx, the address's own
 *   429, `step-pending`) keeps the approval: the same request id goes again from one press, at a
 *   sign-in and in a form, and the other device is asked for nothing more; a refusal the step
 *   gave drops it;
 * - a phone with no device key commits to the very key it then registers with;
 * - the answering phone refuses a reveal that is not the commitment it saw before opening, and a
 *   scanned code for another request or commitment, signs only on the exact code, and ends the
 *   request (`wrong-code`) on anything else;
 * - its half of the code is its own: an open the server answers with another value, and a request
 *   already opened that this run holds no value for, are ended with nothing opened or signed;
 * - it shows at most ten prompts a day for each class of sign-in and five for changes, whatever the server lists;
 * - its list does not follow the settings route's 501, and holds nothing of a session that is gone;
 * - turning the method on asks only the device the person chose and never chooses one for them,
 *   sends nothing before one is, shows no code and no QR code and works none out, confirms nothing
 *   on the approval alone, sends the confirmation with the code as typed and checks none of it
 *   here (a well-formed wrong code is sent; the server's `device-code` drops that request and
 *   keeps the setup), does not close over a confirmation that is out, and removes every other
 *   device but that one; another session already turning it on is said on the first step;
 * - the answering phone signs such a request on a press, with nothing typed, never after a scan,
 *   with a code it draws itself: its digest is signed and posted, the code is sent nowhere and
 *   is not the one both devices derive, and a press after a lost reply sends the same one;
 *   no other request is approved untyped, and a sign-in's approval carries no digest;
 * - the prompt for a device of an account with no step yet says its name is its own word, and the
 *   day it was added;
 * - the answer sheet is held only by an approval or an ending that is out, never by its wait for
 *   the other device, and a cancel only closes it: the request stays open, whatever the sheet was doing;
 * - an approval that turns the method on, sent and not answered, keeps its sheet and its code when
 *   the request then leaves the list: the same approval goes again, and only the server's own
 *   answer shows the code or ends the request;
 * - a list that came back for a session since left is not counted in the next account's limit;
 * - `twoStepMethods` names `device`, the settings ask for it, and the settings' row says what is true.
 *
 * The server here is a small one in memory that does what the real one does with each route, and
 * can be made to lie where a test needs a server that lies.
 */

private let token = String(repeating: "t", count: 43)
private let account = "0f8fad5b-d9cb-469f-a165-70867728950e"

private func json(_ value: Any) -> String { String(decoding: try! JSONSerialization.data(withJSONObject: value), as: UTF8.self) }
private func random32() -> String { base64urlEncode(bytes: try! randomBytes(length: 32)) }

/* The approvals routes, in memory. */
private final class ApprovalServer: @unchecked Sendable {
    struct Call {
        let method: String
        let path: String
        let body: [String: Any]
        let stepToken: String?
    }

    private let lock = NSLock()
    private var all: [Call] = []
    let requestId = "7c9e6679-7425-40de-944b-e07fc1f90ae7"
    /* The account the server says the request is for. */
    var userId = account
    var purpose = "login"
    var klass = "unknown"
    var deviceName: String? = "Chrome on Windows"
    var stepToken: String?
    var tokenDigest: String?
    var commitment: String?
    var approverKey: String?
    var reveal: (key: String, nonce: String)?
    var state = "none"
    var ended = "refused"
    var signature: String?
    /* What an approval of a request that turns the method on carried beside its signature. */
    var codeDigest: String?
    var deniedFor: String?
    /* Takes the next approval and answers it with a gateway's page. */
    var loseApproveReply = false
    /* When the asking device was added to the account, as the server lists it; nil leaves the field out. */
    var addedAt: String?
    /* A server that lies to the answering phone: what it lists in place of what was posted. */
    var listedCommitment: String?
    var listedReveal: (key: String, nonce: String)?
    /* Takes the next reveal and answers it with a gateway's page. */
    var loseRevealReply = false
    /* The request moves on to this just before the next reveal lands: the reveal is refused as too late. */
    var movesOnAtReveal: String?
    /* Says `opened` however often it is asked, even after the reveal. */
    var staysOpened = false
    /* Other requests in the list, as `(id, class)`. */
    var others: [(String, String)] = []
    /* Whether the server knows the asking device (`false`), or the name is its own words; nil leaves the field out, as an older server does. */
    var selfNamed: Bool? = false
    /* The asking device named this phone to answer; nil leaves the field out. */
    var chosen: Bool? = false
    /* A server that answers an open with a value of its own choosing. */
    var echo: String?

    var calls: [Call] { lock.withLock { all } }
    func calls(_ suffix: String) -> [Call] { calls.filter { $0.path.hasSuffix(suffix) } }

    func wire(session: String? = "session-tag") -> ApprovalWire {
        ApprovalWire(session: session) { method, path, body, stepToken in
            let parsed = body.flatMap { try? JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any] } ?? [:]
            return self.lock.withLock {
                self.all.append(Call(method: method, path: path, body: parsed, stepToken: stepToken))
                let (status, text) = self.answer(method, path, parsed, stepToken)
                return ApprovalWire.Reply(status: status, text: text)
            }
        }
    }

    /* A request as an asking device made it, for the tests that only answer. */
    func asked(purpose: String = "login", key: String = random32(), nonce: String = random32()) -> (key: String, nonce: String) {
        self.purpose = purpose
        stepToken = token
        tokenDigest = stepTokenDigest(stepToken: token)
        commitment = try! deviceStepCommitment(purpose: purpose, tokenDigest: tokenDigest!, deviceSigningKey: key, nonce: nonce)
        state = "waiting"
        return (key, nonce)
    }

    private func entry(_ id: String, _ klass: String) -> [String: Any] {
        var device: [String: Any] = ["kind": "web", "name": deviceName as Any? ?? NSNull()]
        if let addedAt { device["addedAt"] = addedAt }
        var entry: [String: Any] = [
            "id": id, "purpose": purpose, "class": klass, "device": device,
            "createdAt": "2026-11-14T10:00:00.000Z", "expiresAt": "2026-11-14T10:05:00.000Z",
            "tokenDigest": tokenDigest ?? random32(), "commitment": (id == requestId ? listedCommitment ?? commitment : nil) ?? random32(),
        ]
        if let selfNamed { entry["selfNamed"] = selfNamed }
        if let chosen { entry["chosen"] = chosen }
        guard id == requestId else { return entry }
        if let approverKey { entry["approverKey"] = approverKey }
        if let shown = listedReveal ?? reveal { entry["reveal"] = ["deviceSigningKey": shown.key, "nonce": shown.nonce] }
        return entry
    }

    private func answer(_ method: String, _ path: String, _ body: [String: Any], _ header: String?) -> (Int, String) {
        let own = "/api/auth/approvals/\(requestId)"
        switch (method, path) {
        case ("POST", "/api/auth/approvals"):
            stepToken = body["stepToken"] as? String
            tokenDigest = stepToken.map { stepTokenDigest(stepToken: $0) }
            commitment = body["commitment"] as? String
            state = "waiting"
            return (200, json(["requestId": requestId, "userId": userId, "expiresAt": "2026-11-14T10:05:00.000Z"]))
        case ("GET", own):
            guard header == stepToken else { return (401, json(["message": "This sign-in timed out.", "code": "step-expired"])) }
            var status: [String: Any] = ["state": staysOpened && state == "revealed" ? "opened" : state]
            if let approverKey, state != "waiting", state != "ended" { status["approverKey"] = approverKey }
            if state == "ended" { status["ended"] = ended }
            return (200, json(status))
        case ("POST", own + "/reveal"):
            if let next = movesOnAtReveal {
                (movesOnAtReveal, state) = (nil, next)
                return (409, json(["message": "This request can’t be revealed now."]))
            }
            guard state == "opened", let key = body["deviceSigningKey"] as? String, let nonce = body["nonce"] as? String,
                  (try? deviceStepCommitment(purpose: purpose, tokenDigest: tokenDigest ?? "", deviceSigningKey: key, nonce: nonce)) == commitment
            else {
                state = "ended"
                return (400, json(["message": "That didn’t match the request.", "code": "device-mismatch"]))
            }
            reveal = (key, nonce)
            state = "revealed"
            if loseRevealReply {
                loseRevealReply = false
                return (502, "<html>Bad gateway</html>")
            }
            return (200, json(["revealed": true]))
        case ("GET", "/api/auth/approvals"):
            let live = ["waiting", "opened", "revealed"].contains(state)
            return (200, json(["userId": "someone-else", "approvals": (live ? [entry(requestId, klass)] : []) + others.map { entry($0.0, $0.1) }]))
        case ("POST", own + "/open"):
            guard state == "waiting" || state == "opened" || state == "revealed" else { return (404, json(["message": "This request is over.", "code": "approval-over"])) }
            approverKey = approverKey ?? body["ephemeralKey"] as? String
            if state == "waiting" { state = "opened" }
            return (200, json(["approverKey": echo ?? approverKey ?? ""]))
        case ("POST", own + "/approve"):
            // The same approval is taken twice (its reply may have been lost); another one for the same request is not.
            let digest = body["codeDigest"] as? String
            if state == "approved", digest != codeDigest || body["signature"] as? String != signature {
                return (404, json(["message": "This request is over.", "code": "approval-over"]))
            }
            signature = body["signature"] as? String
            codeDigest = digest
            state = "approved"
            if loseApproveReply {
                loseApproveReply = false
                return (502, "<html>Bad gateway</html>")
            }
            return (200, json(["approved": true]))
        case ("POST", own + "/deny"):
            deniedFor = body["reason"] as? String
            state = "ended"
            return (200, json(["ended": true]))
        default:
            return (404, json(["message": "Not found."]))
        }
    }

    /* The other device opens the request, as the server records it. */
    func open(with key: String = random32()) { lock.withLock { approverKey = key; state = "opened" } }
    func set(_ next: String, ended why: String = "refused") { lock.withLock { state = next; ended = why } }
    var current: String { lock.withLock { state } }
}

/* What a test collects from another task. */
private final class Seen<Value: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var all: [Value] = []
    func add(_ value: Value) { lock.withLock { all.append(value) } }
    var values: [Value] { lock.withLock { all } }
}

@Suite struct DeviceAskTests {
    private func begin(_ server: ApprovalServer, key: String = random32(), purpose: String = "login") async throws -> DeviceAsk {
        try await DeviceAsk.start(wire: server.wire(session: nil), stepToken: token, purpose: purpose, deviceSigningKey: key, name: "iPhone 16 Pro")
    }

    @Test func onlyTheCommitmentGoesOutUntilAnotherDeviceOpensTheRequestAndThenTheRevealGoesOnce() async throws {
        let server = ApprovalServer()
        let key = random32()
        let ask = try await begin(server, key: key)
        // The request itself: the token, the commitment and what the phone calls itself. Never the key or the nonce.
        let made = try #require(server.calls.first)
        #expect(made.method == "POST" && made.path == "/api/auth/approvals")
        #expect(Set(made.body.keys) == ["stepToken", "commitment", "kind", "name"])
        #expect(made.body["stepToken"] as? String == token)
        #expect(made.body["kind"] as? String == "ios")
        #expect(!json(made.body).contains(key))
        // Nobody has opened it: looked at as often as you like, nothing is revealed and there is no code.
        for _ in 0 ..< 3 { #expect(try await ask.poll() == .waiting) }
        #expect(server.calls("/reveal").isEmpty)
        // Each look carries the token in its header, never in the address.
        #expect(server.calls.filter { $0.method == "GET" }.allSatisfy { $0.stepToken == token && !$0.path.contains(token) })
        // Another device opens it with its own value: now, and only now, the key and the nonce go.
        let approver = random32()
        server.open(with: approver)
        let shown = try await ask.poll()
        let revealed = try #require(server.calls("/reveal").first)
        #expect(revealed.body["deviceSigningKey"] as? String == key)
        #expect(revealed.body["stepToken"] as? String == token)
        let nonce = try #require(revealed.body["nonce"] as? String)
        // What was revealed is what was committed to, and the code is the one the other device works out from it.
        let digest = stepTokenDigest(stepToken: token)
        #expect(try deviceStepCommitment(purpose: "login", tokenDigest: digest, deviceSigningKey: key, nonce: nonce) == made.body["commitment"] as? String)
        let step = DeviceStep(userId: account, requestId: server.requestId, purpose: "login", tokenDigest: digest, deviceSigningKey: key)
        #expect(shown == .code(try deviceStepCode(step: step, approverKey: approver, nonce: nonce)))
        // Looked at again, revealed or (a server slow to say so) still opened: never a second reveal.
        #expect(try await ask.poll() == shown)
        server.staysOpened = true
        for _ in 0 ..< 3 { #expect(try await ask.poll() == shown) }
        #expect(server.calls("/reveal").count == 1)
        // The QR code names this request and its commitment.
        #expect(approvalQrRead(text: try #require(ask.qr)) == ApprovalQr(requestId: server.requestId, commitment: try #require(made.body["commitment"] as? String)))
    }

    @Test func aRequestThatTurnsTheMethodOnShowsNoCodeAndNoQrCodeAndWorksNoneOut() async throws {
        let server = ApprovalServer()
        server.purpose = DeviceEnrolment.purpose
        let key = random32()
        let ask = try await DeviceAsk.start(
            wire: server.wire(), stepToken: token, purpose: DeviceEnrolment.purpose, deviceSigningKey: key, name: "iPhone 16 Pro", approver: "5b1c0d9e-8f7a-4c3b-9a2d-1e0f2a3b4c5d"
        )
        // Nothing for a camera: a scan is the approving device's own word, and that device is the one in doubt.
        #expect(ask.turnsOn && ask.qr == nil)
        var seen: [DeviceAsk.State] = [try await ask.poll()]
        server.open()
        // Opened, revealed (the reveal still goes, once), approved: at no point is there a code to show here.
        seen.append(try await ask.poll())
        seen.append(try await ask.poll())
        #expect(server.calls("/reveal").count == 1)
        #expect(server.current == "revealed")
        server.set("approved")
        seen.append(try await ask.poll())
        #expect(seen == [.waiting, .opened, .opened, .approved])
        // Nor one held unshown. This phone has every value the code both devices derive is made of; the code that
        // turns the method on is the approving device's own, and nothing worked out here may be taken for it.
        #expect(await ask.derived == nil)
        // A sign-in's request does work its code out: that one is shown here and typed on the other device.
        let signIn = ApprovalServer()
        let other = try await begin(signIn)
        signIn.open()
        guard case .code(let shown) = try await other.poll() else {
            Issue.record("A sign-in shows its code once the request is opened.")
            return
        }
        #expect(!other.turnsOn)
        #expect(await other.derived == shown)
    }

    @Test func aRequestThatNamesNoDeviceToTurnTheMethodOnIsRefusedInTheServersWords() async throws {
        // 409 `device-choice`: what the server says is what the sheet shows, and nothing else is taken away.
        let wire = ApprovalWire(session: "tag") { _, _, _, _ in
            ApprovalWire.Reply(status: 409, text: json(["message": "Choose which of your devices will approve.", "code": "device-choice"]))
        }
        var thrown: Error?
        do { _ = try await DeviceAsk.start(wire: wire, stepToken: token, purpose: DeviceEnrolment.purpose, deviceSigningKey: random32(), name: "iPhone") } catch { thrown = error }
        #expect(thrown as? StepError == .refused(.deviceChoice, "Choose which of your devices will approve."))
        #expect(ErrorWords.say(try #require(thrown)) == "Choose which of your devices will approve.")
        // Not the session's end, and not a reason to withdraw any way of answering a step.
        #expect(StepOutcome.left([.device, .totp], after: .deviceChoice, tried: .device) == [.device, .totp])
    }

    @Test func aRevealWhoseReplyWasLostIsNotSentAgainOnceTheServerSaysItHasIt() async throws {
        let server = ApprovalServer()
        let ask = try await begin(server)
        server.open()
        server.loseRevealReply = true
        // The server took the reveal and a gateway ate the answer: this look has no answer.
        await #expect(throws: (any Error).self) { _ = try await ask.poll() }
        #expect(server.calls("/reveal").count == 1)
        // The next look says `revealed`: the code is shown, and nothing is revealed twice.
        guard case .code = try await ask.poll() else {
            Issue.record("The code is shown once the server has the reveal.")
            return
        }
        #expect(server.calls("/reveal").count == 1)
    }

    @Test func aRevealThatCameTooLateIsAnsweredByWhereTheRequestStandsNow() async throws {
        for purpose in ["login", "device-approval"] {
            // The other device pressed Deny, or a newer request replaced this one, between the look and the reveal.
            for (ended, why) in [("refused", ApprovalEnded.refused), ("replaced", .replaced)] {
                let server = ApprovalServer()
                let ask = try await begin(server, purpose: purpose)
                server.open()
                (server.movesOnAtReveal, server.ended) = ("ended", ended)
                #expect(try await ask.poll() == .ended(why))
                #expect(server.calls("/reveal").count == 1)
            }
            // An earlier reveal, whose answer was lost, landed first: the server has it, and the request goes on.
            let server = ApprovalServer()
            let ask = try await begin(server, purpose: purpose)
            server.open()
            server.movesOnAtReveal = "revealed"
            switch try await ask.poll() {
            case .code: #expect(!approvalTurnsOn(purpose: purpose))
            case .opened: #expect(approvalTurnsOn(purpose: purpose))
            case let other: Issue.record("The request goes on: \(other)")
            }
            #expect(server.calls("/reveal").count == 1)
            // Still open by the server's own word, so nothing was shown to the other device: the refusal, and no code.
            let open = ApprovalServer()
            let refused = try await begin(open, purpose: purpose)
            open.open()
            open.movesOnAtReveal = "opened"
            await #expect(throws: StepError.refused(.other, "This request can’t be revealed now.")) { try await refused.poll() }
        }
    }

    @Test func theStepIsAnsweredOnlyOnceApprovedAndAPendingAnswerKeepsWaitingWithoutAnError() async throws {
        let server = ApprovalServer()
        let ask = try await begin(server)
        let states = Seen<DeviceAsk.State>()
        let answers = Seen<(StepAnswer, String)>()
        // The other device opens it after a few looks and approves after a few more.
        let other = Task {
            try await Task.sleep(for: .milliseconds(30))
            server.open()
            // It has the code to approve with only once this device revealed its half, however slow the machine is.
            for _ in 0 ..< 2000 where server.current == "opened" { try await Task.sleep(for: .milliseconds(5)) }
            try await Task.sleep(for: .milliseconds(30))
            server.set("approved")
        }
        let done = try await ask.answered(every: .milliseconds(5), shown: { states.add($0) }) { answer -> String in
            answers.add((answer, server.current))
            // The approval has not landed where the answer went, twice: 409 `step-pending`, counted nowhere.
            if answers.values.count < 3 { throw StepError.refused(.pending, "Waiting for your other device.") }
            return "signed in"
        }
        try await other.value
        #expect(done == "signed in")
        // Approved with the code this device revealed, once, never because the wait for it ran out.
        #expect(server.calls("/reveal").count == 1)
        // Never before the server said approved, whatever was on screen meanwhile.
        #expect(states.values.contains(.waiting))
        #expect(answers.values.count == 3)
        #expect(answers.values.allSatisfy { $0.1 == "approved" })
        // The same answer each time: this request, for this token.
        #expect(answers.values.allSatisfy { $0.0 == StepAnswer(token: token, proof: .device(requestId: server.requestId)) })
        #expect(states.values.last == .approved)
    }

    @Test func aRequestThatEndedAnswersNothingAndSaysWhy() async throws {
        for (why, read, words) in [
            ("refused", ApprovalEnded.refused, "Your other device didn’t approve this."),
            ("replaced", .replaced, "Another sign-in replaced this request."),
            ("over", .over, "This request timed out."),
        ] {
            let server = ApprovalServer()
            let ask = try await begin(server)
            server.open()
            server.set("ended", ended: why)
            let answers = Seen<StepAnswer>()
            let done = try await ask.answered(every: .milliseconds(5)) { answer -> Bool in
                answers.add(answer)
                return true
            }
            #expect(done == nil, "\(why)")
            #expect(answers.values.isEmpty, "\(why)")
            #expect(try await ask.poll() == .ended(read))
            #expect(StepWords.ended(read) == words)
        }
    }

    @Test func aRefusalToAskIsTheServersOwnWordsAndWithdrawsOnlyTheOtherDevice() async throws {
        let refusals: [(Int, String, StepRefusal)] = [(409, "device-unavailable", .deviceUnavailable), (409, "device-busy", .deviceBusy), (429, "device-limited", .deviceLimited)]
        for (status, code, refusal) in refusals {
            let wire = ApprovalWire { _, _, _, _ in ApprovalWire.Reply(status: status, text: json(["message": "Said by the server.", "code": code])) }
            var thrown: Error?
            do { _ = try await DeviceAsk.start(wire: wire, stepToken: token, purpose: "login", deviceSigningKey: random32(), name: "iPhone") } catch { thrown = error }
            #expect(thrown as? StepError == .refused(refusal, "Said by the server."), "\(code)")
            // On the step's screen: the server's words, the other device no longer offered, every other way still there.
            let outcome = StepOutcome.after(try #require(thrown), methods: [.device, .webauthn, .totp, .backup, .phrase], tried: .device)
            #expect(outcome == .again(message: "Said by the server.", field: false, methods: [.webauthn, .totp, .backup, .phrase]), "\(code)")
            // Inside a change, the same.
            var change = StepUp(purpose: .password)
            change.take(StepChallenge(token: token, methods: [.device, .totp, .backup], expiresAt: "2026-11-14T10:05:00.000Z", phrase: nil, keyRequest: nil, withheld: false, defaultUnavailable: false))
            #expect(change.failed(try #require(thrown)) == .again)
            #expect(change.methods == [.totp, .backup])
            #expect(change.problem == "Said by the server.")
        }
        // A step that is over is over: back to the password, as for any other way.
        let over = StepOutcome.after(StepError.refused(.expired, "This sign-in timed out."), methods: [.device, .totp], tried: .device)
        #expect(over == .over(message: "This sign-in timed out."))
    }

    @Test func aPendingAnswerIsNeverAWrongAnswerOnTheScreenOrInAForm() throws {
        // At sign-in: nothing is said, nothing is withdrawn, and the step is not over.
        var screen = SignInStep(challenge: step([.device, .totp, .backup]), passkeys: false)
        #expect(screen.shown == .device)
        let pending = StepError.refused(.pending, "Waiting for your other device.")
        #expect(screen.failed(pending, tried: .device, answer: nil) == nil)
        #expect(screen.notice == "" && screen.fieldError == "" && screen.lost == nil)
        #expect(screen.methods == [.device, .totp, .backup])
        // In a form: the approval it carried is no longer its answer, and the same step still stands.
        var change = StepUp(purpose: .delete)
        change.take(step([.device, .totp]))
        change.approved(ApprovedRequest(token: token, requestId: "7c9e6679-7425-40de-944b-e07fc1f90ae7"))
        #expect(change.deviceApproved)
        #expect(change.failed(pending) == .again)
        #expect(!change.deviceApproved)
        #expect(change.problem == "")
        #expect(change.methods == [.device, .totp])
    }

    @Test func atSignInAnApprovalTheStepNeverJudgedIsKeptAndTheSameAnswerGoesAgain() {
        let answer = StepAnswer(token: token, proof: .device(requestId: "7c9e6679-7425-40de-944b-e07fc1f90ae7"))
        let tooMany = "Too many requests. Try again in a moment."
        // No reply; a 5xx from something in the way (read as lost); the address's own 429; an approval that had not landed.
        let failures: [(Error, String)] = [
            (AuthError.message(AuthError.unreachable), AuthError.unreachable),
            (StepError.lost(StepWords.lostStep), StepWords.lostStep),
            (StepError.refused(.busy, tooMany), tooMany),
            (StepError.refused(.pending, "Waiting for your other device."), ""),
        ]
        for (failure, words) in failures {
            var screen = SignInStep(challenge: step([.device, .totp, .backup]), passkeys: false)
            // Nothing approved yet: the button asks the other device.
            #expect(!screen.sendsAgain, "\(failure)")
            screen.approved(answer)
            // Twice over: a second hiccup costs the approval no more than the first.
            for _ in 1 ... 2 {
                #expect(screen.failed(failure, tried: .device, answer: answer) == nil, "\(failure)")
                #expect(screen.notice == words, "\(failure)")
                #expect(screen.fieldError == "", "\(failure)")
                #expect(screen.methods == [.device, .totp, .backup], "\(failure)")
                // Still this request, and the button sends it: the other device is not asked for another.
                #expect(screen.deviceApproved && screen.sendsAgain, "\(failure)")
                #expect(screen.press() == .ready(answer), "\(failure)")
            }
            // Another way looked at and left again: the approval is still there to send.
            screen.choose(.totp)
            #expect(!screen.sendsAgain, "\(failure)")
            screen.choose(.device)
            #expect(screen.sendsAgain, "\(failure)")
            #expect(screen.press() == .ready(answer), "\(failure)")
        }
    }

    @Test func atSignInAnApprovalTheStepRefusedIsGoneAndOnlyAnApprovalIsEverKept() {
        let answer = StepAnswer(token: token, proof: .device(requestId: "7c9e6679-7425-40de-944b-e07fc1f90ae7"))
        let all: [StepMethod] = [.device, .totp, .backup]
        let refusals: [(StepRefusal, [StepMethod])] = [
            (.wrong, all), (.approvalOver, all), (.approvalRefused, all), (.approvalTaken, all), (.deviceMismatch, all),
            (.unavailable, [.totp, .backup]), (.deviceUnavailable, [.totp, .backup]),
        ]
        for (refusal, left) in refusals {
            var screen = SignInStep(challenge: step(all), passkeys: false)
            screen.approved(answer)
            #expect(screen.failed(StepError.refused(refusal, "Said by the server."), tried: .device, answer: answer) == nil, "\(refusal)")
            #expect(screen.notice + screen.fieldError == "Said by the server.", "\(refusal)")
            #expect(screen.methods == left, "\(refusal)")
            // That approval is not offered to the step again: the other device is asked afresh, or another way used.
            #expect(!screen.deviceApproved && !screen.sendsAgain, "\(refusal)")
            if screen.shown == .device { #expect(screen.press() == nil, "\(refusal)") }
        }
        // A step that is over takes the approval with it.
        var over = SignInStep(challenge: step(all), passkeys: false)
        over.approved(answer)
        #expect(over.failed(StepError.refused(.expired, "This sign-in timed out."), tried: .device, answer: answer) == "This sign-in timed out.")
        #expect(!over.deviceApproved)
        // Nothing was approved: a request that failed while it was still waited on leaves nothing to send, whatever failed.
        let unasked: [Error] = [StepError.refused(.busy, "Too many requests."), AuthError.message(AuthError.unreachable)]
        for failure in unasked {
            var waiting = SignInStep(challenge: step(all), passkeys: false)
            #expect(waiting.failed(failure, tried: .device, answer: nil) == nil)
            #expect(!waiting.sendsAgain && waiting.press() == nil)
        }
        // An approval for another step's token is not this step's answer.
        var other = SignInStep(challenge: step(all), passkeys: false)
        other.approved(StepAnswer(token: String(repeating: "x", count: 43), proof: .device(requestId: "7c9e6679-7425-40de-944b-e07fc1f90ae7")))
        #expect(!other.deviceApproved && !other.sendsAgain)
        // Asking the other device again lets a held approval go: the new request is the step's answer, or nothing is.
        var again = SignInStep(challenge: step(all), passkeys: false)
        again.approved(answer)
        _ = again.failed(AuthError.message(AuthError.unreachable), tried: .device, answer: answer)
        again.asking()
        #expect(!again.deviceApproved && !again.sendsAgain && again.notice == "")
    }

    @Test func inAFormAnApprovalOutlivesAChangeThatGotNoVerdictAndGoesWithARefusalTheStepGave() throws {
        let requestId = "7c9e6679-7425-40de-944b-e07fc1f90ae7"
        func approved() -> StepUp {
            var change = StepUp(purpose: .password)
            change.take(step([.device, .totp, .backup]))
            change.approved(ApprovedRequest(token: token, requestId: requestId))
            return change
        }
        // No reply, a lost one (a 5xx), the address's own 429 as the route says it: none is the step's, and the form's button sends the same request.
        let notTheSteps: [Error] = [AuthError.message(AuthError.unreachable), StepError.lost(StepWords.lostChange), AuthError.message("Too many requests. Try again in a moment.")]
        for failure in notTheSteps {
            var change = approved()
            #expect(change.failed(failure) == .notStep, "\(failure)")
            #expect(change.deviceApproved, "\(failure)")
            #expect(try change.prove() == .ready(StepAnswer(token: token, proof: .device(requestId: requestId))), "\(failure)")
        }
        // The step's own refusal of what the change carried: that approval is gone, and there is nothing to send until another is given.
        for refusal in [StepRefusal.wrong, .approvalOver, .approvalRefused, .unavailable, .deviceUnavailable] {
            var change = approved()
            #expect(change.failed(StepError.refused(refusal, "Said by the server.")) == .again, "\(refusal)")
            #expect(!change.deviceApproved, "\(refusal)")
            #expect(change.problem == "Said by the server.", "\(refusal)")
            if change.shown == .device { #expect(throws: StepUp.Unready.self, "\(refusal)") { _ = try change.prove() } }
        }
    }

    @Test func aChangeCarriesOnlyARequestApprovedForItsOwnStep() throws {
        var change = StepUp(purpose: .password)
        change.take(step([.device, .totp, .backup]))
        // Nothing approved yet: there is nothing to send.
        #expect(throws: StepUp.Unready.self) { _ = try change.prove() }
        // An approval for another token is not taken.
        change.approved(ApprovedRequest(token: String(repeating: "x", count: 43), requestId: "7c9e6679-7425-40de-944b-e07fc1f90ae7"))
        #expect(!change.deviceApproved)
        change.approved(ApprovedRequest(token: token, requestId: "7c9e6679-7425-40de-944b-e07fc1f90ae7"))
        let sending = try #require(try change.prove())
        #expect(sending == .ready(StepAnswer(token: token, proof: .device(requestId: "7c9e6679-7425-40de-944b-e07fc1f90ae7"))))
        // The JSON the routes take.
        guard case .ready(let answer) = sending else { return }
        #expect((try answer.json()["proof"] as? [String: String]) == ["kind": "device", "requestId": "7c9e6679-7425-40de-944b-e07fc1f90ae7"])
        // A new step (the old one ran out) keeps what was typed and drops the approval: it was for the token before.
        change.draft.totp = "123456"
        var next = step([.device, .totp, .backup])
        next.token = String(repeating: "n", count: 43)
        change.take(next, keep: true)
        #expect(change.draft.totp == "123456")
        #expect(!change.deviceApproved)
        #expect(throws: StepUp.Unready.self) { _ = try change.prove() }
    }

    @Test func anotherDeviceIsOfferedOnlyToAPhoneWithAKeyToAskItWith() {
        let listed = step([.device, .totp, .backup])
        #expect(SignInStep(challenge: listed, passkeys: false, device: true).shown == .device)
        let without = SignInStep(challenge: listed, passkeys: false, device: false)
        #expect(without.methods == [.totp, .backup])
        // The usual way was first and is not on offer: said, with no reason.
        #expect(without.note == "Your usual way isn’t available for this sign-in.")
        var change = StepUp(purpose: .twoStep)
        change.take(listed, device: false)
        #expect(change.methods == [.totp, .backup])
    }

    @Test func aPhoneWithNoDeviceKeyCommitsToTheKeyItThenRegistersWith() async throws {
        // No key was proved at sign-in: one is made now, before there is a session.
        let asking = try #require(StepDeviceKey.forSignIn(proved: nil))
        let made = try #require(asking.made)
        let pending = PendingSignIn(origin: "https://step.test", email: "maya@example.org", challenge: step([.device, .totp]), exportKey: Data(repeating: 1, count: 64), deviceKey: asking)
        let server = ApprovalServer()
        let ask = try await begin(server, key: try #require(pending.deviceKey).publicKey)
        server.open()
        _ = try await ask.poll()
        let revealed = try #require(server.calls("/reveal").first?.body["deviceSigningKey"] as? String)
        // The server took the reveal: it was the commitment's key.
        #expect(server.current == "revealed")
        // Signed in: the phone describes itself with that very key, and keeps its seed.
        let registered = Seen<String>()
        let stored = Seen<SharedKeychain.DeviceIdentity>()
        try await Auth.registerDevice(
            if: SessionDevice(id: "d", registered: false), userId: account, email: "maya@example.org", made: pending.deviceKey?.made, name: "iPhone 16 Pro",
            register: { _, key in registered.add(key); return "5b1c0d9e-8f7a-4c3b-9a2d-1e0f2a3b4c5d" }, store: { stored.add($0) }
        )
        #expect(registered.values == [revealed])
        let kept = try #require(stored.values.first)
        #expect(kept.seed == base64urlEncode(bytes: made.seed))
        #expect(base64urlEncode(bytes: try deviceSigningPublicKey(seed: try base64urlDecode(value: kept.seed))) == revealed)
        #expect(kept.deviceId == "5b1c0d9e-8f7a-4c3b-9a2d-1e0f2a3b4c5d")
        // A phone the account knows asks with the key it proved, and makes none.
        let own = try deviceSigningCreate()
        let identity = SharedKeychain.DeviceIdentity(userId: account, emailHash: deviceEmailHash(email: "maya@example.org"), deviceId: "d", seed: base64urlEncode(bytes: own.seed))
        let known = try #require(StepDeviceKey.forSignIn(proved: identity))
        #expect(known.publicKey == base64urlEncode(bytes: own.publicKey))
        #expect(known.made == nil)
        // And a device that already described itself registers nothing.
        try await Auth.registerDevice(
            if: SessionDevice(id: "d", registered: true), userId: account, email: "maya@example.org", made: nil, name: "iPhone",
            register: { _, key in registered.add(key); return "x" }, store: { stored.add($0) }
        )
        #expect(registered.values.count == 1)
    }

    @Test func thisPhonesOwnKeyIsOnlyEverTheSignedInAccounts() throws {
        let own = try deviceSigningCreate()
        let identity = SharedKeychain.DeviceIdentity(userId: account.uppercased(), emailHash: "h", deviceId: "d", seed: base64urlEncode(bytes: own.seed))
        let session = SharedKeychain.Session(origin: "https://step.test", token: "s", userId: account)
        #expect(DeviceApprovals.identity(for: session, stored: identity) == identity)
        #expect(DeviceApprovals.identity(for: nil, stored: identity) == nil)
        #expect(DeviceApprovals.identity(for: session, stored: nil) == nil)
        // Another account signed in on the phone: the key kept for the last one asks and approves nothing.
        let other = SharedKeychain.Session(origin: "https://step.test", token: "s", userId: "7c9e6679-7425-40de-944b-e07fc1f90ae7")
        #expect(DeviceApprovals.identity(for: other, stored: identity) == nil)
    }

    @Test func aSignInAlwaysNamesAnotherDeviceBesideWhateverElseThisPhoneCanAnswer() {
        #expect(Auth.namedAtSignIn(origin: "https://hushos.com", linkHost: "hushos.com") == ["webauthn", "device"])
        // A self-hosted server, and the extensions (no link host): no key, and still another device.
        #expect(Auth.namedAtSignIn(origin: "https://drive.example.org", linkHost: "hushos.com") == ["device"])
        #expect(Auth.namedAtSignIn(origin: "https://hushos.com", linkHost: nil) == ["device"])
        // An app with no screen to ask another device from names nothing it can't do: codes and the phrase need no name.
        #expect(Auth.namedAtSignIn(origin: "https://hushos.com", linkHost: nil, asksDevice: false).isEmpty)
    }
}

private func step(_ methods: [StepMethod]) -> StepChallenge {
    StepChallenge(token: token, methods: methods, expiresAt: "2026-11-14T10:05:00.000Z", phrase: nil, keyRequest: nil, withheld: false, defaultUnavailable: false)
}

/* A code as people type it: spaces around it, a hyphen, a capital ("47 river" as " 47-River "). */
private func loosely(_ code: String) -> String {
    let parts = code.split(separator: " ")
    return " \(parts[0])-\(parts[1].prefix(1).uppercased())\(parts[1].dropFirst()) "
}

/* Another code: the same word under other digits. */
private func wrong(_ code: String) -> String {
    let parts = code.split(separator: " ")
    return "\(parts[0] == "00" ? "01" : "00") \(parts[1])"
}

/* Waits for what another task is about to do. */
@MainActor private func until(_ what: String, _ met: @MainActor () -> Bool) async throws {
    for _ in 0 ..< 1500 where !met() { try await Task.sleep(for: .milliseconds(2)) }
    #expect(met(), "\(what)")
}

@Suite struct ApprovalAnsweringTests {
    /* The answering phone: its own account id and device key, and the request as first listed. */
    private struct Phone {
        let key: DeviceSigningKey
        let flow: ApprovalAnswering
    }

    /* `memory`: what this run of the app opened. A new one is an app that opened nothing yet. */
    private func answering(_ server: ApprovalServer, memory: ApprovalMemory = ApprovalMemory(), key: DeviceSigningKey? = nil) async throws -> Phone {
        let key = try key ?? deviceSigningCreate()
        let listed = try await DeviceApprovals.listed(wire: server.wire())
        let prompt = try #require(listed.first { $0.id == server.requestId })
        return Phone(key: key, flow: ApprovalAnswering(prompt: prompt, wire: server.wire(), userId: account, seed: key.seed, memory: memory))
    }

    /* The asking device reveals, as the real server records it. */
    private func reveal(_ server: ApprovalServer, _ asked: (key: String, nonce: String)) {
        server.reveal = asked
        server.set("revealed")
    }

    private func signedStep(_ server: ApprovalServer, _ asked: (key: String, nonce: String), userId: String = account) -> DeviceStep {
        DeviceStep(userId: userId, requestId: server.requestId, purpose: server.purpose, tokenDigest: server.tokenDigest ?? "", deviceSigningKey: asked.key)
    }

    @Test func aRevealThatIsNotTheCommitmentSeenBeforeOpeningEndsTheRequestAndNothingIsSigned() async throws {
        // A server that swaps the request under the phone once it has opened it: another key and nonce, with a
        // commitment to match, all consistent with each other and none of it what the phone first saw.
        let server = ApprovalServer()
        _ = server.asked()
        let phone = try await answering(server)
        try await phone.flow.open()
        let digest = try #require(server.tokenDigest)
        let swapped = (key: random32(), nonce: random32())
        server.listedCommitment = try deviceStepCommitment(purpose: "login", tokenDigest: digest, deviceSigningKey: swapped.key, nonce: swapped.nonce)
        server.listedReveal = swapped
        await #expect(throws: ApprovalProblem.mismatch) { _ = try await phone.flow.revealed() }
        #expect(server.deniedFor == "mismatch")
        // Whatever is typed afterwards, nothing is signed for this request.
        await #expect(throws: (any Error).self) { try await phone.flow.approve(typed: "47 river") }
        #expect(server.calls("/approve").isEmpty)
        #expect(server.signature == nil)
        #expect(ApprovalProblem.mismatch.errorDescription == "The other device didn’t match its request, so nothing was approved.")
    }

    @Test func aRevealOfAnotherKeyUnderTheSameCommitmentIsRefusedToo() async throws {
        let server = ApprovalServer()
        let asked = server.asked()
        let phone = try await answering(server)
        try await phone.flow.open()
        // The nonce that was committed to, with a key that was not.
        server.listedReveal = (random32(), asked.nonce)
        await #expect(throws: ApprovalProblem.mismatch) { try await phone.flow.awaitReveal(every: .milliseconds(5)) }
        #expect(server.deniedFor == "mismatch")
        #expect(server.calls("/approve").isEmpty)
    }

    @Test func nothingIsLookedForUntilThisPhoneOpenedTheRequestAndTheRevealIsWaitedFor() async throws {
        let server = ApprovalServer()
        let asked = server.asked()
        let phone = try await answering(server)
        #expect(try await phone.flow.revealed() == false)
        try await phone.flow.open()
        // Opened with 32 bytes of this phone's own; the asking device has not revealed yet.
        let own = try #require(server.calls("/open").first?.body["ephemeralKey"] as? String)
        #expect(try base64urlDecode(value: own).count == 32)
        #expect(try await phone.flow.revealed() == false)
        reveal(server, asked)
        #expect(try await phone.flow.revealed())
    }

    @Test func anOpenTheServerAnswersWithAnotherValueEndsTheRequestAndNothingIsSigned() async throws {
        // The reply to `open` echoes the value the request was opened with. A server that answers another chose this
        // phone's half of the code itself, after it had seen the commitment, and could have chosen it to steer the code.
        let server = ApprovalServer()
        let asked = server.asked()
        let memory = ApprovalMemory()
        let phone = try await answering(server, memory: memory)
        let forced = random32()
        server.echo = forced
        await #expect(throws: ApprovalProblem.changed) { try await phone.flow.open() }
        #expect(server.deniedFor == "mismatch")
        // The value was this phone's own, and the server's was never taken in its place.
        let sent = try #require(server.calls("/open").first?.body["ephemeralKey"] as? String)
        #expect(sent != forced)
        #expect(memory.held(server.requestId) == nil)
        // The other device reveals honestly; this request is over here all the same: nothing is looked for or signed.
        reveal(server, asked)
        await #expect(throws: ApprovalProblem.changed) { _ = try await phone.flow.revealed() }
        let code = try deviceStepCode(step: signedStep(server, asked), approverKey: forced, nonce: asked.nonce)
        await #expect(throws: ApprovalProblem.changed) { try await phone.flow.approve(typed: code) }
        #expect(server.calls("/approve").isEmpty)
        #expect(server.signature == nil)
        #expect(ApprovalProblem.changed.errorDescription == "The approval didn’t match, so nothing was approved. Ask again on the other device.")
    }

    @Test func aRequestAlreadyOpenedThatThisRunHoldsNoValueForIsEndedWithoutOpeningIt() async throws {
        // The list says this phone opened the request, with a value. The app was restarted since, or the server made
        // the value up: either way it is not one this run made, and it is not adopted.
        for scanned in [false, true] {
            let server = ApprovalServer()
            let asked = server.asked()
            let listedValue = random32()
            server.open(with: listedValue)
            let phone = try await answering(server)
            if scanned {
                let code = try approvalQr(requestId: server.requestId, commitment: try #require(server.commitment))
                await #expect(throws: ApprovalProblem.restarted) { _ = try await phone.flow.open(scanned: code) }
            } else {
                await #expect(throws: ApprovalProblem.restarted) { try await phone.flow.open() }
            }
            #expect(server.calls("/open").isEmpty, "scanned: \(scanned)")
            #expect(server.deniedFor == "mismatch", "scanned: \(scanned)")
            // Even with the right code for the listed value, nothing is signed.
            server.listedReveal = asked
            let code = try deviceStepCode(step: signedStep(server, asked), approverKey: listedValue, nonce: asked.nonce)
            await #expect(throws: ApprovalProblem.restarted) { try await phone.flow.approve(typed: code) }
            #expect(server.calls("/approve").isEmpty, "scanned: \(scanned)")
        }
        #expect(ApprovalProblem.restarted.errorDescription == "This request ended. Ask again on the other device.")
    }

    @Test func openingAgainInTheSameRunSendsTheSameValueAndKeepsTheCommitmentSeenBeforeTheFirst() async throws {
        let server = ApprovalServer()
        let asked = server.asked()
        let memory = ApprovalMemory()
        let key = try deviceSigningCreate()
        let first = try await answering(server, memory: memory, key: key)
        try await first.flow.open()
        let own = try #require(server.calls("/open").first?.body["ephemeralKey"] as? String)
        // The sheet was closed and the request is answered afresh from the list as it reads now: opened, by this
        // phone. The same run holds its value, and sends that one again.
        let again = try await answering(server, memory: memory, key: key)
        try await again.flow.open()
        #expect(server.calls("/open").count == 2)
        #expect(server.calls("/open").last?.body["ephemeralKey"] as? String == own)
        // The honest reveal is checked against the commitment seen before the first open, and the code is this phone's own value's.
        reveal(server, asked)
        #expect(try await again.flow.revealed())
        try await again.flow.approve(typed: try deviceStepCode(step: signedStep(server, asked), approverKey: own, nonce: asked.nonce))
        #expect(deviceStepVerify(publicKey: key.publicKey, step: signedStep(server, asked), signature: try base64urlDecode(value: try #require(server.signature))))

        // A server that swaps the request once this phone has opened it: another commitment in the list, and a reveal
        // that matches it. A phone that took the listed commitment on reopening would find nothing wrong.
        let lying = ApprovalServer()
        _ = lying.asked()
        let kept = ApprovalMemory()
        let before = try await answering(lying, memory: kept)
        try await before.flow.open()
        let mine = try #require(lying.calls("/open").first?.body["ephemeralKey"] as? String)
        let swapped = (key: random32(), nonce: random32())
        lying.listedCommitment = try deviceStepCommitment(purpose: "login", tokenDigest: try #require(lying.tokenDigest), deviceSigningKey: swapped.key, nonce: swapped.nonce)
        lying.listedReveal = swapped
        let after = try await answering(lying, memory: kept)
        try await after.flow.open()
        #expect(lying.calls("/open").last?.body["ephemeralKey"] as? String == mine)
        await #expect(throws: ApprovalProblem.mismatch) { _ = try await after.flow.revealed() }
        #expect(lying.deniedFor == "mismatch")
        #expect(lying.calls("/approve").isEmpty)
    }

    @Test func aNameTheServerDoesNotVouchForIsSaidAsTheAskingDevicesOwnWords() async throws {
        // A stranger with the password can call their browser anything, the owner's laptop included.
        func asks(selfNamed: Bool?) async throws -> String {
            let server = ApprovalServer()
            server.deviceName = "Maya’s Laptop"
            server.selfNamed = selfNamed
            _ = server.asked()
            return try await answering(server).flow.asks
        }
        #expect(try await asks(selfNamed: true) == "Sign-in on a new device calling itself “Maya’s Laptop”")
        // Only the server's plain word that it knows the device shows the bare name; a reply that does not say is not one.
        #expect(try await asks(selfNamed: false) == "Sign-in on Maya’s Laptop")
        #expect(try await asks(selfNamed: nil) == "Sign-in on a new device calling itself “Maya’s Laptop”")
    }

    @Test func aDeviceOfAnAccountWithNoStepYetIsSaidInItsOwnWordsWithTheDayItWasAdded() async throws {
        // With no second step, a device of the account is whoever signed in with the password and named itself: the
        // server marks the name as the device's own word, and says when the device was added.
        func listed(addedAt: String?, selfNamed: Bool = true) async throws -> ApprovalPrompt {
            let server = ApprovalServer()
            server.deviceName = "Maya’s Laptop"
            server.selfNamed = selfNamed
            server.addedAt = addedAt
            _ = server.asked(purpose: DeviceEnrolment.purpose)
            return try #require(try await DeviceApprovals.listed(wire: server.wire()).first)
        }
        var utc = Calendar(identifier: .gregorian)
        utc.timeZone = try #require(TimeZone(identifier: "UTC"))
        let now = try #require(parseDate("2026-11-16T12:00:00.000Z"))
        let recent = try await listed(addedAt: "2026-11-14T09:00:00.000Z")
        #expect(recent.deviceAddedAt == "2026-11-14T09:00:00.000Z")
        #expect(recent.asks(now: now, calendar: utc) == "Turn on Approve on another device on a device calling itself “Maya’s Laptop”, added 14 Nov")
        // The day is this phone's own: the same instant is the next day east of it.
        var auckland = utc
        auckland.timeZone = try #require(TimeZone(identifier: "Pacific/Auckland"))
        #expect(try await listed(addedAt: "2026-11-14T12:00:00.000Z").asks(now: now, calendar: auckland).hasSuffix("added 15 Nov"))
        // Another year is said: a device added a year ago to the day is not one added this week.
        #expect(try await listed(addedAt: "2025-11-14T09:00:00.000Z").asks(now: now, calendar: utc).hasSuffix("“Maya’s Laptop”, added 14 Nov 2025"))
        // No day, or what is no instant: a new device calling itself that, and never a made-up date.
        let unsaid = "Turn on Approve on another device on a new device calling itself “Maya’s Laptop”"
        #expect(try await listed(addedAt: nil).asks(now: now, calendar: utc) == unsaid)
        #expect(try await listed(addedAt: "yesterday").asks(now: now, calendar: utc) == unsaid)
        var bad = recent
        bad.deviceAddedAt = "2026-11-14"
        #expect(bad.addedDay(now: now, calendar: utc) == nil && bad.asks(now: now, calendar: utc) == unsaid)
        // A name the server vouches for is never said with a date.
        #expect(try await listed(addedAt: "2026-11-14T09:00:00.000Z", selfNamed: false).asks(now: now, calendar: utc) == "Turn on Approve on another device on Maya’s Laptop")
        // The answer sheet's title is the same words, from the request as first listed.
        let server = ApprovalServer()
        server.deviceName = "Maya’s Laptop"
        server.selfNamed = true
        server.addedAt = "2026-11-14T12:00:00.000Z"
        _ = server.asked(purpose: DeviceEnrolment.purpose)
        let flow = try await answering(server).flow
        #expect(flow.asks.hasPrefix("Turn on Approve on another device on a device calling itself “Maya’s Laptop”, added 1"))
        // The sheet shows it in parts: the device's own word is under Calls itself, never under Device.
        #expect(flow.details.what == "Turn on Approve on another device")
        #expect(flow.details.rows.map(\.label) == ["Calls itself"])
        #expect(flow.details.rows.first?.value.hasPrefix("“Maya’s Laptop”, added 1") == true)
    }

    @Test func aRequestThatNamedThisPhoneSaysSoUnderItsTitle() async throws {
        func line(chosen: Bool?) async throws -> String? {
            let server = ApprovalServer()
            server.chosen = chosen
            _ = server.asked(purpose: "device-approval")
            return try await answering(server).flow.chosenLine
        }
        #expect(try await line(chosen: true) == "The other device asked for this device to approve.")
        #expect(try await line(chosen: false) == nil)
        #expect(try await line(chosen: nil) == nil)
    }

    @Test func aScannedCodeForAnotherRequestOrAnotherCommitmentEndsThisOneUnopened() async throws {
        let stranger = "0b8f6f0e-6a53-4f0e-9d3b-2f1f5b2c7a11"
        for wrong in ["request", "commitment"] {
            let server = ApprovalServer()
            _ = server.asked()
            let phone = try await answering(server)
            let commitment = try #require(server.commitment)
            let scanned = wrong == "request" ? try approvalQr(requestId: stranger, commitment: commitment) : try approvalQr(requestId: server.requestId, commitment: random32())
            await #expect(throws: ApprovalProblem.mismatch, "\(wrong)") { _ = try await phone.flow.open(scanned: scanned) }
            #expect(server.calls("/open").isEmpty, "\(wrong)")
            #expect(server.deniedFor == "mismatch", "\(wrong)")
            #expect(await phone.flow.scanned == false, "\(wrong)")
        }
        // Something else in view (another QR code, a web address): passed over, and nothing is ended.
        let server = ApprovalServer()
        _ = server.asked()
        let phone = try await answering(server)
        for other in ["https://hushos.com", "hushos-approve:", "hushos-approve:AAAA", ""] {
            #expect(try await phone.flow.open(scanned: other) == false, "\(other)")
        }
        #expect(server.calls.filter { $0.method == "POST" }.isEmpty)
        #expect(server.current == "waiting")
    }

    @Test func afterAScanOfThisVeryRequestTheApprovalIsSignedWithNothingTyped() async throws {
        let server = ApprovalServer()
        let asked = server.asked(purpose: "password")
        let phone = try await answering(server)
        #expect(phone.flow.asks == "Change your password on Chrome on Windows")
        let scanned = try approvalQr(requestId: server.requestId, commitment: try #require(server.commitment))
        #expect(try await phone.flow.open(scanned: " \(scanned)\n"))
        #expect(server.calls("/open").count == 1)
        reveal(server, asked)
        try await phone.flow.awaitReveal(every: .milliseconds(5))
        try await phone.flow.approve(typed: nil)
        let signature = try base64urlDecode(value: try #require(server.signature))
        #expect(deviceStepVerify(publicKey: phone.key.publicKey, step: signedStep(server, asked), signature: signature))
        // For this purpose, and no other.
        var login = signedStep(server, asked)
        login.purpose = "login"
        #expect(!deviceStepVerify(publicKey: phone.key.publicKey, step: login, signature: signature))
    }

    @Test func onlyTheExactCodeIsSignedAndAnythingElseEndsTheRequest() async throws {
        let wrongs: [String?] = ["00 abandon", "river", "", nil]
        for typed in wrongs {
            let server = ApprovalServer()
            let asked = server.asked()
            let phone = try await answering(server)
            try await phone.flow.open()
            reveal(server, asked)
            #expect(try await phone.flow.revealed())
            let code = try deviceStepCode(step: signedStep(server, asked), approverKey: try #require(server.approverKey), nonce: asked.nonce)
            // "00 abandon" could be the code one time in two hundred thousand: then this round proves nothing, and is skipped.
            if typed == code { continue }
            await #expect(throws: ApprovalProblem.wrongCode, "\(typed ?? "nothing")") { try await phone.flow.approve(typed: typed) }
            #expect(server.deniedFor == "wrong-code", "\(typed ?? "nothing")")
            #expect(server.calls("/approve").isEmpty, "\(typed ?? "nothing")")
        }
        #expect(ApprovalProblem.wrongCode.errorDescription == "That code didn’t match, so nothing was approved.")
        // The code itself, typed as people type (capitals, a hyphen, spaces around it): approved.
        let server = ApprovalServer()
        let asked = server.asked()
        let phone = try await answering(server)
        try await phone.flow.open()
        reveal(server, asked)
        try await phone.flow.awaitReveal(every: .milliseconds(5))
        let code = try deviceStepCode(step: signedStep(server, asked), approverKey: try #require(server.approverKey), nonce: asked.nonce)
        let parts = code.split(separator: " ")
        try await phone.flow.approve(typed: "  \(parts[0])-\(parts[1].uppercased()) ")
        #expect(server.deniedFor == nil)
        let signature = try base64urlDecode(value: try #require(server.signature))
        // Signed with this phone's key, over this phone's own account id: never the one the list reply carries.
        #expect(deviceStepVerify(publicKey: phone.key.publicKey, step: signedStep(server, asked), signature: signature))
        #expect(!deviceStepVerify(publicKey: phone.key.publicKey, step: signedStep(server, asked, userId: "7c9e6679-7425-40de-944b-e07fc1f90ae8"), signature: signature))
    }

    @Test func aRequestThatTurnsTheMethodOnIsSignedOnAPressWithACodeThisPhoneDrawsAndSendsNowhere() async throws {
        // Both halves against one server, a few times over: the code this phone shows could be the derived one by
        // chance once in 204,800, and never three times running.
        var derivedToo = 0
        for _ in 0 ..< 3 {
            let server = ApprovalServer()
            server.purpose = DeviceEnrolment.purpose
            let asking = try deviceSigningCreate()
            let key = base64urlEncode(bytes: asking.publicKey)
            let ask = try await DeviceAsk.start(
                wire: server.wire(), stepToken: token, purpose: DeviceEnrolment.purpose, deviceSigningKey: key, name: "iPhone 16 Pro", approver: "5b1c0d9e-8f7a-4c3b-9a2d-1e0f2a3b4c5d"
            )
            let phone = try await answering(server)
            #expect(phone.flow.turnsOn)
            try await phone.flow.open()
            #expect(try await ask.poll() == .opened)
            try await phone.flow.awaitReveal(every: .milliseconds(5))
            // The press: signed with nothing typed and nothing scanned, and a code comes back to be shown.
            let shown = try #require(try await phone.flow.approve(typed: nil))
            #expect(server.deniedFor == nil)
            #expect(approvalCodeNormalize(typed: shown) == shown)
            // What went with the approval: the signature and the code's digest, and nothing else.
            let approval = try #require(server.calls("/approve").first)
            #expect(Set(approval.body.keys) == ["signature", "codeDigest"])
            let digest = try #require(approval.body["codeDigest"] as? String)
            #expect(digest == (try turnOnCodeDigest(requestId: ask.requestId, code: shown)))
            // The signature binds that digest: it is this phone's approval of the request with this code, not with
            // another, and it is no approval of the kind a sign-in takes.
            let step = DeviceStep(userId: account, requestId: ask.requestId, purpose: DeviceEnrolment.purpose, tokenDigest: stepTokenDigest(stepToken: token), deviceSigningKey: key)
            let signature = try base64urlDecode(value: try #require(approval.body["signature"] as? String))
            #expect(deviceTurnOnVerify(publicKey: phone.key.publicKey, step: step, codeDigest: digest, signature: signature))
            #expect(!deviceTurnOnVerify(publicKey: phone.key.publicKey, step: step, codeDigest: try turnOnCodeDigest(requestId: ask.requestId, code: wrong(shown)), signature: signature))
            #expect(!deviceStepVerify(publicKey: phone.key.publicKey, step: step, signature: signature))
            // The code is in nothing either phone sent: not as it is written, and not under a name of its own.
            for call in server.calls {
                #expect(!json(call.body).contains(shown) && !call.path.contains(shown), "\(call.path)")
                #expect(call.body["code"] == nil, "\(call.path)")
            }
            // And it is not the code the asking side could work out from what it holds and is told.
            let nonce = try #require(server.calls("/reveal").first?.body["nonce"] as? String)
            if shown == (try deviceStepCode(step: step, approverKey: try #require(server.approverKey), nonce: nonce)) { derivedToo += 1 }
            #expect(try await ask.poll() == .approved)
            #expect(await ask.derived == nil)
        }
        #expect(derivedToo < 3)
    }

    @Test func anApprovalWhoseReplyWasLostGoesAgainWithTheSameCodeAndNeverASecondOne() async throws {
        let server = ApprovalServer()
        let asked = server.asked(purpose: DeviceEnrolment.purpose)
        let memory = ApprovalMemory()
        let phone = try await answering(server, memory: memory)
        try await phone.flow.open()
        reveal(server, asked)
        try await phone.flow.awaitReveal(every: .milliseconds(5))
        // The server took the approval, and its digest, and a gateway ate the answer: nothing is shown yet.
        server.loseApproveReply = true
        await #expect(throws: StepError.lost(StepWords.lostChange)) { _ = try await phone.flow.approve(typed: nil) }
        let first = try #require(server.codeDigest)
        // Approve again: the same approval, to the byte. A second code would be refused by a server holding the
        // first one's digest, or shown here while the server held another's.
        let shown = try #require(try await phone.flow.approve(typed: nil))
        let sent = server.calls("/approve")
        #expect(sent.count == 2)
        #expect(sent.allSatisfy { $0.body["codeDigest"] as? String == first })
        #expect(sent[0].body["signature"] as? String == sent[1].body["signature"] as? String)
        #expect(first == (try turnOnCodeDigest(requestId: server.requestId, code: shown)))
        // The code is the request's for as long as this run holds the request, whoever asks for it: the sheet
        // opened again over the same request draws nothing new.
        var draws = 0
        #expect(memory.code(for: server.requestId) { draws += 1; return "00 abandon" } == shown)
        #expect(draws == 0)
        // It goes with the request: once that is over here, nothing of it is kept.
        memory.forget(server.requestId)
        #expect(memory.held(server.requestId) == nil)
        #expect(memory.code(for: server.requestId) { draws += 1; return "00 abandon" } == "00 abandon")
        #expect(draws == 1)
        // And a request another one's code was drawn for has none of its own until it is approved.
        #expect(memory.code(for: "0b8f6f0e-6a53-4f0e-9d3b-2f1f5b2c7a11") { "01 ability" } == "01 ability")
    }

    @Test func aRequestThatTurnsTheMethodOnIsNeverAnsweredByAScan() async throws {
        let server = ApprovalServer()
        _ = server.asked(purpose: DeviceEnrolment.purpose)
        let phone = try await answering(server)
        // Its very own QR code, as a device that should show none might draw it: not opened, not marked, nothing sent.
        let own = try approvalQr(requestId: server.requestId, commitment: try #require(server.commitment))
        #expect(try await phone.flow.open(scanned: own) == false)
        #expect(await phone.flow.scanned == false)
        #expect(server.calls.filter { $0.method == "POST" }.isEmpty)
        #expect(server.current == "waiting")
    }

    @Test func noOtherRequestIsApprovedWithNothingTypedAndNothingScanned() async throws {
        // Every purpose but the one that turns the method on: opened and revealed, with no scan, nothing typed signs nothing.
        for purpose in ["login", "password", "two-step", "delete"] {
            let server = ApprovalServer()
            let asked = server.asked(purpose: purpose)
            let phone = try await answering(server)
            #expect(!phone.flow.turnsOn, "\(purpose)")
            try await phone.flow.open()
            reveal(server, asked)
            try await phone.flow.awaitReveal(every: .milliseconds(5))
            await #expect(throws: ApprovalProblem.wrongCode, "\(purpose)") { _ = try await phone.flow.approve(typed: nil) }
            #expect(server.calls("/approve").isEmpty && server.signature == nil, "\(purpose)")
            #expect(server.deniedFor == "wrong-code", "\(purpose)")
        }
        // A server that lists a sign-in as the request that turns the method on, to have it signed on a bare press:
        // the commitment was made for a sign-in, so the reveal is not this request's, and nothing is signed.
        let server = ApprovalServer()
        let asked = server.asked(purpose: "login")
        server.purpose = DeviceEnrolment.purpose
        let phone = try await answering(server)
        #expect(phone.flow.turnsOn)
        try await phone.flow.open()
        reveal(server, asked)
        await #expect(throws: ApprovalProblem.mismatch) { try await phone.flow.awaitReveal(every: .milliseconds(5)) }
        await #expect(throws: ApprovalProblem.mismatch) { _ = try await phone.flow.approve(typed: nil) }
        #expect(server.calls("/approve").isEmpty && server.signature == nil)
        #expect(server.deniedFor == "mismatch")
    }

    @Test func denyAndThisWasntMeEndTheRequestWithTheirOwnReasons() async throws {
        for (why, reason) in [(ApprovalAnswering.Ending.denied, "denied"), (.notMe, "not-me")] {
            let server = ApprovalServer()
            _ = server.asked()
            let phone = try await answering(server)
            try await phone.flow.end(why)
            #expect(server.deniedFor == reason)
            #expect(server.calls("/approve").isEmpty)
        }
    }

    @Test func aRequestThatIsOverOrTakenSaysSoInTheServersWords() async throws {
        let server = ApprovalServer()
        _ = server.asked()
        let phone = try await answering(server)
        server.set("ended")
        await #expect(throws: ApprovalProblem.over("This request is over.")) { try await phone.flow.open() }
        // Opened, then gone from the list before the reveal came: over, never waited on for ever.
        let gone = ApprovalServer()
        _ = gone.asked()
        let second = try await answering(gone)
        try await second.flow.open()
        gone.set("ended")
        await #expect(throws: ApprovalProblem.over("This request is over.")) { try await second.flow.awaitReveal(every: .milliseconds(5)) }
    }

    @Test func theAskingAndTheAnsweringPhoneAgreeOnTheCodeAndTheServerCanCheckTheApproval() async throws {
        // Both halves against one server: what the asking phone shows is what the answering phone expects, and what
        // it signs verifies under its key for the request the asking phone made.
        let server = ApprovalServer()
        let asking = try deviceSigningCreate()
        let ask = try await DeviceAsk.start(
            wire: server.wire(session: nil), stepToken: token, purpose: "login", deviceSigningKey: base64urlEncode(bytes: asking.publicKey), name: "iPhone 16 Pro"
        )
        let phone = try await answering(server)
        try await phone.flow.open()
        guard case .code(let shown) = try await ask.poll() else {
            Issue.record("The asking phone shows its code once the request is opened.")
            return
        }
        try await phone.flow.awaitReveal(every: .milliseconds(5))
        // A sign-in's approval hands back no code: the one that counts was on the asking screen, and is typed by now.
        #expect(try await phone.flow.approve(typed: shown) == nil)
        #expect(try await ask.poll() == .approved)
        let step = DeviceStep(
            userId: account, requestId: ask.requestId, purpose: "login", tokenDigest: stepTokenDigest(stepToken: token), deviceSigningKey: base64urlEncode(bytes: asking.publicKey)
        )
        #expect(deviceStepVerify(publicKey: phone.key.publicKey, step: step, signature: try base64urlDecode(value: try #require(server.signature))))
        // Its protocol is as it was: the signature alone, over the statement that carries no code.
        let approval = try #require(server.calls("/approve").first)
        #expect(Set(approval.body.keys) == ["signature"])
        #expect(json(approval.body) == approvalApproveJson(signature: try #require(server.signature)))
    }

    /* The web's own requests (the fixture the core holds itself to): this phone expects the web's code and signs the web's statement. */
    @Test func aRequestMadeInABrowserIsAnsweredToTheBrowsersBytes() async throws {
        let file = Checkout.file("crates/hushos-core/fixtures/web-device-approval.json")
        let fixture = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: Any])
        let cases = try #require(fixture["cases"] as? [[String: Any]])
        #expect(!cases.isEmpty)
        for made in cases {
            func text(_ key: String) throws -> String { try #require(made[key] as? String) }
            let purpose = try text("purpose")
            let key = try deviceSigningCreate()
            let prompt = ApprovalPrompt(
                id: try text("requestId"), purpose: purpose, class: "unknown", deviceKind: "web", deviceName: "Chrome on Windows", deviceAddedAt: nil, location: "near Lyon, France",
                selfNamed: false, chosen: false,
                createdAt: "2026-11-14T10:00:00.000Z", expiresAt: "2026-11-14T10:05:00.000Z", tokenDigest: try text("tokenDigest"), commitment: try text("commitment"),
                approverKey: nil, revealKey: nil, revealNonce: nil
            )
            let signed = Seen<String>()
            let digests = Seen<String>()
            // The fixture's approving value stands for the one this phone made: this run holds it, as if it had opened
            // the request with it. It is never taken from the server's reply.
            let approver = try text("approverKey")
            let memory = ApprovalMemory()
            memory.keep(ApprovalMemory.Opened(value: approver, prompt: prompt), for: prompt.id)
            let opened = Seen<String>()
            let entry: [String: Any] = [
                "id": prompt.id, "purpose": purpose, "class": "unknown", "device": ["kind": "web", "name": "Chrome on Windows"],
                "createdAt": prompt.createdAt, "expiresAt": prompt.expiresAt, "tokenDigest": prompt.tokenDigest, "commitment": prompt.commitment,
                "approverKey": approver, "reveal": ["deviceSigningKey": try text("deviceSigningKey"), "nonce": try text("nonce")],
            ]
            let listed = json(["userId": "u", "approvals": [entry]])
            let wire = ApprovalWire(session: "tag") { method, path, body, _ in
                if method == "GET" { return ApprovalWire.Reply(status: 200, text: listed) }
                if path.hasSuffix("/open"), let body, let sent = (try? JSONSerialization.jsonObject(with: Data(body.utf8)) as? [String: Any])?["ephemeralKey"] as? String {
                    opened.add(sent)
                    return ApprovalWire.Reply(status: 200, text: json(["approverKey": sent]))
                }
                if path.hasSuffix("/approve"), let body, let approval = try? JSONSerialization.jsonObject(with: Data(body.utf8)) as? [String: Any], let sent = approval["signature"] as? String {
                    signed.add(sent)
                    if let digest = approval["codeDigest"] as? String { digests.add(digest) }
                    return ApprovalWire.Reply(status: 200, text: json(["approved": true]))
                }
                return ApprovalWire.Reply(status: 200, text: json(["ended": true]))
            }
            let flow = ApprovalAnswering(prompt: prompt, wire: wire, userId: try text("userId"), seed: key.seed, memory: memory)
            // The sheet says what is asked, by which device, and the place the server gave for it.
            #expect(flow.asks.hasSuffix(" on Chrome on Windows, near Lyon, France"), "\(purpose)")
            let other = ApprovalAnswering(prompt: prompt, wire: wire, userId: try text("userId"), seed: key.seed, memory: memory)
            let step = DeviceStep(userId: try text("userId"), requestId: prompt.id, purpose: purpose, tokenDigest: prompt.tokenDigest, deviceSigningKey: try text("deviceSigningKey"))
            if approvalTurnsOn(purpose: purpose) {
                // The request that turns the method on: a QR code for it, were one drawn, opens nothing.
                #expect(try await flow.open(scanned: try text("qr")) == false, "\(purpose)")
                #expect(opened.values.isEmpty, "\(purpose)")
                // Approved on a press, this phone shows a code of its own, and signs its digest into the approval.
                try await other.open()
                #expect(try await other.revealed())
                let shown = try #require(try await other.approve(typed: nil), "\(purpose)")
                let digest = try #require(digests.values.first, "\(purpose)")
                #expect(digest == (try turnOnCodeDigest(requestId: prompt.id, code: shown)), "\(purpose)")
                #expect(deviceTurnOnVerify(publicKey: key.publicKey, step: step, codeDigest: digest, signature: try base64urlDecode(value: try #require(signed.values.first))), "\(purpose)")
                // The digest and the statement are the browser's, byte for byte: the server that checks a browser's
                // approval checks this phone's, and holds a code typed on either to the same digest.
                let web = try #require(made["turnOn"] as? [String: String], "\(purpose)")
                let webDigest = try #require(web["codeDigest"])
                #expect((try turnOnCodeDigest(requestId: prompt.id, code: try #require(web["code"]))) == webDigest, "\(purpose)")
                let webKey = try base64urlDecode(value: try #require((made["approver"] as? [String: String])?["publicKey"]))
                #expect(deviceTurnOnVerify(publicKey: webKey, step: step, codeDigest: webDigest, signature: try base64urlDecode(value: try #require(web["signature"]))), "\(purpose)")
            } else {
                // The browser's QR code is this request's.
                #expect(try await flow.open(scanned: try text("qr")), "\(purpose)")
                #expect(opened.values == [approver], "\(purpose)")
                #expect(try await flow.revealed(), "\(purpose)")
                // The browser's code is the code; one that is not it would have ended the request instead.
                try await other.open()
                #expect(try await other.revealed())
                #expect(try await other.approve(typed: try text("code")) == nil, "\(purpose)")
            }
            // What is signed is the statement the browser and the server build.
            #expect(base64urlEncode(bytes: try deviceStepStatement(step: step)) == (try text("statement")), "\(purpose)")
            // The request that turns the method on is signed under its own label, with the code's digest (above): never as this.
            let ordinary = deviceStepVerify(publicKey: key.publicKey, step: step, signature: try base64urlDecode(value: try #require(signed.values.first)))
            #expect(ordinary == !approvalTurnsOn(purpose: purpose), "\(purpose)")
        }
    }
}

@Suite struct ApprovalPromptsTests {
    /* What the phone keeps between looks: here, a box. */
    private final class Box: @unchecked Sendable {
        private let lock = NSLock()
        private var kept = ""
        var limit: PromptLimit { PromptLimit(load: { self.lock.withLock { self.kept } }, save: { next in self.lock.withLock { self.kept = next } }) }
        var record: String { lock.withLock { kept } }
    }

    private func id(_ number: Int) -> String { String(format: "00000000-0000-4000-8000-%012d", number) }

    @Test func noMoreThanTenPromptsADayForEachClassOfSignInAndFiveForChangesWhateverTheServerLists() async throws {
        let server = ApprovalServer()
        _ = server.asked()
        server.set("ended")
        let box = Box()
        // Twelve sign-ins this phone does not know, and one request of the owner's own device.
        server.others = (0 ..< 12).map { (id($0), "unknown") } + [(id(100), "known")]
        let first = try await DeviceApprovals.list(wire: server.wire(), limit: box.limit, day: "2026-11-14")
        #expect(first.map(\.id) == (0 ..< 10).map(id) + [id(100)])
        // Later the same day, twelve more strangers: none is shown, on a phone that kept its count (a new look, the same store).
        server.others = (20 ..< 32).map { (id($0), "unknown") } + [(id(3), "unknown"), (id(100), "known"), (id(200), "change")]
        let second = try await DeviceApprovals.list(wire: server.wire(), limit: box.limit, day: "2026-11-14")
        // What was shown stays shown while it is listed; the owner's own classes still have all their room.
        #expect(second.map(\.id) == [id(3), id(100), id(200)])
        // The next day each class starts again.
        let tomorrow = try await DeviceApprovals.list(wire: server.wire(), limit: box.limit, day: "2026-11-15")
        #expect(tomorrow.filter { $0.class == "unknown" }.count == 10)
        // A phone that lost its count (the account's state wiped at sign-out) starts again too: the count is the store's.
        let wiped = try await DeviceApprovals.list(wire: server.wire(), limit: Box().limit, day: "2026-11-14")
        #expect(wiped.filter { $0.class == "unknown" }.map(\.id) == (20 ..< 30).map(id))
        #expect(!box.record.isEmpty)
        // Changes have five.
        server.others = (300 ..< 307).map { (id($0), "change") }
        let changes = try await DeviceApprovals.list(wire: server.wire(), limit: Box().limit, day: "2026-11-14")
        #expect(changes.map(\.id) == (300 ..< 305).map(id))
    }

    @Test func theDayIsThisPhonesOwnDate() {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "Asia/Kolkata")!
        // 20:00 UTC on the 14th is already the 15th in Kolkata.
        let late = Date(timeIntervalSince1970: 1_794_686_400)
        var utc = Calendar(identifier: .gregorian)
        utc.timeZone = TimeZone(identifier: "UTC")!
        #expect(PromptLimit.day(late, calendar: utc) == "2026-11-14")
        #expect(PromptLimit.day(late, calendar: calendar) == "2026-11-15")
    }

    @Test func anEndedSessionIsSaidAsOneAndAServersRefusalInItsWords() async {
        let ended = ApprovalWire(session: "tag") { _, _, _, _ in ApprovalWire.Reply(status: 401, text: json(["message": "Sign in first."])) }
        await #expect(throws: AuthError.sessionEnded(session: "tag")) { _ = try await DeviceApprovals.list(wire: ended, limit: Box().limit) }
        let gateway = ApprovalWire(session: "tag") { _, _, _, _ in ApprovalWire.Reply(status: 502, text: "<html>") }
        await #expect(throws: (any Error).self) { _ = try await DeviceApprovals.list(wire: gateway, limit: Box().limit) }
    }
}

/* What a test holds a request at, until it lets it through. */
private actor Gate {
    private var closed = false
    private var waiting: [CheckedContinuation<Void, Never>] = []

    func close() { closed = true }
    func open() {
        closed = false
        waiting.forEach { $0.resume() }
        waiting = []
    }

    func pass() async {
        guard closed else { return }
        await withCheckedContinuation { waiting.append($0) }
    }

    /* Returns once something is held here. */
    func reached() async throws {
        while waiting.isEmpty { try await Task.sleep(for: .milliseconds(2)) }
    }
}

/* What the phone keeps between looks: here, a box. */
private final class LimitBox: @unchecked Sendable {
    private let lock = NSLock()
    private var kept = ""
    private var written = 0
    var limit: PromptLimit {
        PromptLimit(load: { self.lock.withLock { self.kept } }, save: { next in self.lock.withLock { self.kept = next; self.written += 1 } })
    }
    var record: String { lock.withLock { kept } }
    /* How often the count was written. */
    var saves: Int { lock.withLock { written } }
}

@MainActor @Suite struct ApprovalInboxTests {
    /* The session the phone holds, which a test changes under the inbox. */
    private final class Held: @unchecked Sendable {
        private let lock = NSLock()
        private var session: SharedKeychain.Session?
        init(_ session: SharedKeychain.Session?) { self.session = session }
        var current: SharedKeychain.Session? {
            get { lock.withLock { session } }
            set { lock.withLock { session = newValue } }
        }
    }

    private let maya = SharedKeychain.Session(origin: "https://step.test", token: "maya-session", userId: account)
    private let sam = SharedKeychain.Session(origin: "https://step.test", token: "sam-session", userId: "7c9e6679-7425-40de-944b-e07fc1f90ae8")

    /* An inbox over `wire`, on a phone that holds a device key for whoever is signed in. */
    private func makeInbox(_ held: Held, limit: LimitBox = LimitBox(), wire: @escaping @Sendable (SharedKeychain.Session) -> ApprovalWire) throws -> ApprovalInbox {
        let seed = base64urlEncode(bytes: try deviceSigningCreate().seed)
        return ApprovalInbox(source: ApprovalInbox.Source(
            session: { held.current },
            identity: { SharedKeychain.DeviceIdentity(userId: $0.userId, emailHash: "h", deviceId: "d", seed: seed) },
            wire: wire, limit: limit.limit
        ))
    }

    @Test func aRequestIsListedAndAnsweredOnAServerThatHasTwoStepSetupOff() async throws {
        // An older self-hosted server with TWO_STEP_ENABLED off: the settings route answers 501, and an account that already has the step is still
        // asked for it. The list is the approvals routes' alone.
        let server = ApprovalServer()
        _ = server.asked()
        let settings = Seen<String>()
        let wire = ApprovalWire(session: maya.tag) { method, path, body, stepToken in
            if path.hasPrefix("/api/auth/two-step") {
                settings.add(path)
                return ApprovalWire.Reply(status: 501, text: json(["message": "Two-step sign-in is not available on this server.", "code": "off"]))
            }
            return try await server.wire().send(method, path, body, stepToken)
        }
        let inbox = try makeInbox(Held(maya)) { _ in wire }
        await inbox.load()
        #expect(inbox.prompts.map(\.id) == [server.requestId])
        let asked = try #require(inbox.prompts.first)
        inbox.answer(asked)
        let flow = try #require(inbox.answering?.flow)
        try await flow.open()
        #expect(server.current == "opened")
        // Nothing asked the settings whether it may.
        #expect(settings.values.isEmpty)
    }

    @Test func aListReplyForTheLastSessionThatArrivesAfterTheSwitchShowsNothing() async throws {
        let mayas = ApprovalServer()
        _ = mayas.asked()
        let sams = ApprovalServer()
        let gate = Gate()
        let held = Held(maya)
        let mayaSession = maya
        // What this phone counted of the prompts it showed: one store, the signed-in account's (wiped with it at sign-out).
        let counted = LimitBox()
        let inbox = try makeInbox(held, limit: counted) { session in
            guard session == mayaSession else { return sams.wire(session: session.tag) }
            return ApprovalWire(session: session.tag) { method, path, body, stepToken in
                if method == "GET" { await gate.pass() }
                return try await mayas.wire(session: session.tag).send(method, path, body, stepToken)
            }
        }
        await inbox.load()
        let asked = try #require(inbox.prompts.first)
        #expect(asked.id == mayas.requestId)
        inbox.answer(asked)
        // Maya opens it: this run now holds her value for it.
        try await #require(inbox.answering?.flow).open()
        #expect(inbox.holds(asked.id))
        // A look for Maya's session is out, unanswered, when someone else signs in on the phone. What it will bring
        // back lists a request this phone has not counted yet.
        mayas.others = [("00000000-0000-4000-8000-000000000001", "unknown")]
        let before = (counted.record, counted.saves)
        #expect(before.1 == 1)
        await gate.close()
        let late = Task { await inbox.load() }
        try await gate.reached()
        held.current = sam
        // Hers no longer, from the moment the phone holds another session: before any look says so.
        #expect(!inbox.holds(asked.id))
        await inbox.load()
        // At once, before the look that was out comes back: nothing of Maya's on Sam's screens.
        #expect(inbox.prompts.isEmpty)
        #expect(inbox.answering == nil)
        // The reply for Maya's session arrives now, listing her requests. It is shown nowhere.
        await gate.open()
        await late.value
        #expect(inbox.prompts.isEmpty)
        #expect(inbox.answering == nil)
        // And counted nowhere: the count is kept in what is Sam's storage now, and nothing of Maya's list is written there.
        #expect(counted.saves == before.1)
        #expect(counted.record == before.0)
        // And a row still on screen from before answers nothing under Sam's session.
        inbox.answer(asked)
        #expect(inbox.answering == nil)
        #expect(sams.calls.allSatisfy { $0.method == "GET" })
        // Maya signs back in. Her request is listed again, but what the run held for her went with her session: the
        // value it opened with is not sent again, and the request is ended.
        held.current = maya
        await inbox.load()
        let again = try #require(inbox.prompts.first)
        inbox.answer(again)
        let opens = mayas.calls("/open").count
        let flow = try #require(inbox.answering?.flow)
        await #expect(throws: ApprovalProblem.restarted) { try await flow.open() }
        #expect(mayas.calls("/open").count == opens)
    }

    @Test func aCodeDrawnForARequestIsKeptWhileItIsListedAndGoesWhenItLeaves() async throws {
        let server = ApprovalServer()
        let asked = server.asked(purpose: DeviceEnrolment.purpose)
        // Approvals reach nothing: the phone's connection drops as each one goes. What it tried to send is seen here.
        let tried = Seen<String>()
        let session = maya
        let wire = ApprovalWire(session: session.tag) { method, path, body, stepToken in
            if path.hasSuffix("/approve") {
                tried.add((body.flatMap { try? JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any] })?["codeDigest"] as? String ?? "")
                throw AuthError.message(AuthError.unreachable)
            }
            return try await server.wire(session: session.tag).send(method, path, body, stepToken)
        }
        let inbox = try makeInbox(Held(maya)) { _ in wire }
        /* The sheet for the request as listed now: opened, the reveal seen, Approve pressed, and closed again. */
        func press() async throws {
            await inbox.load()
            inbox.answer(try #require(inbox.prompts.first))
            let flow = try #require(inbox.answering?.flow)
            try await flow.open()
            server.reveal = asked
            server.set("revealed")
            #expect(try await flow.revealed())
            await #expect(throws: (any Error).self) { _ = try await flow.approve(typed: nil) }
            inbox.answering = nil
        }
        try await press()
        // Still listed, looked at again, the sheet opened again: the same code, however often.
        try await press()
        try await press()
        let first = try #require(tried.values.first)
        #expect(!first.isEmpty && tried.values == [first, first, first])
        // It leaves the list with nobody answering it: what was drawn for it goes. Were the same request ever listed
        // again, it would get a code of its own (the same one by chance once in 204,800).
        server.set("ended")
        await inbox.load()
        #expect(inbox.prompts.isEmpty)
        server.set("revealed")
        try await press()
        #expect(tried.values.count == 4 && tried.values.last != first)
        // Its other half stayed: the value this phone opened the request with was sent again, never a new one.
        #expect(Set(server.calls("/open").compactMap { $0.body["ephemeralKey"] as? String }).count == 1)
    }

    /* The sheet over the inbox's own request, as the app puts it up: what it is told to say, and the inbox it tells a request has left. */
    private func sheet(_ inbox: ApprovalInbox, said: Seen<String>) throws -> ApprovalAnswer {
        let flow = try #require(inbox.answering?.flow)
        return ApprovalAnswer(flow: flow, around: .init(say: { words, _ in said.add(words) }, finished: { inbox.finished($0) }), every: .milliseconds(5))
    }

    @Test func anApprovalThatWasTakenAndNeverAnsweredKeepsItsSheetAndItsCodeOnceTheRequestLeavesTheList() async throws {
        let server = ApprovalServer()
        let asked = server.asked(purpose: DeviceEnrolment.purpose)
        // The first approval reaches the server, and the connection drops before its answer: no reply at all.
        let drops = Seen<Bool>()
        let session = maya
        let wire = ApprovalWire(session: session.tag) { method, path, body, stepToken in
            let reply = try await server.wire(session: session.tag).send(method, path, body, stepToken)
            if path.hasSuffix("/approve"), drops.values.isEmpty {
                drops.add(true)
                throw AuthError.message(AuthError.unreachable)
            }
            return reply
        }
        let inbox = try makeInbox(Held(maya)) { _ in wire }
        await inbox.load()
        inbox.answer(try #require(inbox.prompts.first))
        let said = Seen<String>()
        let answer = try sheet(inbox, said: said)
        answer.appeared()
        try await until("opened") { server.calls("/open").count == 1 }
        server.reveal = asked
        server.set("revealed")
        try await until("the reveal") { answer.phase == .confirm }
        #expect(!answer.unsure)
        answer.approve()
        try await until("the lost reply") { !answer.sending && !answer.error.isEmpty }
        // The server approved, and holds the digest of a code nobody has seen.
        #expect(server.current == "approved")
        let first = try #require(server.codeDigest)
        // The next looks no longer list the request. Nothing is over: the sheet is still on it, says the reply was
        // lost (not that the server could not be reached: it was), and offers the press again.
        await inbox.load()
        await inbox.load()
        #expect(inbox.prompts.isEmpty)
        #expect(inbox.answering?.id == server.requestId && inbox.holds(server.requestId))
        #expect(answer.phase == .confirm && !answer.closed && !answer.held)
        #expect(answer.unsure)
        #expect(answer.error == StepWords.lostChange)
        #expect(said.values.isEmpty)
        // Try again: the same approval, to the byte, and the list is not asked for a reveal it no longer carries.
        let looks = server.calls.filter { $0.method == "GET" }.count
        answer.approve()
        try await until("the code") { if case .shown = answer.phase { true } else { false } }
        guard case .shown(let code) = answer.phase else { return }
        #expect(server.calls.filter { $0.method == "GET" }.count == looks)
        let sent = server.calls("/approve")
        #expect(sent.count == 2)
        #expect(sent.allSatisfy { $0.body["codeDigest"] as? String == first })
        #expect(sent[0].body["signature"] as? String == sent[1].body["signature"] as? String)
        // The code on screen is the one whose digest the server took the first time.
        #expect(first == (try turnOnCodeDigest(requestId: server.requestId, code: code)))
        #expect(!answer.unsure && answer.error.isEmpty)
        // With the code up the list still says nothing of the request, and nothing takes the code away.
        await inbox.load()
        #expect(answer.phase == .shown(code) && !answer.closed)
        #expect(said.values.isEmpty)
        #expect(server.calls("/deny").isEmpty)
        answer.done()
        #expect(answer.closed)
        #expect(StepWords.tryAgain == "Try again")
    }

    @Test func anUnansweredApprovalIsEndedOnlyByTheServersOwnRefusal() async throws {
        let server = ApprovalServer()
        let asked = server.asked(purpose: DeviceEnrolment.purpose)
        // The first approval never reaches the server. The request then runs out there, and the server says so to the second.
        let tried = Seen<String>()
        let session = maya
        let wire = ApprovalWire(session: session.tag) { method, path, body, stepToken in
            guard path.hasSuffix("/approve") else { return try await server.wire(session: session.tag).send(method, path, body, stepToken) }
            tried.add((body.flatMap { try? JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any] })?["codeDigest"] as? String ?? "")
            if tried.values.count == 1 { throw AuthError.message(AuthError.unreachable) }
            return ApprovalWire.Reply(status: 404, text: json(["message": "This request is over.", "code": "approval-over"]))
        }
        let inbox = try makeInbox(Held(maya)) { _ in wire }
        await inbox.load()
        inbox.answer(try #require(inbox.prompts.first))
        let said = Seen<String>()
        let answer = try sheet(inbox, said: said)
        answer.appeared()
        try await until("opened") { server.calls("/open").count == 1 }
        server.reveal = asked
        server.set("revealed")
        try await until("the reveal") { answer.phase == .confirm }
        answer.approve()
        try await until("the lost reply") { !answer.sending && !answer.error.isEmpty }
        server.set("ended", ended: "expired")
        await inbox.load()
        // Gone from the list, and this phone cannot know why: the sheet does not decide it is over.
        #expect(inbox.prompts.isEmpty)
        #expect(answer.unsure && answer.phase == .confirm && !answer.closed)
        #expect(answer.error == StepWords.lostChange)
        #expect(said.values.isEmpty)
        // The press sends the same approval, and the server's refusal settles it: said in its words, and the sheet goes.
        answer.approve()
        try await until("the refusal") { answer.closed }
        #expect(tried.values.count == 2 && !tried.values[0].isEmpty && tried.values[0] == tried.values[1])
        #expect(said.values == ["This request is over."])
        #expect(!answer.unsure && !answer.sending)
        if case .shown = answer.phase { Issue.record("a refused approval showed a code") }
        // Nothing of it is kept: the inbox holds no flow for it.
        #expect(!inbox.holds(server.requestId))
    }

    @Test func aPhoneWithNoDeviceKeyForTheAccountAsksAndShowsNothing() async throws {
        let server = ApprovalServer()
        _ = server.asked()
        let session = maya
        let inbox = ApprovalInbox(source: ApprovalInbox.Source(session: { session }, identity: { _ in nil }, wire: { _ in server.wire() }, limit: LimitBox().limit))
        await inbox.load()
        #expect(inbox.prompts.isEmpty)
        #expect(server.calls.isEmpty)
    }
}

/* The answer sheet's own order (`ApprovalAnswer`): what holds it, what a cancel does, and a request that turns the method on. */
@MainActor @Suite struct ApprovalAnswerTests {
    private struct Sheet {
        let answer: ApprovalAnswer
        let key: DeviceSigningKey
        /* The notices the app was told to show, and the requests it was told have left the list. */
        let said: Seen<String>
        let finished: Seen<String>
    }

    /* The sheet for the server's request, as the list shows it now. `wire`: the same server behind a gate, where a test holds a request. */
    private func makeSheet(_ server: ApprovalServer, wire: ApprovalWire? = nil) async throws -> Sheet {
        let key = try deviceSigningCreate()
        let listed = try await DeviceApprovals.listed(wire: server.wire())
        let prompt = try #require(listed.first { $0.id == server.requestId })
        let flow = ApprovalAnswering(prompt: prompt, wire: wire ?? server.wire(), userId: account, seed: key.seed, memory: ApprovalMemory())
        let said = Seen<String>()
        let finished = Seen<String>()
        let around = ApprovalAnswer.Around(say: { words, _ in said.add(words) }, finished: { finished.add($0) })
        return Sheet(answer: ApprovalAnswer(flow: flow, around: around, every: .milliseconds(5)), key: key, said: said, finished: finished)
    }

    private func looks(_ server: ApprovalServer) -> Int { server.calls.filter { $0.method == "GET" && $0.path == "/api/auth/approvals" }.count }

    /* The sheet has opened the request and looks for the reveal, again and again, with none to find. */
    private func waiting(_ sheet: Sheet, _ server: ApprovalServer) async throws {
        try await until("opened") { server.calls("/open").count == 1 }
        let seen = looks(server)
        try await until("looking for the reveal") { looks(server) >= seen + 3 }
        #expect(sheet.answer.phase == .waiting)
    }

    @Test func waitingForTheOtherDeviceAfterAScanHoldsNothingAndDenyGoesThrough() async throws {
        let server = ApprovalServer()
        _ = server.asked()
        let sheet = try await makeSheet(server)
        sheet.answer.scan()
        #expect(sheet.answer.phase == .scanning)
        sheet.answer.scanned(try approvalQr(requestId: server.requestId, commitment: try #require(server.commitment)))
        // Opened; the other device reveals nothing, and may not for minutes.
        try await waiting(sheet, server)
        // Nothing is out: Cancel, a swipe, Deny and This wasn’t me are all there.
        #expect(!sheet.answer.held && !sheet.answer.sending)
        sheet.answer.end(.denied)
        // Now a request is out, and that does hold the sheet until its answer is in.
        #expect(sheet.answer.held)
        #expect(sheet.answer.cancel() == false && !sheet.answer.closed)
        try await until("denied") { sheet.answer.closed }
        #expect(server.deniedFor == "denied")
        #expect(sheet.said.values == ["Denied"] && sheet.finished.values == [server.requestId])
        #expect(server.calls("/approve").isEmpty)
        // The wait is over with it: nothing looks for the reveal any more.
        let seen = looks(server)
        try await Task.sleep(for: .milliseconds(40))
        #expect(looks(server) == seen)
    }

    @Test func thisWasntMeGoesThroughWhileTheTypedPathWaits() async throws {
        let server = ApprovalServer()
        _ = server.asked()
        let sheet = try await makeSheet(server)
        sheet.answer.type()
        try await waiting(sheet, server)
        #expect(!sheet.answer.held)
        sheet.answer.end(.notMe)
        try await until("ended") { sheet.answer.closed }
        #expect(server.deniedFor == "not-me")
    }

    @Test func cancellingOnlyClosesTheSheetAndTheRequestStaysOpenWhateverItWasDoing() async throws {
        // Waiting after a scan: backing out is not refusing. Nothing is ended, so nothing is a failed step,
        // and the request is still in the list to be answered, or to run out unanswered.
        let server = ApprovalServer()
        _ = server.asked()
        let sheet = try await makeSheet(server)
        sheet.answer.scan()
        sheet.answer.scanned(try approvalQr(requestId: server.requestId, commitment: try #require(server.commitment)))
        try await waiting(sheet, server)
        #expect(sheet.answer.cancel())
        #expect(sheet.answer.closed)

        // Before anything was opened: the same.
        let untouched = ApprovalServer()
        _ = untouched.asked()
        let unopened = try await makeSheet(untouched)
        #expect(unopened.answer.cancel() && unopened.answer.closed)
        // With the field up (the other device revealed): the same.
        let revealed = ApprovalServer()
        let asked = revealed.asked()
        let typing = try await makeSheet(revealed)
        typing.answer.type()
        try await until("opened") { revealed.calls("/open").count == 1 }
        revealed.reveal = asked
        revealed.set("revealed")
        try await until("the field") { typing.answer.phase == .typing }
        #expect(typing.answer.cancel() && typing.answer.closed)
        // Waiting, when the sheet goes away by itself (a swipe, or its session ended): the same.
        let left = ApprovalServer()
        _ = left.asked()
        let gone = try await makeSheet(left)
        gone.answer.type()
        try await waiting(gone, left)
        gone.answer.gone()
        #expect(gone.answer.closed)
        try await Task.sleep(for: .milliseconds(40))
        for (name, server, sheet) in [("waiting", server, sheet), ("unopened", untouched, unopened), ("typing", revealed, typing), ("left", left, gone)] {
            #expect(server.calls("/deny").isEmpty, "\(name)")
            #expect(server.current != "ended", "\(name)")
            #expect(sheet.said.values.isEmpty && sheet.finished.values.isEmpty, "\(name)")
        }
    }

    @Test func anApprovalThatIsOutHoldsTheSheetUntilItsAnswerIsIn() async throws {
        let server = ApprovalServer()
        let asked = server.asked()
        let gate = Gate()
        let wire = ApprovalWire(session: "session-tag") { method, path, body, stepToken in
            if path.hasSuffix("/approve") { await gate.pass() }
            return try await server.wire().send(method, path, body, stepToken)
        }
        let sheet = try await makeSheet(server, wire: wire)
        sheet.answer.type()
        try await until("opened") { server.calls("/open").count == 1 }
        server.reveal = asked
        server.set("revealed")
        try await until("the field") { sheet.answer.phase == .typing }
        let step = DeviceStep(userId: account, requestId: server.requestId, purpose: "login", tokenDigest: try #require(server.tokenDigest), deviceSigningKey: asked.key)
        let code = try deviceStepCode(step: step, approverKey: try #require(server.approverKey), nonce: asked.nonce)
        await gate.close()
        sheet.answer.approve(typed: code)
        try await gate.reached()
        // The signature is on its way: nothing closes the sheet, and nothing ends the request from under it.
        #expect(sheet.answer.held)
        #expect(sheet.answer.cancel() == false)
        sheet.answer.end(.denied)
        sheet.answer.end(.notMe)
        #expect(!sheet.answer.closed)
        await gate.open()
        try await until("approved") { sheet.answer.closed }
        #expect(server.calls("/deny").isEmpty)
        #expect(server.current == "approved")
        #expect(sheet.said.values == ["Approved"] && sheet.finished.values == [server.requestId])
        #expect(!sheet.answer.held)
    }

    @Test func aRequestThatTurnsTheMethodOnOffersNoScanAndNoFieldAndShowsItsCodeUntilDone() async throws {
        let server = ApprovalServer()
        let asked = server.asked(purpose: DeviceEnrolment.purpose)
        let sheet = try await makeSheet(server)
        #expect(sheet.answer.turnsOn)
        // Nothing to choose: no scan, no field, and no camera's word is taken.
        #expect(sheet.answer.phase == .waiting)
        sheet.answer.scan()
        sheet.answer.type()
        sheet.answer.scanned(try approvalQr(requestId: server.requestId, commitment: try #require(server.commitment)))
        #expect(sheet.answer.phase == .waiting)
        #expect(server.calls.filter { $0.method == "POST" }.isEmpty)
        // The sheet came up: the request is opened, and the reveal waited for. Approve does nothing before it is in.
        sheet.answer.appeared()
        try await waiting(sheet, server)
        sheet.answer.approve()
        #expect(!sheet.answer.sending)
        server.reveal = asked
        server.set("revealed")
        try await until("the reveal") { sheet.answer.phase == .confirm }
        // The press signs with nothing typed. The answer never arrives: the sheet says so, shows no code, and stays.
        server.loseApproveReply = true
        sheet.answer.approve()
        try await until("the lost reply") { !sheet.answer.sending && !sheet.answer.error.isEmpty }
        #expect(sheet.answer.phase == .confirm && !sheet.answer.closed)
        #expect(sheet.answer.error == StepWords.lostChange)
        // A gateway's page says nothing of what the server did with it: Approve is now Try again.
        #expect(sheet.answer.unsure)
        #expect(sheet.finished.values.isEmpty)
        let first = try #require(server.codeDigest)
        // Approve again: the same approval goes, and the code that comes up is the one the server holds the digest of.
        sheet.answer.approve()
        try await until("the code") { if case .shown = sheet.answer.phase { true } else { false } }
        guard case .shown(let code) = sheet.answer.phase else { return }
        #expect(!sheet.answer.unsure)
        #expect(server.calls("/approve").count == 2)
        #expect(server.codeDigest == first)
        #expect(first == (try turnOnCodeDigest(requestId: server.requestId, code: code)))
        let step = DeviceStep(userId: account, requestId: server.requestId, purpose: DeviceEnrolment.purpose, tokenDigest: try #require(server.tokenDigest), deviceSigningKey: asked.key)
        #expect(deviceTurnOnVerify(publicKey: sheet.key.publicKey, step: step, codeDigest: first, signature: try base64urlDecode(value: try #require(server.signature))))
        // It left the list at once. The server no longer lists it either; the code stays all the same: the sheet
        // does not close by itself, says nothing of a request that is over, and has nothing left to deny.
        #expect(sheet.finished.values == [server.requestId])
        #expect(server.current == "approved")
        try await Task.sleep(for: .milliseconds(60))
        sheet.answer.end(.denied)
        sheet.answer.end(.notMe)
        #expect(sheet.answer.phase == .shown(code))
        #expect(!sheet.answer.closed && !sheet.answer.held && sheet.answer.error.isEmpty)
        #expect(sheet.said.values.isEmpty)
        #expect(server.calls("/deny").isEmpty)
        sheet.answer.done()
        #expect(sheet.answer.closed)
        #expect(StepWords.askCode == "Code for your other device" && StepWords.done == "Done")
    }
}

/* Two of the account's devices that could approve, a pending method, and the backup codes turning the step on answers with. */
private let laptop = TwoStepStatus.Approver(id: "5b1c0d9e-8f7a-4c3b-9a2d-1e0f2a3b4c5d", kind: "web", name: "Maya’s Laptop", createdAt: nil)
private let tablet = TwoStepStatus.Approver(id: "9a2d1e0f-2a3b-4c5d-8f7a-5b1c0d9e4c3b", kind: "android", name: nil, createdAt: nil)
private let enrolment = DeviceEnrolment(id: "0f2a3b4c-5d5b-4c0d-9e8f-7a4c3b9a2d1e", token: token)
private let codes = ["7KQ2M-9XD4P", "AAAAA-BBBBB"]

/*
 * The setup's request to its chosen device, opened and approved there, as this phone then holds
 * it. Nothing here tells the setup about the approval: a test does. The code that device drew is
 * nowhere in it: this phone learns it only from the person (`typedCode`, below, stands for what they read).
 */
@MainActor private func approvedAsk(_ setup: DeviceSetup, on server: ApprovalServer = ApprovalServer()) async throws -> DeviceAsk {
    server.purpose = DeviceEnrolment.purpose
    let ask = try await setup.request(wire: server.wire(), key: random32()).start(name: "iPhone 16 Pro")
    server.open()
    #expect(try await ask.poll() == .opened)
    server.set("approved")
    #expect(try await ask.poll() == .approved)
    return ask
}

/* A code as the approving device shows it, and the server's words when what was typed is not it. */
private let typedCode = "47 river"
private let notTheCode = StepError.refused(.deviceCode, "That code didn’t match, so nothing was turned on.")

@MainActor @Suite struct DeviceSetupTests {

    @Test func nothingIsSentUntilADeviceIsChosenAndEveryRequestNamesIt() async throws {
        // Two devices could approve, one of them perhaps opened by someone else with the password: the person says which.
        let setup = DeviceSetup(first: true, approvers: [laptop, tablet])
        #expect(setup.chosen == nil)
        let server = ApprovalServer()
        let started = Seen<String>()
        let start: DeviceSetup.Start = { password, _ in
            started.add(password)
            return enrolment
        }
        // The confirm button, with none chosen: the words, and nothing out. Not the pending method, not a request.
        var thrown: Error?
        do { try await setup.begin(password: "a password", twoStep: nil, start: start) } catch { thrown = error }
        #expect(thrown is DeviceSetup.Unchosen)
        #expect(ErrorWords.say(try #require(thrown)) == "Choose the device that will approve.")
        #expect(started.values.isEmpty && setup.started == nil)
        var asked = true
        do { _ = try setup.request(wire: server.wire(), key: random32()) } catch is DeviceSetup.Unchosen { asked = false }
        #expect(!asked)
        #expect(server.calls.isEmpty)
        // A device the settings did not list cannot be chosen.
        setup.choose("7c9e6679-7425-40de-944b-e07fc1f90ae7")
        #expect(setup.chosen == nil)
        setup.choose(tablet.id)
        #expect(setup.chosen == tablet)
        try await setup.begin(password: "a password", twoStep: nil, start: start)
        #expect(started.values == ["a password"])
        // The request carries the chosen id, and so does every Ask again.
        for _ in 0 ..< 2 {
            let ask = try await setup.request(wire: server.wire(), key: random32()).start(name: "iPhone 16 Pro")
            #expect(ask.token == token)
        }
        let made = server.calls.filter { $0.method == "POST" && $0.path == "/api/auth/approvals" }
        #expect(made.count == 2)
        #expect(made.allSatisfy { $0.body["approverDeviceId"] as? String == tablet.id })
        #expect(made.allSatisfy { $0.body["stepToken"] as? String == token })
        // Once the pending method is out, the choice stands: the device that is asked is the one on screen.
        setup.choose(laptop.id)
        #expect(setup.chosen == tablet)
        // The panel and the title name it: an unnamed device as the list of devices calls one.
        #expect(StepWords.askOpen(on: setup.chosen?.shownName) == "Open HushOS on Unknown device and choose Answer.")
        #expect(StepWords.approveOn(laptop.shownName) == "Approve on Maya’s Laptop")
        #expect(StepWords.askOpen(on: nil) == "Open HushOS on another device and choose Answer.")
        #expect(StepWords.approverHeading == "Device that will approve")
    }

    @Test func aSoleDeviceIsNeverChosenForThePersonAndASignInOrAChangeNamesNone() async throws {
        // One device could approve. Its name is its own word: someone with the password can sign in as "Maya’s Laptop"
        // and be the only entry, so a list that chose for the person would choose the intruder.
        for first in [true, false] {
            let setup = DeviceSetup(first: first, approvers: [laptop])
            #expect(setup.chosen == nil && setup.chosenId == nil, "first: \(first)")
            let server = ApprovalServer()
            let started = Seen<String>()
            let start: DeviceSetup.Start = { password, _ in
                started.add(password)
                return enrolment
            }
            // The confirm button says to choose, and nothing goes out: not the pending method, not a request.
            await #expect(throws: DeviceSetup.Unchosen.self, "first: \(first)") { try await setup.begin(password: "a password", twoStep: nil, start: start) }
            #expect(throws: DeviceSetup.Unchosen.self, "first: \(first)") { _ = try setup.request(wire: server.wire(), key: random32()) }
            #expect(started.values.isEmpty && setup.started == nil && server.calls.isEmpty, "first: \(first)")
            // Chosen by the person: now it is asked, by its id.
            setup.choose(laptop.id)
            try await setup.begin(password: "a password", twoStep: nil, start: start)
            _ = try await setup.request(wire: server.wire(), key: random32()).start(name: "iPhone 16 Pro")
            #expect(started.values == ["a password"], "first: \(first)")
            #expect(server.calls.first?.body["approverDeviceId"] as? String == laptop.id, "first: \(first)")
        }
        // Only turning the method on names a device: a sign-in's request, and a change's, are for any device that may answer.
        let server = ApprovalServer()
        _ = try await DeviceAsk.Request(wire: server.wire(session: nil), token: token, purpose: "login", key: random32()).start(name: "iPhone")
        #expect(server.calls.first?.body["approverDeviceId"] == nil)
    }

    @Test func nothingTypedIsCheckedHereAndACodeTheServerRefusesDropsThatRequestOnly() async throws {
        let setup = DeviceSetup(first: true, approvers: [laptop, tablet])
        setup.choose(tablet.id)
        try await setup.begin(password: "a password", twoStep: nil) { _, _ in enrolment }
        let server = ApprovalServer()
        let ask = try await approvedAsk(setup, on: server)
        // The server here knows one code, as the real one knows one digest, and gives a request one try.
        let sent = Seen<String>()
        let send: DeviceSetup.Confirm = { _, id, code in
            sent.add("\(id) \(code)")
            if code != typedCode { throw notTheCode }
            return .turnedOn(codes)
        }
        // Nothing typed is confirmed before the setup was told of an approval.
        await #expect(throws: CancellationError.self) { _ = try await setup.confirm(typed: typedCode, password: "a password", send: send) }
        // An approval of some other request is not this setup's: a sign-in's, or one made for another token.
        let signIn = ApprovalServer()
        let other = try await DeviceAsk.start(wire: signIn.wire(session: nil), stepToken: token, purpose: "login", deviceSigningKey: random32(), name: "iPhone")
        setup.approved(by: other)
        #expect(!setup.awaitsCode)
        let elsewhere = ApprovalServer()
        let stray = try await DeviceAsk.start(
            wire: elsewhere.wire(), stepToken: String(repeating: "x", count: 43), purpose: DeviceEnrolment.purpose, deviceSigningKey: random32(), name: "iPhone", approver: tablet.id
        )
        setup.approved(by: stray)
        #expect(!setup.awaitsCode)
        setup.approved(by: ask)
        #expect(setup.awaitsCode)
        // What is not a code as one is written is not sent, and costs nothing: the request and its field stand.
        for typed in ["", "47", "river", "47 rivr"] {
            await #expect(throws: CancellationError.self, "\(typed)") { _ = try await setup.confirm(typed: typed, password: "a password", send: send) }
        }
        #expect(sent.values.isEmpty && setup.awaitsCode && !setup.confirming)
        // A well-formed code that is not the other device's IS sent, as written however it was typed: this phone has
        // nothing to check it by. The server refuses it, in its words.
        let calls = server.calls.count
        var thrown: Error?
        do { _ = try await setup.confirm(typed: loosely(wrong(typedCode)), password: "a password", send: send) } catch { thrown = error }
        #expect(sent.values == ["\(ask.requestId) \(wrong(typedCode))"])
        #expect(thrown as? StepError == notTheCode)
        #expect(ErrorWords.say(try #require(thrown)) == "That code didn’t match, so nothing was turned on.")
        // That request is dropped, and only it: the pending method, its token and the chosen device stand, nothing is
        // out, and the sheet may be closed. Nothing more was asked of the approvals routes.
        #expect(!setup.awaitsCode && !setup.confirming && setup.codes == nil)
        #expect(setup.started == enrolment && setup.chosen == tablet && setup.mayClose)
        #expect(server.calls.count == calls)
        // The right code afterwards is too late for that request: one try, and nothing is sent.
        await #expect(throws: CancellationError.self) { _ = try await setup.confirm(typed: typedCode, password: "a password", send: send) }
        #expect(sent.values.count == 1)
        // Ask again makes a new request to the same device, under the same token, and its code turns the method on.
        let again = ApprovalServer()
        let next = try await approvedAsk(setup, on: again)
        let made = try #require(again.calls.first)
        #expect(made.method == "POST" && made.path == "/api/auth/approvals")
        #expect(made.body["approverDeviceId"] as? String == tablet.id && made.body["stepToken"] as? String == token)
        setup.approved(by: next)
        #expect(try await setup.confirm(typed: loosely(typedCode), password: "a password", send: send) == .turnedOn)
        #expect(sent.values.last == "\(next.requestId) \(typedCode)")
        #expect(setup.codes == codes)
        #expect(StepWords.codeOn(tablet.shownName) == "Code on Unknown device" && StepWords.codeOn(laptop.shownName) == "Code on Maya’s Laptop")
        #expect(StepWords.turnOn == "Turn on" && StepWords.add == "Add" && StepWords.askAgain == "Ask again")
        // A refused code is the request's end, not the step's: no way of answering a step is withdrawn for it.
        #expect(StepOutcome.left([.device, .totp], after: .deviceCode, tried: .device) == [.device, .totp])
    }

    @Test func anotherSessionTurningItOnIsSaidOnTheFirstStepAndStartsNothing() async throws {
        // 409 `device-busy` from the start: another of the account's sessions has a setup under way.
        let words = "Another of your devices is turning this on. Try again in a few minutes."
        let session = SharedKeychain.Session(origin: "https://step.test", token: "session-token", userId: account)
        func reply(_ status: Int, _ body: [String: Any]) -> Auth.SessionReply { Auth.SessionReply(status: status, text: json(body), body: body, session: session) }
        let busy = reply(409, ["message": words, "code": "device-busy"])
        var thrown: Error?
        do { _ = try TwoStep.deviceStarted(busy) } catch { thrown = error }
        #expect(thrown as? DeviceSetup.Busy == DeviceSetup.Busy(message: words))
        #expect(ErrorWords.say(try #require(thrown)) == words)
        // It is the form's own error, on an account with no step to show it under and on one with a step alike:
        // not the step's refusal, which would be said nowhere on the first and take a way of answering from the second.
        var step = StepUp(purpose: .twoStep)
        #expect(step.failed(try #require(thrown)) == .notStep)
        #expect(step.error.isEmpty)
        // The setup stays on its first step: nothing pending, the choice as it was, and nothing to ask a device with.
        let setup = DeviceSetup(first: true, approvers: [laptop])
        setup.choose(laptop.id)
        let refusal = try #require(thrown as? DeviceSetup.Busy)
        await #expect(throws: refusal) { try await setup.begin(password: "a password", twoStep: nil) { _, _ in throw refusal } }
        #expect(setup.started == nil && setup.chosen == laptop && setup.mayClose && !setup.awaitsCode)
        #expect(throws: CancellationError.self) { _ = try setup.request(wire: ApprovalServer().wire(), key: random32()) }
        // Tried again once the other one is done: the server's own answer starts it.
        let started = try TwoStep.deviceStarted(reply(200, ["id": enrolment.id, "token": token, "expiresAt": "2026-11-14T10:10:00.000Z"]))
        try await setup.begin(password: "a password", twoStep: nil) { _, _ in started }
        #expect(setup.started == enrolment)
        // The step's own refusals at the start are still the step's.
        let wrongStep = reply(400, ["message": "That code didn’t match.", "code": "step-wrong"])
        var stepsOwn: Error?
        do { _ = try TwoStep.deviceStarted(wrongStep) } catch { stepsOwn = error }
        #expect(stepsOwn as? StepError == .refused(.wrong, "That code didn’t match."))
    }

    @Test func theSheetDoesNotCloseOverAConfirmationThatIsOutAndTheCodesOutliveAnAttemptToCloseIt() async throws {
        let setup = DeviceSetup(first: true, approvers: [laptop])
        setup.choose(laptop.id)
        setup.removeOthers = false
        try await setup.begin(password: "a password", twoStep: nil) { _, _ in enrolment }
        let ask = try await approvedAsk(setup)
        setup.approved(by: ask)
        // The other device approved and its code is not typed yet: nothing is out, and the sheet may still be closed.
        #expect(setup.mayClose)
        let gate = Gate()
        await gate.close()
        let pendingWhenSent = Seen<Bool>()
        let confirming = Task {
            try await setup.confirm(typed: typedCode, password: "a password", send: { _, _, _ in
                // The state is set before the request goes, not when its answer comes.
                pendingWhenSent.add(await setup.confirming)
                await gate.pass()
                return .turnedOn(codes)
            })
        }
        try await gate.reached()
        #expect(pendingWhenSent.values == [true])
        // The server has the confirmation and has not answered. Cancel, a swipe and the sheet going away are all refused.
        #expect(setup.confirming && !setup.mayClose)
        #expect(setup.close() == false)
        #expect(setup.started != nil)
        // Whoever was waiting for the answer is cancelled (the screen's own task): the answer is taken all the same.
        confirming.cancel()
        await gate.open()
        #expect(try await confirming.value == .turnedOn)
        #expect(setup.codes == codes)
        #expect(!setup.confirming)
        // The codes are up: still nothing but their own Done closes the sheet, and an attempt costs nothing.
        #expect(!setup.mayClose)
        #expect(setup.close() == false)
        #expect(setup.codes == codes)
        setup.done()
        #expect(setup.codes == nil && setup.mayClose)
    }

    @Test func aConfirmationSentBeforeTheApprovalLandedChangesNothingAndALostOneSaysSo() async throws {
        let setup = DeviceSetup(first: true, approvers: [laptop])
        setup.choose(laptop.id)
        try await setup.begin(password: "a password", twoStep: nil) { _, _ in enrolment }
        let ask = try await approvedAsk(setup)
        setup.approved(by: ask)
        // 409 `step-pending`: nothing changed, the same setup stands and may be closed while it waits.
        let pending = StepError.refused(.pending, "Waiting for your other device.")
        await #expect(throws: pending) { _ = try await setup.confirm(typed: typedCode, password: "a password", send: { _, _, _ in throw pending }) }
        #expect(setup.started == enrolment && !setup.confirming && setup.mayClose && setup.codes == nil)
        // The approval and its code still stand: the same confirmation goes again.
        #expect(setup.awaitsCode)
        // The reply never arrived: HushOS can't tell whether it was turned on, says so, and this setup is over.
        let lost = StepError.lost(StepWords.lostDeviceOn)
        let sent = Seen<String>()
        await #expect(throws: lost) {
            _ = try await setup.confirm(typed: typedCode, password: "a password", send: { _, id, code in
                sent.add("\(id) \(code)")
                throw lost
            })
        }
        #expect(sent.values == ["\(ask.requestId) \(typedCode)"])
        #expect(lost.errorDescription == "The answer didn’t arrive. Check whether approving on another device was turned on before you try again.")
        #expect(setup.started == nil && !setup.confirming && setup.codes == nil && !setup.awaitsCode)
        // Any refusal but a code that did not match is the end of the setup too, in the server's words: the token ran out.
        try await setup.begin(password: "a password", twoStep: nil) { _, _ in enrolment }
        setup.approved(by: try await approvedAsk(setup))
        let refused = StepError.refused(.expired, "This took too long. Start again.")
        await #expect(throws: refused) { _ = try await setup.confirm(typed: typedCode, password: "a password", send: { _, _, _ in throw refused }) }
        #expect(setup.started == nil && !setup.awaitsCode && setup.codes == nil)
        // Turning the step on always comes back with the codes: an answer without them claims nothing.
        try await setup.begin(password: "a password", twoStep: nil) { _, _ in enrolment }
        setup.approved(by: try await approvedAsk(setup))
        await #expect(throws: StepError.lost(StepWords.lostTurnedOn)) { _ = try await setup.confirm(typed: typedCode, password: "a password", send: { _, _, _ in .added }) }
        #expect(setup.codes == nil)
        // Beside other methods, `added` is the answer.
        let beside = DeviceSetup(first: false, approvers: [laptop])
        beside.choose(laptop.id)
        try await beside.begin(password: "a password", twoStep: nil) { _, _ in enrolment }
        beside.approved(by: try await approvedAsk(beside))
        #expect(try await beside.confirm(typed: typedCode, password: "a password", send: { _, _, _ in .added }) == .added)
    }

    @Test func aSetupThatWasClosedConfirmsNothing() async throws {
        // Cancel was pressed just as the other device approved: the approval is heard of after the sheet let go.
        let setup = DeviceSetup(first: true, approvers: [laptop])
        setup.choose(laptop.id)
        try await setup.begin(password: "a password", twoStep: nil) { _, _ in enrolment }
        let ask = try await approvedAsk(setup)
        setup.approved(by: ask)
        #expect(setup.close())
        #expect(!setup.awaitsCode)
        let sent = Seen<String>()
        let send: DeviceSetup.Confirm = { _, id, _ in
            sent.add(id)
            return .turnedOn(codes)
        }
        await #expect(throws: CancellationError.self) { _ = try await setup.confirm(typed: typedCode, password: "a password", send: send) }
        // Nor does an approval heard of after the sheet let go bring the field back.
        setup.approved(by: ask)
        #expect(!setup.awaitsCode)
        await #expect(throws: CancellationError.self) { _ = try await setup.confirm(typed: typedCode, password: "a password", send: send) }
        #expect(sent.values.isEmpty)
        #expect(setup.codes == nil)
    }
}

@Suite struct DeviceMethodSettingsTests {
    private func status(
        _ methods: [[String: Any]], on: Bool = true, defaultKind: String? = nil, otherDevice: Any? = nil, approvers: [[String: Any]]? = nil
    ) throws -> TwoStepStatus {
        var body: [String: Any] = ["on": on, "methods": methods, "backupCodesLeft": 10, "totpFrozen": false, "defaultKind": defaultKind as Any? ?? NSNull()]
        if let otherDevice { body["otherDevice"] = otherDevice }
        if let approvers { body["approvers"] = approvers }
        return try #require(TwoStepStatus(body))
    }

    private let laptopRow: [String: Any] = ["id": "5b1c0d9e-8f7a-4c3b-9a2d-1e0f2a3b4c5d", "kind": "web", "name": "Maya’s Laptop", "createdAt": "2026-11-02T09:00:00.000Z"]

    private let app: [String: Any] = ["id": "a", "kind": "totp"]
    private let device: [String: Any] = ["id": "d", "kind": "device"]

    @Test func theRowSaysOnOffOrThatItNeedsAnotherDeviceAndOffersOnlyWhatCanBeDone() throws {
        // A server that does not know the method says nothing of it: no row at all.
        #expect(try !status([app]).showsDevice)
        // Off, with another device that could approve: Turn on, on a phone with a key of its own to ask with.
        let off = try status([app], otherDevice: true, approvers: [laptopRow])
        #expect(off.showsDevice && off.deviceValue == "Off")
        #expect(off.canTurnOnDevice(ownKey: true))
        #expect(!off.canTurnOnDevice(ownKey: false))
        // A server that names no device to choose: there is nothing the sheet could ask, so it is not offered.
        #expect(try !status([app], otherDevice: true).canTurnOnDevice(ownKey: true))
        // No other device signed in: said, and nothing to press.
        let alone = try status([], on: false, otherDevice: false)
        #expect(alone.showsDevice && alone.deviceValue == "Needs another device")
        #expect(!alone.canTurnOnDevice(ownKey: true))
        // A 1 is not the server's yes.
        #expect(try !status([app], otherDevice: 1).showsDevice)
        // On: its value, and never Turn on beside it.
        let on = try status([app, device], defaultKind: "totp", otherDevice: true)
        #expect(on.deviceValue == "On" && on.device?.id == "d")
        #expect(!on.canTurnOnDevice(ownKey: true))
    }

    @Test func theDevicesThatCouldApproveAreListedAsThePersonKnowsThem() throws {
        let read = try status([], on: false, otherDevice: true, approvers: [
            laptopRow,
            ["id": "9a2d1e0f-2a3b-4c5d-8f7a-5b1c0d9e4c3b", "kind": "android", "name": NSNull(), "createdAt": "2026-10-30T18:00:00.000Z"],
            ["id": "0f2a3b4c-5d5b-4c0d-9e8f-7a4c3b9a2d1e", "kind": NSNull(), "name": "   ", "createdAt": "never"],
            // No id: nothing could be asked of it.
            ["kind": "ios", "name": "iPhone", "createdAt": "2026-11-02T09:00:00.000Z"],
        ])
        #expect(read.approvers.map(\.id) == ["5b1c0d9e-8f7a-4c3b-9a2d-1e0f2a3b4c5d", "9a2d1e0f-2a3b-4c5d-8f7a-5b1c0d9e4c3b", "0f2a3b4c-5d5b-4c0d-9e8f-7a4c3b9a2d1e"])
        #expect(read.approvers.map(\.shownName) == ["Maya’s Laptop", "Unknown device", "Unknown device"])
        // Its kind in the Devices list's words, and when it was added.
        let day: (Date) -> String = { _ in "2 Nov" }
        #expect(read.approvers[0].line(day: day) == "A web browser · Added 2 Nov")
        #expect(read.approvers[1].line(day: day) == "Android phone · Added 2 Nov")
        #expect(read.approvers[2].line(day: day) == "")
        // A server that lists none (an older one): none.
        #expect(try status([], on: false, otherDevice: true).approvers.isEmpty)
    }

    @Test func theDefaultIsOfferedAmongWhateverKindsTheAccountHas() throws {
        let both = try status([app, device], defaultKind: "totp", otherDevice: true)
        #expect(both.choosing)
        #expect(both.isDefault(.totp) && !both.isDefault(.device))
        #expect(both.canMakeDefault(.device) && !both.canMakeDefault(.totp))
        // A kind the account has no method of cannot be made the default: the server refuses it.
        #expect(!both.canMakeDefault(.webauthn))
        #expect(StepKind.device.rawValue == "device")
        // The only method: nothing to choose, and turning it off is turning the step off.
        let only = try status([device], defaultKind: "device", otherDevice: true)
        #expect(!only.choosing && !only.isDefault(.device) && !only.canMakeDefault(.device))
        #expect(only.removesLast)
        #expect(!both.removesLast)
    }

    @Test func turningItOffSaysWhatTheServerSaidHappened() {
        #expect(TwoStep.removedWords(kind: "device", on: true) == "Approve on another device is off")
        #expect(TwoStep.removedWords(kind: "device", on: false) == "Two-step sign-in is off.")
    }

    @Test func theLogNamesAnotherDevice() {
        func words(_ kind: String, _ method: String? = nil) -> String { SecurityEvent(id: "e", kind: kind, method: method, deviceKind: nil, createdAt: nil).words }
        #expect(words("sign-in", "device") == "Signed in with your password and another device")
        #expect(words("step-failed", "device") == "Wrong answer to the second step, with another device")
        #expect(words("method-added", "device") == "Approve on another device turned on")
        #expect(words("method-removed", "device") == "Approve on another device turned off")
        #expect(words("default-changed", "device") == "Default changed to another device")
    }
}

extension OnFakeDrive {
    /* The requests themselves, against the stub server the other two-step requests use. */
    @Suite struct DeviceStepRequestTests {
        let origin = "https://step.test"

        func serve(_ server: StepServer) {
            StepServer.current = server
            let configuration = URLSessionConfiguration.ephemeral
            configuration.protocolClasses = [StepServerProtocol.self]
            Auth.testTransport = configuration
            Auth.testSession = SharedKeychain.Session(origin: origin, token: "session-token", userId: account)
            // One token for every test here: what an earlier one's 401 said of it is over.
            if let session = Auth.testSession { SessionVerdicts.lift(SessionVerdicts.suspensions(session), session) }
        }

        func done() { Auth.testSession = nil; Auth.testTransport = nil; StepServer.current = nil }

        /*
         * Files stored another session while this phone was about to describe itself. Fails if the request goes under that one:
         * its device would get a key that nobody keeps, since the key is kept for the session described.
         */
        @Test func aDeviceIsDescribedUnderItsOwnSessionOnly() async {
            let server = StepServer(500, "{}")
            serve(server)
            defer { done() }
            let described = SharedKeychain.Session(origin: origin, token: "described", userId: account)
            _ = try? await Devices.register(kind: "ios", name: "iPhone", signingPublicKey: "key", as: described)
            #expect(server.requests.map(\.path) == ["/api/auth/devices"])
            #expect(server.requests.first?.headers["Cookie"]?.hasSuffix("hushos-session=described") == true)
        }

        @Test func anAnswerSentBeforeTheApprovalLandedIsPendingNeverWrongAndNamesItsRequest() async throws {
            let server = StepServer(409, json: ["message": "Waiting for your other device.", "code": "step-pending"])
            serve(server)
            defer { done() }
            let pending = PendingSignIn(origin: origin, email: "maya@example.org", challenge: step([.device, .totp]), exportKey: Data(repeating: 1, count: 64))
            var thrown: Error?
            do { _ = try await Auth.answerStep(pending, proof: .device(requestId: "7C9E6679-7425-40DE-944B-E07FC1F90AE7"), by: .person) } catch { thrown = error }
            #expect(thrown as? StepError == .refused(.pending, "Waiting for your other device."))
            let sent = try #require(server.requests.first)
            #expect(sent.path == "/api/auth/login/two-step")
            #expect(sent.body["token"] as? String == token)
            #expect((sent.body["proof"] as? [String: String]) == ["kind": "device", "requestId": "7c9e6679-7425-40de-944b-e07fc1f90ae7"])
            #expect(sent.headers["Cookie"] == nil)
        }

        /* What a route answers when the step never gets to judge the answer: nothing at all, a gateway's page, the address's own 429. */
        static let noVerdict: [(status: Int, body: String)] = [(0, ""), (502, "<html>Bad gateway</html>"), (429, json(["message": "Too many requests. Try again in a moment."]))]
        static let stepRefused = "Your other device didn’t approve this. Try again, or use another way."

        @Test func aSignInThatGotNoVerdictAfterTheApprovalSendsTheSameRequestAgainAndAsksTheOtherDeviceForNothing() async throws {
            let requestId = "7c9e6679-7425-40de-944b-e07fc1f90ae7"
            let said = [AuthError.unreachable, StepWords.lostStep, "Too many requests. Try again in a moment."]
            for (first, words) in zip(Self.noVerdict, said) {
                // The approvals routes say the request is approved; the step route fails once, then gives the step's own refusal.
                let answered = Seen<Bool>()
                let server = StepServer(200, json: ["state": "approved", "approverKey": random32()])
                server.script = { body in
                    if body["commitment"] != nil { return (200, json(["requestId": requestId, "userId": account, "expiresAt": "2026-11-14T10:05:00.000Z"])) }
                    guard body["proof"] != nil else { return nil }
                    answered.add(true)
                    return answered.values.count == 1 ? (first.status, first.body) : (401, json(["message": Self.stepRefused, "code": "step-wrong"]))
                }
                serve(server)
                defer { done() }
                let pending = PendingSignIn(origin: origin, email: "maya@example.org", challenge: step([.device, .totp]), exportKey: Data(repeating: 1, count: 64))
                var screen = SignInStep(challenge: pending.challenge, passkeys: false)
                let ask = try await DeviceAsk.start(wire: .signIn(origin: origin), stepToken: token, purpose: "login", deviceSigningKey: random32(), name: "iPhone")
                // As the screen does it: the approval is the step's as its answer goes out, and what the answer throws is the step's to judge.
                let sent = Seen<StepAnswer>()
                var thrown: Error?
                do {
                    _ = try await ask.answered(every: .milliseconds(5)) { answer -> Bool in
                        sent.add(answer)
                        _ = try await Auth.answerStep(pending, proof: answer.proof, by: .person)
                        return true
                    }
                } catch { thrown = error }
                let answer = try #require(sent.values.first)
                screen.approved(answer)
                #expect(screen.failed(try #require(thrown), tried: .device, answer: answer) == nil, "\(first.status)")
                #expect(screen.notice == words, "\(first.status)")
                // The button now sends, and does not ask (SignInStepView asks the other device only while this is false).
                #expect(screen.sendsAgain, "\(first.status)")
                guard case .ready(let again)? = screen.press() else {
                    Issue.record("nothing to send again after \(first.status)")
                    continue
                }
                var refused: Error?
                do { _ = try await Auth.answerStep(pending, proof: again.proof, by: .person) } catch { refused = error }
                // One request to the other device, ever; the same request id answered the step both times.
                #expect(server.requests.filter { $0.method == "POST" && $0.path == "/api/auth/approvals" }.count == 1, "\(first.status)")
                let answers = server.requests.filter { $0.path == "/api/auth/login/two-step" }
                #expect(answers.count == 2, "\(first.status)")
                #expect(answers.allSatisfy { $0.body["token"] as? String == token && ($0.body["proof"] as? [String: String]) == ["kind": "device", "requestId": requestId] }, "\(first.status)")
                // The step judged it this time: the approval is gone, and the button asks the other device again.
                #expect(screen.failed(try #require(refused), tried: .device, answer: again) == nil, "\(first.status)")
                #expect(screen.fieldError == Self.stepRefused, "\(first.status)")
                #expect(!screen.deviceApproved && !screen.sendsAgain, "\(first.status)")
            }
        }

        @Test func aChangeThatGotNoVerdictKeepsItsApprovalAndCarriesTheSameRequestAgain() async throws {
            let requestId = "7c9e6679-7425-40de-944b-e07fc1f90ae7"
            for first in Self.noVerdict {
                let server = StepServer(first.status, first.body)
                serve(server)
                defer { done() }
                var change = StepUp(purpose: .twoStep)
                change.take(step([.device, .totp]))
                change.approved(ApprovedRequest(token: token, requestId: requestId))
                // The form's own button, pressed twice: each press sends what the step holds, as a change sends it.
                func press() async throws -> Error? {
                    guard case .ready(let answer)? = try change.prove() else { return nil }
                    do {
                        _ = try await Auth.call("/api/auth/two-step/backup-codes", method: "POST", body: ["twoStep": try answer.json()], whole: true, lost: StepWords.lostNewCodes)
                        return nil
                    } catch {
                        return error
                    }
                }
                for _ in 1 ... 2 {
                    let failure = try #require(try await press(), "\(first.status)")
                    // Not the step's: the form says it as its own error, and the step keeps its approval.
                    #expect(change.failed(failure) == .notStep, "\(first.status)")
                    #expect(change.deviceApproved, "\(first.status)")
                }
                // The step's own refusal ends that approval.
                server.status = 401
                server.body = Data(json(["message": Self.stepRefused, "code": "step-wrong"]).utf8)
                #expect(change.failed(try #require(try await press())) == .again, "\(first.status)")
                #expect(!change.deviceApproved, "\(first.status)")
                #expect(change.problem == Self.stepRefused, "\(first.status)")
                // Every one of the three carried the one approved request.
                #expect(server.requests.count == 3, "\(first.status)")
                #expect(server.requests.allSatisfy { (($0.body["twoStep"] as? [String: Any])?["proof"] as? [String: String]) == ["kind": "device", "requestId": requestId] }, "\(first.status)")
            }
        }

        @Test func aSignInsRequestsCarryNoSessionAndAChangesCarryItsOwn() async throws {
            let server = StepServer(200, json: ["state": "waiting"])
            server.script = { body in body["commitment"] == nil ? nil : (200, json(["requestId": "7c9e6679-7425-40de-944b-e07fc1f90ae7", "userId": account, "expiresAt": "2026-11-14T10:05:00.000Z"])) }
            serve(server)
            defer { done() }
            let signingIn = try await DeviceAsk.start(wire: .signIn(origin: origin), stepToken: token, purpose: "login", deviceSigningKey: random32(), name: "iPhone")
            #expect(try await signingIn.poll() == .waiting)
            #expect(server.requests.count == 2)
            #expect(server.requests.allSatisfy { $0.headers["Cookie"] == nil && $0.headers["Origin"] == origin })
            #expect(server.requests[0].method == "POST" && server.requests[0].path == "/api/auth/approvals")
            #expect(server.requests[1].method == "GET" && server.requests[1].path == "/api/auth/approvals/7c9e6679-7425-40de-944b-e07fc1f90ae7")
            #expect(server.requests[1].headers["x-step-token"] == token)
            #expect(server.requests[1].query == nil)
            // Signed in (a change, or turning the method on): the same routes, under this session and no other.
            let session = try #require(Auth.currentSession)
            let changing = try await DeviceAsk.start(wire: .signedIn(session), stepToken: token, purpose: "password", deviceSigningKey: random32(), name: "iPhone")
            _ = try await changing.poll()
            #expect(server.requests.suffix(2).allSatisfy { $0.headers["Cookie"] == "__Host-hushos-session=session-token" })
        }

        @Test func aStepForAChangeNamesAnotherDeviceOnlyWithAKeyToAskItWith() async throws {
            let reply = "{\"token\":\"\(token)\",\"methods\":[\"device\",\"totp\",\"backup\"],\"expiresAt\":\"2026-11-14T10:05:00.000Z\"}"
            serve(StepServer(200, reply))
            defer { done() }
            let memory = AdvertMemory([origin: true])
            let asked = try await TwoStep.challenge(.password, adverts: memory.adverts, linkHost: nil, device: true)
            #expect(asked?.methods == [.device, .totp, .backup])
            #expect(StepServer.current?.requests.last?.body["twoStepMethods"] as? [String] == ["device"])
            _ = try await TwoStep.challenge(.password, adverts: memory.adverts, linkHost: "step.test", device: true)
            #expect(StepServer.current?.requests.last?.body["twoStepMethods"] as? [String] == ["webauthn", "device"])
            // No device key for this account on the phone: it names none, so the server never lists it one.
            _ = try await TwoStep.challenge(.password, adverts: memory.adverts, linkHost: nil, device: false)
            #expect((StepServer.current?.requests.last?.body["twoStepMethods"] as? [String])?.isEmpty == true)
        }

        @Test func theSettingsAskForAnotherDeviceAndReadWhetherItCanBeTurnedOn() async throws {
            serve(StepServer(200, json: [
                "on": true, "backupCodesLeft": 9, "totpFrozen": false, "defaultKind": "device", "otherDevice": true,
                "approvers": [["id": "5b1c0d9e-8f7a-4c3b-9a2d-1e0f2a3b4c5d", "kind": "web", "name": "Maya’s Laptop", "createdAt": "2026-11-02T09:00:00.000Z"]],
                "methods": [["id": "d", "kind": "device", "name": NSNull(), "createdAt": "2026-11-14T09:30:00.000Z", "lastUsedAt": NSNull()], ["id": "a", "kind": "totp"]],
            ]))
            defer { done() }
            let read = try #require(try await TwoStep.status())
            #expect(StepServer.current?.requests.first?.query == "methods=webauthn,device")
            #expect(read.device?.id == "d" && read.otherDevice == true)
            #expect(read.approvers.map(\.shownName) == ["Maya’s Laptop"])
            #expect(read.isDefault(.device))
        }

        /* The removal behind the codes answered. A minute, for a Mac with every suite running on it. */
        @MainActor private func removalEnds(_ setup: DeviceSetup) async throws {
            let given = ContinuousClock.now + .seconds(60)
            while setup.removing == .running, .now < given { try await Task.sleep(for: .milliseconds(2)) }
        }

        @MainActor @Test func turningTheStepOnRemovesEveryOtherDeviceButTheOneThatApproved() async throws {
            // The password proof is an OPAQUE exchange with a real server; here it is given, and the request it goes in is the app's own.
            let remove: DeviceSetup.Remove = { password, keep in
                try await Devices.removeOthers(password: password, keep: keep, proof: { _, _ in ["attemptToken": "attempt", "finishLoginRequest": "finish"] })
            }
            func turnOn(first: Bool, ticked: Bool) async throws -> (StepServer, DeviceSetup, [Bool]) {
                let server = StepServer(200, json: ["removed": 2])
                server.script = { body in body["requestId"] == nil ? nil : (200, json(first ? ["backupCodes": codes] : ["added": true])) }
                serve(server)
                let setup = DeviceSetup(first: first, approvers: [laptop, tablet])
                setup.choose(tablet.id)
                setup.removeOthers = ticked
                try await setup.begin(password: "a password", twoStep: nil) { _, _ in enrolment }
                setup.approved(by: try await approvedAsk(setup))
                let ended = Seen<Bool>()
                _ = try await setup.confirm(typed: typedCode, password: "a password", remove: remove, removal: { ended.add($0) })
                // The codes are there before the removal has answered: it runs behind them.
                if first { #expect(setup.codes == codes) }
                try await removalEnds(setup)
                return (server, setup, ended.values)
            }
            defer { done() }
            let (server, setup, ended) = try await turnOn(first: true, ticked: true)
            // The removal itself, and only one: not whatever came last, which may be a late request of something else on this phone.
            let removals = server.requests.filter { $0.method == "DELETE" }
            let sent = try #require(removals.first, "asked for: \(server.requests.map { "\($0.method) \($0.path)" })")
            #expect(removals.count == 1 && sent.path == "/api/auth/devices/others")
            // Every other device but the chosen one: it approved, and it is the method.
            #expect(sent.body["keep"] as? String == tablet.id)
            #expect(sent.body["attemptToken"] as? String == "attempt" && sent.body["finishLoginRequest"] as? String == "finish")
            #expect(sent.headers["Cookie"] == "__Host-hushos-session=session-token")
            #expect(ended == [true] && setup.removing == .no)
            // Unticked, nothing is removed; and a method added beside others never removes a device, whatever the box said.
            let (unticked, _, _) = try await turnOn(first: true, ticked: false)
            #expect(unticked.requests.allSatisfy { $0.method != "DELETE" })
            let (beside, _, _) = try await turnOn(first: false, ticked: true)
            #expect(beside.requests.allSatisfy { $0.method != "DELETE" })
            // A removal that fails is a notice, and never costs the codes.
            let failing = DeviceSetup(first: true, approvers: [laptop])
            failing.choose(laptop.id)
            try await failing.begin(password: "a password", twoStep: nil) { _, _ in enrolment }
            failing.approved(by: try await approvedAsk(failing))
            let failed = Seen<Bool>()
            _ = try await failing.confirm(typed: typedCode, password: "a password", send: { _, _, _ in .turnedOn(codes) }, remove: { _, _ in throw AuthError.message("no") }, removal: { failed.add($0) })
            try await removalEnds(failing)
            #expect(failed.values == [false] && failing.removing == .failed && failing.codes == codes)
            // Without a device to keep, the plain removal carries none.
            let plain = StepServer(200, json: ["removed": 1])
            serve(plain)
            _ = try await Devices.removeOthers(password: "a password", keep: nil, proof: { _, _ in ["attemptToken": "attempt", "finishLoginRequest": "finish"] })
            #expect(plain.requests.last?.body["keep"] == nil)
            #expect(StepWords.othersButApprover == "All but this one and the one that approves. They’ll need to sign in again.")
        }

        @MainActor @Test func theApprovalAloneSendsNoConfirmationAndTheTypedCodeGoesWithIt() async throws {
            // The requests as the app itself makes them: the stub answers what would turn the step on, if it were asked.
            let server = StepServer(200, json: ["backupCodes": codes])
            serve(server)
            defer { done() }
            let setup = DeviceSetup(first: true, approvers: [laptop])
            setup.choose(laptop.id)
            setup.removeOthers = false
            try await setup.begin(password: "a password", twoStep: nil) { _, _ in enrolment }
            let ask = try await approvedAsk(setup)
            // The chosen device approved, and the setup hears of it. Someone with the password, signed in under the
            // name of the owner's device, can get this far: it turns nothing on, and nothing is sent.
            setup.approved(by: ask)
            try await Task.sleep(for: .milliseconds(40))
            #expect(server.requests.isEmpty)
            #expect(setup.awaitsCode && !setup.confirming && setup.codes == nil && setup.started == enrolment)
            // The code that device shows, typed here as people type: now the confirmation goes, once, with the code as written.
            #expect(try await setup.confirm(typed: loosely(typedCode), password: "a password") == .turnedOn)
            #expect(server.requests.count == 1)
            let sent = try #require(server.requests.first)
            #expect(sent.method == "POST" && sent.path == "/api/auth/two-step/device/\(enrolment.id)/confirm")
            #expect(Set(sent.body.keys) == ["token", "requestId", "code"])
            #expect(sent.body["token"] as? String == token && sent.body["requestId"] as? String == ask.requestId)
            #expect(sent.body["code"] as? String == typedCode)
            #expect(setup.codes == codes)
        }

        @Test func turningItOnIsConfirmedOnlyByTheServersOwnTwoAnswers() async throws {
            let started = DeviceEnrolment(id: "5b1c0d9e-8f7a-4c3b-9a2d-1e0f2a3b4c5d", token: token)
            let request = "7c9e6679-7425-40de-944b-e07fc1f90ae7"
            defer { done() }
            serve(StepServer(200, json: ["backupCodes": ["7KQ2M-9XD4P", "AAAAA-BBBBB"]]))
            #expect(try await TwoStep.confirmDevice(started, requestId: request, code: "47 river") == .turnedOn(["7KQ2M-9XD4P", "AAAAA-BBBBB"]))
            let sent = try #require(StepServer.current?.requests.first)
            #expect(sent.method == "POST" && sent.path == "/api/auth/two-step/device/5b1c0d9e-8f7a-4c3b-9a2d-1e0f2a3b4c5d/confirm")
            #expect(sent.body["token"] as? String == token && sent.body["requestId"] as? String == request)
            #expect(sent.body["code"] as? String == "47 river")
            serve(StepServer(200, json: ["added": true]))
            #expect(try await TwoStep.confirmDevice(started, requestId: request, code: "47 river") == .added)
            // Not approved yet: nothing changed, and the wait goes on.
            serve(StepServer(409, json: ["message": "Waiting for your other device.", "code": "step-pending"]))
            await #expect(throws: StepError.refused(.pending, "Waiting for your other device.")) { _ = try await TwoStep.confirmDevice(started, requestId: request, code: "47 river") }
            // The code was not the one the approving device drew: the server's word for it, and its words.
            serve(StepServer(409, json: ["message": "That code didn’t match, so nothing was turned on.", "code": "device-code"]))
            await #expect(throws: notTheCode) { _ = try await TwoStep.confirmDevice(started, requestId: request, code: "47 river") }
            // Anything else with a 200 says nothing either way.
            for body in ["{}", "{\"added\":false}", "{\"error\":\"proxy\"}", "{\"backupCodes\":[]}", "<html>"] {
                serve(StepServer(200, body))
                await #expect(throws: StepError.lost(StepWords.lostDeviceOn), "\(body)") { _ = try await TwoStep.confirmDevice(started, requestId: request, code: "47 river") }
            }
        }
    }
}

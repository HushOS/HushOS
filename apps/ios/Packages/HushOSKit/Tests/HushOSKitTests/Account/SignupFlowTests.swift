import Foundation
import Testing
@testable import HushOSKit

/*
 * Sign-up's steps against answers that come late, out of turn or not at all: the rules the web's code-flow has.
 * Each request waits until the test answers it.
 */
@MainActor @Suite struct SignupFlowTests {
    let origin = "https://signup.test"
    let maya = "maya@example.org"

    /* The requests under way, answered by hand, in the order they were made. */
    @MainActor final class Server {
        enum Asked: Equatable { case send(String), check(handle: String, code: String), open(String) }
        private(set) var asked: [Asked] = []
        private var waiting: [(Result<Any?, Error>) -> Void] = []

        private func ask(_ what: Asked) async throws -> Any? {
            asked.append(what)
            nonisolated(unsafe) let answer: Any? = try await withCheckedThrowingContinuation { going in
                waiting.append { nonisolated(unsafe) let result = $0; going.resume(with: result) }
            }
            return answer
        }
        func sending(_ email: String) async throws -> String? { try await ask(.send(email)) as? String }
        func checking(_ handle: String, _ code: String) async throws -> SignupEnrollment { try await ask(.check(handle: handle, code: code)) as! SignupEnrollment }
        func opening(_ token: String) async throws -> SignupEnrollment { try await ask(.open(token)) as! SignupEnrollment }

        nonisolated var requests: SignupFlow.Requests {
            .init(send: { try await self.sending($1) }, check: { try await self.checking($2, $3) }, open: { try await self.opening($1) }, settle: {})
        }

        /* Everything already started has run as far as it can. */
        func quiet() async { for _ in 0 ..< 50 { await Task.yield() } }
        func answer(_ result: Result<Any?, Error>) async {
            await quiet()
            guard !waiting.isEmpty else { Issue.record("nothing was asked"); return }
            waiting.removeFirst()(result)
            await quiet()
        }
    }

    func enrollment(_ token: String) -> SignupEnrollment { SignupEnrollment(email: maya, origin: origin, token: token) }
    let wrong = SignupCodeRefusal.again("That isn’t the code. Check the newest email.")

    /* At "Enter the code", with the handle the email came with. */
    func atCode(_ server: Server, handle: String = "first") async -> SignupFlow {
        let flow = SignupFlow(requests: server.requests)
        Task { await flow.send(to: maya, origin: origin) }
        await server.answer(.success(handle))
        #expect(flow.step == .code)
        return flow
    }

    /* As the field does it. */
    func type(_ text: String, into flow: SignupFlow) { if flow.type(text) { Task { await flow.check() } } }

    @Test func theSixthDigitSendsTheCodeOnceAndOpensTheDetails() async {
        let server = Server()
        let flow = await atCode(server)
        type("48210", into: flow)
        await server.quiet()
        #expect(server.asked.count == 1)
        // Pasted with a space, and the field reporting itself again while it is checked.
        type("482 107", into: flow)
        await server.quiet()
        type("482107", into: flow)
        Task { await flow.check() }
        await server.quiet()
        await server.answer(.success(enrollment("e")))
        #expect(server.asked == [.send(maya), .check(handle: "first", code: "482107")])
        #expect(flow.step == .details(enrollment("e")))
        // The handle is spent with it: nothing left over can be checked again.
        Task { await flow.check() }
        await server.quiet()
        #expect(server.asked.count == 2)
    }

    @Test func aWrongCodeEmptiesTheFieldAndIsSaidEachTime() async {
        let server = Server()
        let flow = await atCode(server)
        for time in 1 ... 2 {
            type("000000", into: flow)
            await server.answer(.failure(wrong))
            #expect(flow.step == .code && flow.code.isEmpty && flow.refusals == time)
            #expect(flow.wrong == "That isn’t the code. Check the newest email.")
        }
        type("4", into: flow)
        #expect(flow.wrong.isEmpty)
    }

    @Test func aRequestThatDidNotGetThroughKeepsTheDigits() async {
        let server = Server()
        let flow = await atCode(server)
        type("482107", into: flow)
        await server.answer(.failure(AuthError.message(AuthError.unreachable)))
        #expect(flow.code == "482107" && flow.failed == AuthError.unreachable && flow.wrong.isEmpty)
        Task { await flow.check() }
        await server.answer(.success(enrollment("e")))
        #expect(flow.step == .details(enrollment("e")))
    }

    @Test func aCodeThatCanNoLongerDoItLeavesTheLink() async {
        let server = Server()
        let flow = await atCode(server)
        type("482107", into: flow)
        await server.answer(.failure(SignupCodeRefusal.linkOnly("Too many wrong codes. Open the link in the email instead.")))
        #expect(flow.step == .inbox && flow.note == "Too many wrong codes. Open the link in the email instead.")
        #expect(flow.address == maya)
        // A new email brings a new code.
        Task { await flow.sendAgain() }
        await server.answer(.success("second"))
        #expect(flow.step == .code && flow.note.isEmpty)
    }

    @Test func anEmailWithoutACodeShowsTheInbox() async {
        let server = Server()
        let flow = SignupFlow(requests: server.requests)
        Task { await flow.send(to: maya, origin: origin) }
        await server.answer(.success(nil))
        #expect(flow.step == .inbox && flow.address == maya)
    }

    @Test func digitsTypedWhileANewCodeIsOnItsWayGoWithTheNewOne() async {
        let server = Server()
        let flow = await atCode(server)
        type("1234", into: flow)
        Task { await flow.sendAgain() }
        await server.quiet()
        // The old email's digits don't wait to be completed by the new one's.
        #expect(flow.code.isEmpty)
        type("482107", into: flow)
        await server.quiet()
        #expect(server.asked.count == 2)
        await server.answer(.success("second"))
        #expect(server.asked.last == .check(handle: "second", code: "482107"))
    }

    @Test func aRefusedNewCodeLeavesTheOldOneGood() async {
        let server = Server()
        let flow = await atCode(server)
        Task { await flow.sendAgain() }
        await server.quiet()
        type("482107", into: flow)
        await server.answer(.failure(AuthError.message("Too many emails. Try again in an hour.")))
        #expect(flow.step == .code && flow.failed == "Too many emails. Try again in an hour." && flow.code == "482107")
        Task { await flow.check() }
        await server.quiet()
        #expect(server.asked.last == .check(handle: "first", code: "482107"))
    }

    @Test func anAnswerForAnAddressLeftBehindIsDropped() async {
        let server = Server()
        let flow = await atCode(server)
        type("482107", into: flow)
        await server.quiet()
        flow.leave()
        Task { await flow.send(to: "other@example.org", origin: origin) }
        await server.quiet()
        await server.answer(.success(enrollment("old")))
        #expect(flow.step == .email && flow.doing == .sending)
        await server.answer(.success("new"))
        #expect(flow.step == .code && flow.address == "other@example.org" && flow.code.isEmpty)
    }

    @Test func theServerOfAnEmailThatWentOutIsHeardEvenAfterLeaving() async {
        let server = Server()
        var heard: [String] = []
        let flow = SignupFlow(requests: server.requests) { heard.append($0) }
        Task { await flow.send(to: maya, origin: origin) }
        await server.quiet()
        flow.leave()
        await server.answer(.success("first"))
        #expect(heard == [origin] && flow.step == .email)
        Task { await flow.send(to: maya, origin: "https://other.test") }
        await server.answer(.failure(AuthError.message(AuthError.unreachable)))
        #expect(heard == [origin])
    }

    @Test func theLinkOpensTheDetailsAfterTheAppWasStopped() async {
        let server = Server()
        let flow = SignupFlow(requests: server.requests)
        Task { await flow.openLink("token", origin: origin) }
        await server.quiet()
        #expect(flow.step == .openingLink)
        await server.answer(.success(enrollment("e")))
        #expect(flow.step == .details(enrollment("e")))
        // The same link, delivered or tapped again: its token is spent, and the details stand.
        Task { await flow.openLink("token", origin: origin) }
        await server.quiet()
        #expect(server.asked == [.open("token")] && flow.note.isEmpty)
    }

    @Test func aLinkWaitsForTheCodeBeingChecked() async {
        let server = Server()
        let flow = await atCode(server)
        type("482107", into: flow)
        await server.quiet()
        Task { await flow.openLink("token", origin: origin) }
        await server.quiet()
        #expect(server.asked.last == .check(handle: "first", code: "482107"))
        await server.answer(.success(enrollment("by code")))
        #expect(server.asked.last == .open("token"))
        // The code was used, so its email's link is spent: said over the details, which stay.
        await server.answer(.failure(AuthError.message("This link has expired or was already used.")))
        #expect(flow.step == .details(enrollment("by code")) && flow.note == "Your email is already confirmed.")
    }

    @Test func aLinkThatWaitedOpensAfterTheOneBeforeItWasLeft() async {
        let server = Server()
        let flow = SignupFlow(requests: server.requests)
        Task { await flow.openLink("one", origin: origin) }
        await server.quiet()
        Task { await flow.openLink("two", origin: origin) }
        await server.quiet()
        flow.leave()
        await server.answer(.success(enrollment("one")))
        #expect(server.asked == [.open("one"), .open("two")])
    }

    /* By Cancel, or by a reset link that took its place: what is under way then is no one's either. */
    @Test func aLinkThatWaitedIsNotSpentAfterSignUpWasLeft() async {
        for left in [SignupFlow.close, SignupFlow.end] {
            let server = Server()
            let flow = SignupFlow(requests: server.requests)
            Task { await flow.openLink("one", origin: origin) }
            await server.quiet()
            Task { await flow.openLink("two", origin: origin) }
            await server.quiet()
            left(flow)()
            await server.answer(.success(enrollment("one")))
            #expect(server.asked == [.open("one")])
            #expect(flow.step != .details(enrollment("one")))
        }
    }

    /* A password typed for one address must never make the account of another. */
    @Test func anotherConfirmedAddressStartsTheNameAndPasswordAgain() async {
        let server = Server()
        let flow = await atCode(server)
        type("482107", into: flow)
        await server.answer(.success(enrollment("by code")))
        let form = flow.form
        Task { await flow.openLink("dead", origin: origin) }
        await server.answer(.failure(AuthError.message("This link has expired or was already used.")))
        #expect(flow.form == form)
        // The same address again, by a newer email: what was typed is still for it.
        Task { await flow.openLink("newer", origin: origin) }
        await server.answer(.success(enrollment("newer")))
        #expect(flow.step == .details(enrollment("newer")) && flow.form == form)
        Task { await flow.openLink("another", origin: origin) }
        await server.answer(.success(SignupEnrollment(email: "other@example.org", origin: origin, token: "o")))
        #expect(flow.form != form)
    }

    @Test func aDeadLinkLeavesTheCodeToType() async {
        let server = Server()
        let flow = await atCode(server)
        type("48", into: flow)
        Task { await flow.openLink("token", origin: origin) }
        await server.answer(.failure(AuthError.message("This link has expired or was already used.")))
        #expect(flow.step == .code && flow.failed == "This link has expired. Type the code from the email.")
        type("482107", into: flow)
        await server.quiet()
        #expect(server.asked.last == .check(handle: "first", code: "482107"))
    }

    @Test func aLinkThatFailedCanBeTriedAgain() async {
        let server = Server()
        let flow = SignupFlow(requests: server.requests)
        Task { await flow.openLink("token", origin: origin) }
        await server.answer(.failure(AuthError.message(AuthError.unreachable)))
        #expect(flow.step == .linkFailed(AuthError.unreachable))
        Task { await flow.openLink("token", origin: origin) }
        await server.answer(.success(enrollment("e")))
        #expect(flow.step == .details(enrollment("e")))
    }

    @Test func noLinkReplacesTheDetailsAnAccountIsBeingMadeFrom() async {
        let server = Server()
        let flow = SignupFlow(requests: server.requests)
        Task { await flow.openLink("one", origin: origin) }
        await server.answer(.success(enrollment("one")))
        Task { await flow.openLink("two", origin: origin) }
        await server.quiet()
        flow.creating = true
        await server.answer(.success(enrollment("two")))
        #expect(flow.step == .details(enrollment("one")))
    }
}

extension OnFakeDrive {
    /* What sign-up's requests send, and which page each answer asks for. */
    @Suite struct SignupRequestsTests {
        let cookie = "__Host-hushos-enrollment=the-token; Path=/; HttpOnly; Secure"
        let verified: [String: Any] = ["enrollment": ["purpose": "register", "email": "maya@example.org"]]

        func check(_ reply: ScriptedServer.Reply) async throws -> SignupEnrollment {
            try await ScriptedServer { _, _, _ in reply }.whileServing {
                try await Auth.verifySignupCode(origin: "https://signup.test", email: "maya@example.org", handle: "h", code: "482107")
            }
        }

        @Test func anEmailIsAskedForWithACodeAndTheAppsLink() async throws {
            for handle in ["h", nil] {
                let server = ScriptedServer { _, _, _ in ScriptedServer.ok(["message": "Sent."].merging(handle.map { ["handle": $0] } ?? [:]) { $1 }) }
                let got = try await server.whileServing { try await Auth.requestSignupEmail(origin: "https://signup.test", email: "maya@example.org") }
                #expect(got == handle)
                let sent = try #require(server.sent(to: "/api/auth/register/email").first)
                #expect(sent["app"] as? Bool == true && sent["code"] as? Bool == true)
            }
        }

        @Test func aRightCodeIsTheEnrollmentItsCookieCarries() async throws {
            let made = try await check(ScriptedServer.ok(verified, cookie: cookie))
            #expect(made == SignupEnrollment(email: "maya@example.org", origin: "https://signup.test", token: "the-token"))
        }

        @Test(arguments: [
            (400, "code-wrong", false), (409, "code-over", false), (429, "code-limited", true), (409, "code-unavailable", true),
        ])
        func eachRefusalAsksForItsPage(status: Int, code: String, linkOnly: Bool) async {
            await #expect(throws: linkOnly ? SignupCodeRefusal.linkOnly("Why.") : .again("Why.")) { try await check(ScriptedServer.refused(status, "Why.", code: code)) }
        }

        @Test func aServerFromBeforeCodesLeavesTheLink() async {
            await #expect(throws: SignupCodeRefusal.linkOnly("Codes don’t work right now. Open the link in the email instead.")) { try await check(ScriptedServer.refused(404, "Not found.")) }
        }

        /* The limit every route has is not the code's own: another try is still worth it. */
        @Test func anyOtherRefusalIsNotTheCodes() async {
            await #expect(throws: AuthError.message("Too many attempts. Please try again in 15 minutes.")) {
                try await check(ScriptedServer.refused(429, "Too many attempts. Please try again in 15 minutes."))
            }
        }
    }
}

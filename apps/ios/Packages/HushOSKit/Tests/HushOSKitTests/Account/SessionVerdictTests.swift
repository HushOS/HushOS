import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

/*
 * What the server said of a session, shared by the app and its extensions, and the app's question whether the one in use still
 * stands (SessionWatch). Each fails on its defect.
 */
extension OnFakeDrive {
    @Suite struct SessionVerdictTests {
        private static func session(_ token: String = "a") -> SharedKeychain.Session { .init(origin: "https://hushos.test", token: token, userId: "u1") }

        private func shared<T>(_ body: () async throws -> T) async rethrows -> T {
            let home = FileManager.default.temporaryDirectory.appendingPathComponent("sessions-\(UUID().uuidString)", isDirectory: true)
            defer { try? FileManager.default.removeItem(at: home) }
            return try await SessionVerdicts.$home.withValue(home) { try await body() }
        }

        /*
         * The app last heard the session is good; then one of its extensions asks for a folder and is refused. The session is over
         * for every process from there: nothing opens under it, network or not, and an older "good" landing late changes
         * nothing. Another session of the same account is another matter. Fails if the refusal stays with whoever heard it
         * (the app opened its cached drive on a session Files had been told was over).
         */
        @Test func aRefusalAnExtensionHearsEndsTheSessionForTheAppToo() async throws {
            try await shared {
                let server = try FakeDrive()
                let vault = try await AttributesTests().readyVault(server)
                SessionVerdicts.record(.good, server.session)
                #expect(SharedKeychain.inUse(server.session) == server.session)
                server.intercept = { _, _, _ in (401, ["message": "Sign in to HushOS to see your files."]) }
                await #expect(throws: DriveAPIError.self) { _ = try await vault.listChildren(of: server.a) }
                #expect(SessionVerdicts.of(server.session) == .refused && SharedKeychain.inUse(server.session) == nil)
                SessionVerdicts.record(.good, server.session)
                #expect(SharedKeychain.inUse(server.session) == nil)
                #expect(SharedKeychain.inUse(Self.session("next")) != nil)
            }
        }

        /* The same for a batch's and a family's requests, which read their own replies. A 401 that isn't the server's own (a proxy's page) ends nothing for good. */
        @Test func onlyTheServersOwnRefusalCounts() async throws {
            try await shared {
                let session = Self.session()
                SessionVerdicts.record(.good, session)
                SessionVerdicts.heard(401, Data("<html>Sign in to the network</html>".utf8), session)
                SessionVerdicts.heard(401, Data("{}".utf8), session)
                SessionVerdicts.heard(403, Data(#"{"message":"You can’t change this."}"#.utf8), session)
                #expect(SessionVerdicts.of(session) == .good)
                SessionVerdicts.heard(401, Data(#"{"message":"Sign in again."}"#.utf8), session)
                #expect(SessionVerdicts.of(session) == .refused)
                // Then the server says why, and that stands whoever hears less later.
                SessionVerdicts.record(.removed, session)
                SessionVerdicts.record(.refused, session)
                #expect(SessionVerdicts.of(session) == .removed)
            }
        }

        // MARK: The question

        @MainActor final class Phone {
            var stored: SharedKeychain.Session? = session()
            var answers: [Auth.SessionCheck?]
            var asked = 0
            var signIns = 0
            var editorOpen = false
            var done: [String] = []
            /* Runs while the question is out. */
            var meanwhile: (() -> Void)?

            private(set) var watch: SessionWatch!

            init(_ answers: [Auth.SessionCheck?]) {
                self.answers = answers
                watch = SessionWatch(.init(
                    check: { [unowned self] _ in
                        asked += 1
                        await Task.yield()
                        meanwhile?()
                        // Still out while whatever that began runs.
                        for _ in 0 ..< 10 { await Task.yield() }
                        guard !self.answers.isEmpty, let answer = self.answers.removeFirst() else { throw URLError(.timedOut) }
                        return answer
                    },
                    stored: { [unowned self] in stored }, signIns: { [unowned self] in signIns }, editorOpen: { [unowned self] in editorOpen },
                    stands: { [unowned self] _, user, _ in done.append("stands \(user.name)") },
                    ended: { [unowned self] _ in done.append("ended") },
                    removed: { [unowned self] _ in done.append("removed") }
                ))
            }
        }

        private static let maya = Auth.SessionCheck.signedIn(SessionUser(id: "u1", name: "Maya", email: "maya@example.com", credentialVersion: 1, role: "member"), nil)

        /* The phone was removed and the server says so, and then the connection goes: wiped on that one answer. Fails if it is asked again before it is believed. */
        @Test @MainActor func theFirstAnswerThatThisPhoneWasRemovedIsEnough() async {
            let phone = Phone([.removed, nil])
            await phone.watch.ask(Self.session())
            #expect(phone.done == ["removed"] && phone.asked == 1)
        }

        /*
         * The session ended while an editor is open, and nothing answers after: the drive stays under the editor, and closes as it
         * leaves, once, without asking again. Fails if the answer is dropped for the editor (closing it went back to the files),
         * or if the editor is closed under the person.
         */
        @Test @MainActor func aSessionThatEndedUnderAnEditorClosesTheDriveAsItLeaves() async {
            let phone = Phone([.ended])
            phone.editorOpen = true
            await phone.watch.ask(Self.session())
            #expect(phone.done.isEmpty)
            phone.editorOpen = false
            phone.watch.editorLeft()
            phone.watch.editorLeft()
            #expect(phone.done == ["ended"] && phone.asked == 1)
        }

        /* Signed in again before the editor left: that session is someone's, and its drive isn't closed for the old one's end. */
        @Test @MainActor func anotherSessionSinceIsNeverClosedForTheOldOnesEnd() async {
            let phone = Phone([.ended])
            phone.editorOpen = true
            await phone.watch.ask(Self.session())
            phone.stored = Self.session("next")
            phone.editorOpen = false
            phone.watch.editorLeft()
            #expect(phone.done.isEmpty)
        }

        /*
         * No answer at the launch: the question stays open, is asked again when the network is back, and is done with once
         * answered. Fails if one timeout gives up for the run (a phone removed meanwhile kept its drive; a good account kept
         * reading "Signed in"), or if an answered one is asked again at every look.
         */
        @Test @MainActor func aQuestionWithoutAnAnswerIsAskedAgainUntilThereIsOne() async {
            let phone = Phone([nil, nil, Self.maya])
            await phone.watch.ask(Self.session())
            #expect(phone.done.isEmpty)
            await phone.watch.again()
            await phone.watch.again()
            #expect(phone.done == ["stands Maya"] && phone.asked == 3)
            await phone.watch.again()
            #expect(phone.asked == 3)
        }

        /* Back on the network while the first request still hangs: asked again as soon as that one gives up, not at the next look. */
        @Test @MainActor func reconnectingWhileItIsOutAsksOnceMoreAfter() async {
            let phone = Phone([nil, .ended])
            phone.meanwhile = { [weak phone] in
                phone?.meanwhile = nil
                Task { await phone?.watch.again() }
            }
            await phone.watch.ask(Self.session())
            // The second request is the first's own afterthought: nothing else asks.
            for _ in 0 ..< 100 where phone.done.isEmpty { await Task.yield() }
            #expect(phone.done == ["ended"] && phone.asked == 2)
        }

        /* A sign-in begun while the question was out: whatever it answers is about nobody any more. */
        @Test @MainActor func anAnswerFromBeforeASignInDoesNothing() async {
            for answer in [Auth.SessionCheck.removed, .ended] {
                let phone = Phone([answer])
                phone.meanwhile = { [weak phone] in phone?.signIns += 1 }
                await phone.watch.ask(Self.session())
                #expect(phone.done.isEmpty)
            }
        }
    }
}

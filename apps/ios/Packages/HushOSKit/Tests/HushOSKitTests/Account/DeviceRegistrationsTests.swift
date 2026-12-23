import Foundation
import Testing
@testable import HushOSKit

/* A sign-in goes on while its device is registered (DeviceRegistrations). */
@Suite struct DeviceRegistrationsTests {
    let session = SharedKeychain.Session(origin: "https://registrations.test", token: "t", userId: "3b241101-e2bb-4255-8caf-4136c566a962")

    /*
     * The key another device approved is the one registered, though a session check meets the same unregistered device before
     * the server answered; and what reads the outcome waits for it. Fails if a second key goes out beside the first (the
     * server keeps whichever comes first), or if the device list is read as if this phone had none.
     */
    @Test func oneRegistrationIsOutForASessionAndItsReadersWait() async throws {
        let registrations = DeviceRegistrations()
        let sent = HookLog<String>()
        let (answer, gate) = AsyncStream.makeStream(of: Void.self)
        let signIn = await registrations.begin(session.tag) {
            for await _ in answer { break }
            sent.add("approved key")
        }
        let check = await registrations.begin(session.tag) { sent.add("another key") }
        // Another session's waits for nothing here.
        await registrations.settled(SharedKeychain.Session(origin: session.origin, token: "u", userId: session.userId))
        await registrations.settled(nil)
        #expect(sent.all.isEmpty)
        let list = Task { await registrations.settled(session); sent.add("list") }
        gate.yield()
        await list.value
        try await signIn.value
        try await check.value
        #expect(sent.all == ["approved key", "list"])
    }

    /* One that failed is no longer out: the next look at the session tries again, and its error is that caller's to hear. */
    @Test func aFailedRegistrationIsTriedAgain() async throws {
        struct Lost: Error {}
        let registrations = DeviceRegistrations()
        await #expect(throws: Lost.self) { try await registrations.begin(session.tag) { throw Lost() }.value }
        await registrations.settled(session)
        let sent = HookLog<String>()
        try await registrations.begin(session.tag) { sent.add("again") }.value
        #expect(sent.all == ["again"])
    }
}

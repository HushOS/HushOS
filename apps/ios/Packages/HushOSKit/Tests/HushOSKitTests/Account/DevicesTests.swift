import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

/*
 * The device key at sign-in and the replies the device list depends on
 * (docs/devices-design.md, step 1). The proof goes only with the account the
 * key was made for and holds for its own attempt only; a removed device is told
 * apart from one whose session merely ended; a device that never described
 * itself decodes rather than failing the whole list.
 */
@Suite struct DevicesTests {
    let user = "0b7f1c2e-3d4a-4b5c-8d6e-7f8091a2b3c4"
    let device = "5b1c0d9e-8f7a-4c3b-9a2d-1e0f2a3b4c5d"

    func identity(for email: String) throws -> (SharedKeychain.DeviceIdentity, DeviceSigningKey) {
        let key = try deviceSigningCreate()
        let stored = SharedKeychain.DeviceIdentity(
            userId: user, emailHash: deviceEmailHash(email: email), deviceId: device, seed: base64urlEncode(bytes: key.seed)
        )
        return (stored, key)
    }

    @Test func aKeyMadeForAnotherEmailSendsNoProof() throws {
        let (stored, _) = try identity(for: "maya@example.com")
        #expect(Auth.deviceProof(identity: stored, email: "sam@example.com", attemptToken: "attempt") == nil)
        #expect(Auth.deviceProof(identity: nil, email: "maya@example.com", attemptToken: "attempt") == nil)
    }

    @Test func theProofForItsOwnEmailNamesTheDeviceAndHoldsForThatAttemptOnly() throws {
        let (stored, key) = try identity(for: "maya@example.com")
        // Typed with other case and spaces: the same account.
        let proof = try #require(Auth.deviceProof(identity: stored, email: " Maya@Example.com ", attemptToken: "attempt-1"))
        #expect(proof["id"] == device)
        let signature = try base64urlDecode(value: try #require(proof["signature"]))
        #expect(deviceSessionVerify(publicKey: key.publicKey, userId: user, deviceId: device, attemptToken: "attempt-1", signature: signature))
        #expect(!deviceSessionVerify(publicKey: key.publicKey, userId: user, deviceId: device, attemptToken: "attempt-2", signature: signature))
    }

    @Test func theSessionReplyTellsARemovedDeviceFromAnEndedSession() throws {
        let signedIn = Data(#"{"user":{"id":"u","name":"Maya","email":"m@x","credentialVersion":2,"role":"member"},"device":{"id":"d","registered":false}}"#.utf8)
        #expect(try Auth.SessionCheck(body: signedIn) == .signedIn(
            SessionUser(id: "u", name: "Maya", email: "m@x", credentialVersion: 2, role: "member"), SessionDevice(id: "d", registered: false)
        ))
        #expect(try Auth.SessionCheck(body: Data(#"{"user":null,"device":null,"removed":true}"#.utf8)) == .removed)
        #expect(try Auth.SessionCheck(body: Data(#"{"user":null,"device":null}"#.utf8)) == .ended)
    }

    @Test func aDeviceThatNeverDescribedItselfDecodesAsUnknown() throws {
        let body = #"""
        [{"id":"a","kind":"ios","name":"Maya’s iPhone","approvedBy":"enrolment","approvedByDeviceId":null,"createdAt":"2026-10-16T10:00:00.000Z","lastSeenAt":"2026-10-16T10:05:00.000Z","current":true,"signedIn":true},
         {"id":"b","kind":null,"name":null,"approvedBy":"existing","approvedByDeviceId":null,"createdAt":"2026-10-01T10:00:00.000Z","lastSeenAt":"2026-10-02T10:00:00.000Z","current":false,"signedIn":false}]
        """#
        let devices = try JSONDecoder().decode([AccountDevice].self, from: Data(body.utf8))
        #expect(devices.map(\.label) == ["Maya’s iPhone", "Unknown device"])
        #expect(devices[1].approval == "Already signed in when HushOS began listing devices")
    }

    @Test func aLateRemovedAnswerClearsNothingOnceSomeoneHasSignedInAgain() {
        let ended = SharedKeychain.Session(origin: "https://hush.example", token: "old", userId: user)
        let owner = AccountOwner(ended)
        // Nobody signed in since, and the phone still holds that account: the removal may clear it.
        #expect(Devices.mayForgetRemoved(ended: ended, current: nil, owner: owner))
        // Asked the moment the 401 arrived, before the session was cleared: the same session, still that account's.
        #expect(Devices.mayForgetRemoved(ended: ended, current: ended, owner: owner))
        // The same person signed in again while the check was out: their new session stays.
        let again = SharedKeychain.Session(origin: "https://hush.example", token: "new", userId: user)
        #expect(!Devices.mayForgetRemoved(ended: ended, current: again, owner: owner))
        // Someone else signed in and claimed the phone, then signed out: their data stays.
        let other = AccountOwner(userId: "9d0e1f2a-3b4c-4d5e-8f60-718293a4b5c6", origin: "https://hush.example")
        #expect(!Devices.mayForgetRemoved(ended: ended, current: nil, owner: other))
        // The same user id on another server is another account.
        #expect(!Devices.mayForgetRemoved(ended: ended, current: nil, owner: AccountOwner(userId: user, origin: "https://other.example")))
    }

    @MainActor final class Wipe {
        var stored: SharedKeychain.Session?
        /* What the stored session's account keeps on the phone: its Files location and its data. */
        var location: String?
        var data: String?
        var done: [String] = []
        var claimed = false
        var signIn: Task<Void, Error>?
        init(_ stored: SharedKeychain.Session) {
            self.stored = stored
            (location, data) = ("anna's", "anna's")
        }
    }

    /* `body` with a lock file of the test's own, as the app group's would be. */
    @MainActor func ownLock<T>(_ body: @MainActor () async throws -> T) async rethrows -> T {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("session-\(UUID().uuidString).lock").path
        defer { try? FileManager.default.removeItem(atPath: file) }
        return try await SessionLock.$file.withValue(file) { try await body() }
    }

    /*
     * A removal's wipe waits on the queue's cancel, then removes the Files location; Files signs in again (another session
     * stored) while it waits on the first, or between the first two steps. Nothing after that runs: the keychain and the
     * account's data aren't wiped. With nothing stored since, every step runs. Fails if the wipe goes on on the strength of
     * the check made before it began (the new session and its data were deleted).
     */
    @Test(arguments: [nil, 0, 1] as [Int?]) @MainActor func aSessionFilesStoresDuringARemovalsWipeIsLeftAlone(storedDuring: Int?) async {
        await ownLock {
            let ended = SharedKeychain.Session(origin: "https://hush.example", token: "old", userId: user)
            let again = SharedKeychain.Session(origin: "https://hush.example", token: "new", userId: user)
            let phone = Wipe(ended)
            let wiped = await Devices.forgetRemoved(while: { Devices.mayForgetRemoved(ended: ended, current: phone.stored, owner: AccountOwner(ended)) }, waits: [
                {
                    phone.done.append("queue")
                    await Task.yield()
                    if storedDuring == 0 { phone.stored = again }
                },
            ], steps: [
                {
                    phone.done.append("files")
                    if storedDuring == 1 { phone.stored = again }
                },
                { phone.done.append("wipe") },
            ])
            switch storedDuring {
            case nil: #expect(wiped && phone.done == ["queue", "files", "wipe"])
            case 0: #expect(!wiped && phone.done == ["queue"])
            default: #expect(!wiped && phone.done == ["queue", "files"])
            }
        }
    }

    /*
     * The removed session's wipe has looked at the stored session and is removing the Files location (a wait on the system)
     * when Files signs Anna in again: its sign-in stores the session and registers its location. Under the session lock it
     * lands after the wipe, which then never touches it: the new session and its location stay. Fails without the lock (the
     * sign-in landed mid-removal, and the location it registered went with the old one's).
     */
    @Test @MainActor func aSignInWhileTheWipeHoldsTheLockLandsAfterIt() async throws {
        try await ownLock {
            let ended = SharedKeychain.Session(origin: "https://hush.example", token: "old", userId: user)
            let again = SharedKeychain.Session(origin: "https://hush.example", token: "new", userId: user)
            let phone = Wipe(ended)
            let wiped = await Devices.forgetRemoved(while: { Devices.mayForgetRemoved(ended: ended, current: phone.stored, owner: AccountOwner(ended)) }, waits: [], steps: [
                {
                    // The location's removal is under way (the system answers later) when Files signs in.
                    phone.signIn = Task {
                        try await SessionLock.hold {
                            phone.stored = again
                            phone.location = "anna's again"
                            phone.data = "anna's again"
                        }
                    }
                    try? await Task.sleep(for: .milliseconds(200))
                    phone.location = nil
                },
                { phone.stored = nil },
                { phone.data = nil },
            ])
            try await phone.signIn?.value
            #expect(wiped)
            #expect(phone.stored == again && phone.location == "anna's again" && phone.data == "anna's again")
        }
    }

    /*
     * Files is signing Anna in again (the account claimed, its session about to be stored) when the removed session's wipe
     * reaches its last look. Under the session lock the wipe waits for the sign-in, sees the new session and stops: nothing
     * of it goes. Fails without the lock (the wipe looked before the session was stored and deleted what the sign-in had
     * claimed).
     */
    @Test @MainActor func aSignInThatHoldsTheLockFirstStopsTheWipe() async throws {
        try await ownLock {
            let ended = SharedKeychain.Session(origin: "https://hush.example", token: "old", userId: user)
            let again = SharedKeychain.Session(origin: "https://hush.example", token: "new", userId: user)
            let phone = Wipe(ended)
            let signIn = Task {
                try await SessionLock.hold {
                    phone.data = "anna's again"
                    phone.claimed = true
                    try? await Task.sleep(for: .milliseconds(200))
                    phone.stored = again
                }
            }
            while !phone.claimed { await Task.yield() }
            let wiped = await Devices.forgetRemoved(while: { Devices.mayForgetRemoved(ended: ended, current: phone.stored, owner: AccountOwner(ended)) }, waits: [], steps: [
                { phone.stored = nil },
                { phone.data = nil },
            ])
            try await signIn.value
            #expect(!wiped)
            #expect(phone.stored == again && phone.data == "anna's again")
        }
    }
}

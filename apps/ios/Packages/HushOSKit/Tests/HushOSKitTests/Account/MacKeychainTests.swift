#if os(macOS)
import Foundation
import Security
import Testing
@testable import HushOSKit

/*
 * Who may keep the app's keys on a Mac. This process isn't entitled to the app group, as any other program on the Mac
 * isn't, so the keychain has to refuse it. Fails if the items go to the login keychain, which takes them from anyone and
 * knows neither the group nor "this device only".
 */
@Suite struct MacKeychainTests {
    @Test func aProgramOutsideTheAppGroupIsRefused() {
        let account = "test-\(UUID().uuidString)"
        let refused = #expect(throws: NSError.self) { try SharedKeychain.write(account, SharedKeychain.Config(origin: "https://drive.test")) }
        #expect(refused?.domain == NSOSStatusErrorDomain)
        #expect(refused?.code == Int(errSecMissingEntitlement))
        // Only a write that was taken, wherever it went, leaves anything to take back.
        if refused == nil { SharedKeychain.delete(account) }
        // Reading is refused too, and said as a read that failed: never as nobody signed in.
        guard case .failed = SharedKeychain.sessionLookup else { Issue.record("a refused read passed for no session"); return }
    }
}
#endif

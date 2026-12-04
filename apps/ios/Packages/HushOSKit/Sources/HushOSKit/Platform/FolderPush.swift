#if os(macOS)
import Foundation
import HushOSCore
import PushKit
import os

private let log = Logger(subsystem: "com.hushos.app", category: "folder-push")

/*
 * Word that this account's drive changed, for the HushOS folder in Finder, with the app closed too
 * (docs/push-relay.md, `apns-files`). Apple hands the push to macOS, which has the Finder extension
 * ask HushOS what changed. Nothing is shown, and the push says nothing else.
 *
 * A registration of its own, beside the notices': made as the person signs in, with no question, and
 * gone with the account. The token is PushKit's, which no notification can be sent to. Only the app
 * gets one: the Finder extension's App ID has no push permission, so a token Apple replaces is
 * replaced here at the app's next start.
 */
public final class FolderPush: NSObject, PKPushRegistryDelegate, @unchecked Sendable {
    public static let shared = FolderPush()

    static let registrationAccount = "folder-push-registration"
    static let pendingAccount = "folder-push-pending-deletions"

    static let registrar = PushRegistrar(keep: .kept(as: registrationAccount, pending: pendingAccount), transport: .ephemeral, platform: platform, route: .folder,
                                         usable: PushNotifications.usable)

    private let registry = OSAllocatedUnfairLock<PKPushRegistry?>(uncheckedState: nil)
    private let token = OSAllocatedUnfairLock<Data?>(initialState: nil)

    /* Which of Apple's hosts this build's tokens belong to, as `PushNotifications.platform` tells. */
    static var platform: String { PushNotifications.platform == "apns-sandbox" ? "apns-files-sandbox" : "apns-files" }

    /* At every start of the app, signed in or not: handles of an account that left still waiting to be deleted at their relay. */
    public static func retryDeletions() async { await registrar.drain() }

    /* Signed in: asks for the token, once a process. A build without the entitlement gets none, and Finder is told only while the app runs. */
    public func start() {
        registry.withLockUnchecked { registry in
            guard registry == nil, PushNotifications.available else { return }
            let made = PKPushRegistry(queue: .main)
            made.delegate = self
            made.desiredPushTypes = [.fileProvider]
            registry = made
        }
        renew()
    }

    /*
     * Signed in, or the token came: the server is told where, and again at every start, as it may have let the registration go.
     * For the session it began under and the token Apple last gave, asked again before anything is changed.
     */
    func renew() {
        guard let session = SharedKeychain.sessionInUse else { return }
        let given = token.withLock { token in
            if token == nil { token = registry.withLockUnchecked { $0?.pushToken(for: .fileProvider) } }
            return token
        }
        guard let given else { return }
        let wanted: @Sendable (SharedKeychain.Session) -> Bool = { [token] now in now == session && token.withLock { $0 } == given }
        Task {
            do {
                guard let relay = try await Self.relay(session, while: wanted) else { return }
                try await Self.registrar.register(token: given, relay: relay, while: wanted)
                log.notice("registered: changes reach Finder with the app closed")
            } catch {
                // Tried again at the next start; until then the app tells Finder while it runs.
                log.error("not registered: \(String(describing: type(of: error)), privacy: .public)")
            }
        }
    }

    /*
     * The relay the server names, when it tells folders of changes through it and this build may use it. A server from before
     * that names a relay too, for notices, and is given no token.
     */
    static func relay(_ session: SharedKeychain.Session, registrar: PushRegistrar = registrar,
                      while wanted: @escaping @Sendable (SharedKeychain.Session) -> Bool) async throws -> String? {
        let reply = try await registrar.request(session, "/api/notifications/settings")
        guard reply.status == 200 else { return nil }
        let relay = reply.json["folder"] as? Bool == true ? registrar.usable(reply.json["relay"] as? String) : nil
        await registrar.settle(relay: relay, while: wanted)
        return relay
    }

    /* Every wipe of the account on this Mac, as `PushNotifications.forget`. */
    static func forget() { registrar.forget() }

    public func pushRegistry(_ registry: PKPushRegistry, didUpdate credentials: PKPushCredentials, for type: PKPushType) {
        guard type == .fileProvider else { return }
        let given = credentials.token
        token.withLock { $0 = given }
        renew()
    }

    public func pushRegistry(_ registry: PKPushRegistry, didInvalidatePushTokenFor type: PKPushType) {
        if type == .fileProvider { token.withLock { $0 = nil } }
    }

    // macOS acts on these pushes itself and never calls this for them (Apple, Using push notifications to signal changes).
    public func pushRegistry(_ registry: PKPushRegistry, didReceiveIncomingPushWith payload: PKPushPayload, for type: PKPushType, completion: @escaping () -> Void) { completion() }
}
#endif

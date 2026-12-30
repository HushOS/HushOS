import Foundation
#if canImport(UserNotifications)
import UserNotifications
#endif

/*
 * What a tapped notice opens, written into its userInfo with the notice (the extension, the
 * catch-up) and read back on the tap (PhonePush.tapped). A `family-waiting` event opens its
 * family's page with Let them in open for whoever it names, or, on an event from before it named
 * anyone, for whoever has waited longest (FamilySync.letInTarget).
 */
public enum PushOpening: Sendable, Equatable {
    case devices
    case account
    case shared
    /* Account, Families. */
    case families
    /* The family's page, Let them in open for `waiting` (nil: whoever has waited longest). */
    case letIn(groupId: String, waiting: String?)
    /* The family's page, for news of its stand-in. */
    case family(groupId: String)
    /* A folder a link brought files to. */
    case folder(id: String)
    case app

    /* Where `notice` goes, from the event it was written from (none for the fallback). */
    public init(_ notice: PushNotice, event: PushEvent?) {
        switch notice.open {
        case .devices: self = .devices
        case .account: self = .account
        case .shared: self = .shared
        case .app: self = .app
        case .folder: self = (event?.nodeId?.lowercased().nilUnlessId).map { .folder(id: $0) } ?? .app
        case .family: self = (event?.groupId?.lowercased().nilUnlessId).map { .family(groupId: $0) } ?? .families
        case .families:
            if let event, event.kind == .familyWaiting, let group = event.groupId?.lowercased(), FamilyRecords.valid(group) {
                self = .letIn(groupId: group, waiting: event.waitingUserId?.lowercased().nilUnlessId)
            } else {
                self = .families
            }
        }
    }

    /* As the notice's userInfo carries it: `push`, the family (`group`) where it is about one, and who waits (`waiting`). */
    public var userInfo: [String: String] {
        switch self {
        case .devices: return ["push": "devices"]
        case .account: return ["push": "account"]
        case .shared: return ["push": "shared"]
        case .families: return ["push": "families"]
        case .family(let group): return ["push": "family", "group": group]
        case .folder(let id): return ["push": "folder", "folder": id]
        case .app: return ["push": "app"]
        case .letIn(let group, let waiting):
            var info = ["push": "families", "group": group]
            if let waiting { info["waiting"] = waiting }
            return info
        }
    }

    /* A tapped notice's userInfo read back: anything that isn't one of these, or ids that aren't ids, opens less, never elsewhere. */
    public init(userInfo: [AnyHashable: Any]) {
        switch userInfo["push"] as? String {
        case "devices": self = .devices
        case "account": self = .account
        case "shared": self = .shared
        case "folder": self = ((userInfo["folder"] as? String)?.nilUnlessId).map { .folder(id: $0) } ?? .app
        case "family": self = ((userInfo["group"] as? String)?.nilUnlessId).map { .family(groupId: $0) } ?? .families
        case "families":
            if let group = (userInfo["group"] as? String)?.nilUnlessId {
                self = .letIn(groupId: group, waiting: (userInfo["waiting"] as? String)?.nilUnlessId)
            } else {
                self = .families
            }
        default: self = .app
        }
    }
}

private extension String {
    /* Itself when a lowercase UUID, the only form an id goes anywhere in. */
    var nilUnlessId: String? { FamilyRecords.valid(self) ? self : nil }
}

#if canImport(UserNotifications)
extension PushNotifications {
    /* The category every push notice carries: its hidden-preview placeholder is the fallback text (TransferNotices.start). */
    public static let category = "push"

    private static let aboutKey = "about"

    /*
     * Before a notice about something is shown, the ones before it about the same thing go: what they say is over. By what is
     * in them, since iOS names a push's notice itself. Nothing goes for one that stands alone, nor for one that may no longer be
     * shown (`Shown.now`), looked at again after the wait.
     */
    public static func makeRoom(for next: Shown) async {
        guard let about = next.now()?.notice.about else { return }
        let earlier: [String] = await withCheckedContinuation { done in
            UNUserNotificationCenter.current().getDeliveredNotifications { shown in
                done.resume(returning: shown.map(\.request).filter { $0.content.userInfo[aboutKey] as? String == about }.map(\.identifier))
            }
        }
        guard next.now()?.notice.about == about else { return }
        UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: earlier)
    }

    /*
     * A notice into notification content, the same for the Notification Service Extension and the
     * app's catch-up: its words, its thread, what a tap opens (`opening` in userInfo, PhonePush.tapped;
     * by default where the notice says, with nothing more) and the push category. Written notices
     * sound; the fallback stays quiet, as the relay sent it.
     */
    public static func write(_ notice: PushNotice, opening: PushOpening? = nil, into content: UNMutableNotificationContent) {
        content.title = notice.title
        content.body = notice.body
        content.categoryIdentifier = category
        switch notice.channel {
        case .security: content.threadIdentifier = "security"
        case .shared: content.threadIdentifier = "shared"
        case .families: content.threadIdentifier = "families"
        case .other: content.threadIdentifier = "push"
        }
        content.userInfo = (opening ?? PushOpening(notice, event: nil)).userInfo
        if let about = notice.about { content.userInfo[aboutKey] = about }
        content.sound = notice.channel == .other ? nil : .default
    }
}
#endif

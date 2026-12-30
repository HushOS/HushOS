import HushOSKit
import UIKit

/*
 * "I'm here" on the iPhone (Here): in front means active, so nothing is said under Control Center or a call. Only coming from
 * the background, an unlock or a sign-in by hand, and a tapped notice are a person's; the share sheet and Files never come here.
 */
extension Here {
    static let shared = Here(present: { UIApplication.shared.applicationState == .active && unlocked })

    private static var unlocked: Bool { [.off, .open].contains(AppLock.shared.state) }

    static func personCame() { shared.opened(as: unlocked ? SharedKeychain.session?.userId : nil) }
}

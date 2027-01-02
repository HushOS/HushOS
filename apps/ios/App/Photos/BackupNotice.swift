import HushOSKit
import UIKit
import UserNotifications

/*
 * What the phone shows of photo backup while HushOS is off the screen (docs/photos-design.md 3.1, 3.3); BackupNotices.kt is Android's.
 * iOS holds the reminder, so it comes also where nothing of HushOS runs any more: that is what it is for.
 */
struct BackupNotice: BackupNotices {
    private static let question = "photo-backup-asks", week = "photo-backup-week"

    func asks(for account: FamilyCopyGate) async -> Bool {
        let away = await UIApplication.shared.applicationState != .active, center = UNUserNotificationCenter.current()
        // On the screen the page says it.
        guard away, await [.authorized, .provisional].contains(center.notificationSettings().authorizationStatus) else { return false }
        return await Self.add(Self.question, BackupWords.asks, nil, for: account)
    }
    func wentThrough(for account: FamilyCopyGate) async {
        try? account.perform { UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: [Self.question, Self.week]) }
        _ = await Self.add(Self.week, BackupWords.week, UNTimeIntervalNotificationTrigger(timeInterval: 7 * 86_400, repeats: false), for: account)
    }
    func off(for account: FamilyCopyGate) async { try? account.perform { Self.clear() } }

    /* Sign-out, too. */
    static func clear() {
        let center = UNUserNotificationCenter.current()
        center.removePendingNotificationRequests(withIdentifiers: [week])
        center.removeDeliveredNotifications(withIdentifiers: [question, week])
    }

    private static func add(_ id: String, _ words: (title: String, body: String), _ later: UNNotificationTrigger?, for account: FamilyCopyGate) async -> Bool {
        let content = UNMutableNotificationContent()
        (content.title, content.body, content.threadIdentifier) = (words.title, words.body, "photo-backup")
        content.userInfo = ["target": await TransferNotices.encode(.backup)]
        let request = UNNotificationRequest(identifier: id, content: content, trigger: later)
        // Handed over while the account stands, or not at all: a sign-out clears after that, and takes it down with the others.
        return await withCheckedContinuation { said in
            do { try account.perform { UNUserNotificationCenter.current().add(request) { said.resume(returning: $0 == nil) } } } catch { said.resume(returning: false) }
        }
    }
}

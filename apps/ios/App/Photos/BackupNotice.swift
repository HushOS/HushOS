import HushOSKit
import UIKit
import UserNotifications

/*
 * What the phone shows of photo backup while HushOS is off the screen (docs/photos-design.md 3.1, 3.3); BackupNotices.kt is Android's.
 * iOS holds the reminder, so it comes also where nothing of HushOS runs any more: that is what it is for.
 */
struct BackupNotice: BackupNotices {
    private static let question = "photo-backup-asks", week = "photo-backup-week"

    func asks() async -> Bool {
        let away = await UIApplication.shared.applicationState != .active, center = UNUserNotificationCenter.current()
        // On the screen the page says it.
        guard away, await [.authorized, .provisional].contains(center.notificationSettings().authorizationStatus) else { return false }
        return await Self.add(Self.question, BackupWords.asks, nil)
    }
    func wentThrough() async {
        UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: [Self.question, Self.week])
        _ = await Self.add(Self.week, BackupWords.week, UNTimeIntervalNotificationTrigger(timeInterval: 7 * 86_400, repeats: false))
    }
    func off() async { Self.clear() }

    /* Sign-out, too. */
    static func clear() {
        let center = UNUserNotificationCenter.current()
        center.removePendingNotificationRequests(withIdentifiers: [week])
        center.removeDeliveredNotifications(withIdentifiers: [question, week])
    }

    private static func add(_ id: String, _ words: (title: String, body: String), _ later: UNNotificationTrigger?) async -> Bool {
        let content = UNMutableNotificationContent()
        (content.title, content.body, content.threadIdentifier) = (words.title, words.body, "photo-backup")
        content.userInfo = ["target": await TransferNotices.encode(.backup)]
        return (try? await UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: id, content: content, trigger: later))) != nil
    }
}

import AppKit
import HushOSKit

/*
 * "I'm here" on a Mac (Here): somebody brought HushOS to the front, opened its window from the menu bar, or signed in.
 *
 * HushOS coming to the front as it starts says nothing by itself: macOS brings it back after a restart or an update too, its
 * window with it, and can't tell that from a person's start. So after a start the first click or key press in its window
 * counts, whoever started it. That is a person; a pointer that only moves over it isn't taken for one.
 *
 * A screen that sleeps or locks ends it, though the window stays in front, and nothing counts behind it. Unlocking the Mac
 * with HushOS in front counts. So does HushOS coming to the front because the app before it quit: somebody is at that Mac.
 * What it does from the menu bar's icon or in Finder with no window in front doesn't.
 */
@MainActor
final class HereOnMac {
    private enum Away { case asleep, locked, otherUser }

    private var away: Set<Away> = []
    private lazy var here = Here(present: { [weak self] in
        self?.away.isEmpty == true && NSApp.isActive && NSApp.windows.contains { $0.isVisible && $0.canBecomeMain }
    })
    private var started = false
    private weak var families: FamilySync?
    private var firstUse: Any?

    init() {
        let on: (NotificationCenter, Notification.Name, @escaping @MainActor (HereOnMac) -> Void) -> Void = { [weak self] center, name, act in
            center.addObserver(forName: name, object: nil, queue: .main) { _ in MainActor.assumeIsolated { if let self { act(self) } } }
        }
        on(.default, NSApplication.didBecomeActiveNotification) { mine in
            // One opened from the menu bar was noted then, and only now is in front.
            if mine.started { mine.pressed() } else {
                mine.started = true
                mine.here.look()
            }
        }
        on(.default, NSApplication.didResignActiveNotification) { $0.here.ended() }
        let system = NSWorkspace.shared.notificationCenter, all = DistributedNotificationCenter.default()
        on(system, NSWorkspace.screensDidSleepNotification) { $0.left(.asleep) }
        on(system, NSWorkspace.screensDidWakeNotification) { $0.away.remove(.asleep) }
        on(system, NSWorkspace.sessionDidResignActiveNotification) { $0.left(.otherUser) }
        on(system, NSWorkspace.sessionDidBecomeActiveNotification) { $0.away.remove(.otherUser) }
        on(all, Notification.Name("com.apple.screenIsLocked")) { $0.left(.locked) }
        on(all, Notification.Name("com.apple.screenIsUnlocked")) { mine in
            mine.away.remove(.locked)
            if NSApp.isActive { mine.pressed() }
        }
        firstUse = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown, .otherMouseDown, .keyDown]) { [weak self] event in
            // The menu bar's icon has a window of its own, which is none of HushOS's.
            nonisolated(unsafe) let pressed = event
            MainActor.assumeIsolated { if pressed.window?.canBecomeMain == true { self?.used() } }
            return event
        }
    }

    private func used() {
        if let firstUse { NSEvent.removeMonitor(firstUse) }
        firstUse = nil
        pressed()
    }

    private func left(_ why: Away) {
        away.insert(why)
        here.ended()
    }

    func pressed() { if away.isEmpty { here.opened(as: SharedKeychain.session?.userId) } }

    func ended() { here.ended() }

    /* The session's families, as they are read. */
    func follow(_ sync: FamilySync, lost: @escaping @MainActor () -> Void, readAgain: @escaping @MainActor () -> Void) {
        guard sync !== families else { return }
        families = sync
        sync.looks.listen { [weak self] in Task { @MainActor in self?.here.look() } }
        here.attach(sync, lost: { _ in lost() }, readAgain: { _ in readAgain() })
    }
}

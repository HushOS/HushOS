import HushOSKit
import Observation
import SwiftUI
import UIKit

/*
 * Notices ("Moved 2 items to Trash · Undo", "Link copied") in a window of their
 * own above the app's, so a sheet in front never hides the feedback for what was
 * just done in it. The window lets every touch outside the notice through.
 */
@Observable
@MainActor
final class NoticeCenter {
    static let shared = NoticeCenter()

    struct Notice: Identifiable {
        let id = UUID()
        let text: String
        let undo: (() -> Void)?
        /* The action's word: "Undo" unless the notice offers something else ("Send a copy"). */
        var actionLabel = "Undo"
        /* Something changed that the person didn't do: it stays longer and has an OK. */
        var important = false
        /* Too long to read in a few seconds (what an extraction left out): every line shown, until its OK. */
        var untilRead = false
        /* It names nothing of the account, and is there again after an app lock. */
        var overLock = false
        /* What makes it untrue, when something to come does. */
        var trueUntil: TrueUntil? = nil
    }

    private var stack = NoticeStack<Notice>()
    var current: Notice? { stack.current }
    /* How far above the bottom edge: clear of the tab bar, and of the transfers bar while it shows. */
    var bottom: CGFloat = 76
    /* Bars a screen adds above the tab bar (Paste, the selection toolbar), by screen: notices sit above them too. */
    var bars: [String: CGFloat] = [:]
    var lift: CGFloat { bars.values.max() ?? 0 }
    /* Where the notice is on screen, in the window's coordinates, while one shows: the only place the window takes touches. */
    var frame: CGRect?

    func show(_ text: String, undo: (() -> Void)? = nil, actionLabel: String = "Undo", important: Bool = false, untilRead: Bool = false,
              overLock: Bool = false, trueUntil: TrueUntil? = nil) {
        // Uploads that stop at a sign-out each say so, in the same words: one to read says it. What counts something never waits for another.
        if text == DriveStore.stopped, stack.unread.contains(where: { $0.text == text }) { return }
        let notice = Notice(text: text, undo: undo, actionLabel: actionLabel, important: important, untilRead: untilRead, overLock: overLock, trueUntil: trueUntil)
        withAnimation(.snappy) { stack.show(notice, stays: untilRead) }
        if untilRead { return }
        Task { @MainActor in
            try? await Task.sleep(for: .seconds(important ? 8 : undo == nil ? 4 : 6))
            withAnimation(.snappy) { stack.end(notice.id) }
        }
    }

    func dismiss() {
        frame = nil
        guard let current else { return }
        withAnimation(.snappy) { stack.end(current.id) }
    }

    /* `item` owes no change of keys any more: what said so goes, and what is true now shows for a moment in its place. */
    func settled(_ item: String) {
        guard let gone = withAnimation(.snappy, { stack.withdraw { $0.trueUntil?.item == item } }) else { return }
        if let over = gone.trueUntil?.over { show(over) }
    }

    /* The account went from the screens: nothing said of it, or of what is in it, stays on them. */
    func clear(locked: Bool = false) {
        let shown = current?.id
        stack.clear { locked && $0.overLock }
        // One still on screen isn't measured again.
        if current?.id != shown || shown == nil { frame = nil }
    }

    /* The lock went off by a sign-in: what was said of Files under it isn't true any more. */
    func lockOff() { _ = stack.withdraw { $0.overLock } }
}

@MainActor
enum NoticeWindow {
    private static var window: UIWindow?

    static func install() {
        guard window == nil,
              let scene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).first else { return }
        let window = PassThroughWindow(windowScene: scene)
        let host = UIHostingController(rootView: NoticeLayer())
        host.view.backgroundColor = .clear
        window.rootViewController = host
        // Above sheets and alerts the app presents; below the keyboard and system alerts.
        window.windowLevel = .alert + 1
        window.isHidden = false
        self.window = window
    }
}

/*
 * Touches land on the notice; everywhere else they fall through to the app below. SwiftUI draws
 * its controls inside the hosting view, so a tap on the notice's Undo hits that view too, the
 * same as a tap on empty space (seen on the iOS 27 simulator): passing every touch that hit it
 * sent Undo through to the app and it never ran. The notice's own frame decides instead.
 */
private final class PassThroughWindow: UIWindow {
    override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
        guard let hit = super.hitTest(point, with: event) else { return nil }
        if hit !== rootViewController?.view { return hit }
        // Only while a notice shows: a frame left behind after the notice went never takes a touch.
        let center = NoticeCenter.shared
        return center.current != nil && center.frame?.contains(point) == true ? hit : nil
    }
}

private struct NoticeLayer: View {
    @State private var center = NoticeCenter.shared

    var body: some View {
        VStack {
            Spacer()
            if let notice = center.current {
                NoticeBar(notice: notice) { center.dismiss() }
                    .id(notice.id)
                    .padding(.bottom, center.bottom + center.lift)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .ignoresSafeArea(.keyboard)
    }
}

/* "Moved 2 items to Trash · Undo", for a few seconds: the snackbar capsule, its action a real button. */
struct NoticeBar: View {
    let notice: NoticeCenter.Notice
    let dismiss: () -> Void

    @Environment(\.dynamicTypeSize) private var typeSize

    private var text: some View { Text(notice.text).font(Theme.Text.callout).foregroundStyle(Alpine.onSnackbar) }

    /* One to be read is shown whole, however long its names: at the largest text it takes the width, its OK below, and scrolls. */
    @ViewBuilder private var message: some View {
        if notice.untilRead {
            ViewThatFits(in: .vertical) {
                text.fixedSize(horizontal: false, vertical: true)
                ScrollView { text.frame(maxWidth: .infinity, alignment: .leading) }
            }
        } else {
            text.lineLimit(3)
        }
    }

    var body: some View {
        let below = notice.untilRead && typeSize.isAccessibilitySize
        let layout = below ? AnyLayout(VStackLayout(alignment: .trailing, spacing: 4)) : AnyLayout(HStackLayout(spacing: 12))
        layout {
            message
            if !below { Spacer(minLength: 8) }
            if let undo = notice.undo {
                Button(notice.actionLabel) { dismiss(); undo() }
                    .font(Theme.Text.callout.weight(.semibold)).foregroundStyle(Alpine.snackbarAction)
                    .buttonStyle(.plain).frame(minHeight: 36)
            } else if notice.important || notice.untilRead {
                Button("OK") { dismiss() }
                    .font(Theme.Text.callout.weight(.semibold)).foregroundStyle(Alpine.snackbarAction)
                    .buttonStyle(.plain).frame(minWidth: 36, minHeight: 36)
            }
        }
        .padding(.leading, 20).padding(.trailing, 14).padding(.vertical, 10)
        .frame(minHeight: 48)
        .frame(maxWidth: 370)
        .background(Alpine.snackbar, in: RoundedRectangle(cornerRadius: 24, style: .continuous))
        // The capsule's own frame, not its margins: the window takes touches only there.
        .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { NoticeCenter.shared.frame = $0 }
        .onDisappear { NoticeCenter.shared.frame = nil }
        .alpineRaised(RoundedRectangle(cornerRadius: 24, style: .continuous))
        .padding(.horizontal)
        .accessibilityElement(children: .contain)
    }
}

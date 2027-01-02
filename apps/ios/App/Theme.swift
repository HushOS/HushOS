import SwiftUI
import UIKit

/*
 * Alpine on iOS. Colours, radii and spacing come from `Alpine` (packages/tokens,
 * generated); this file maps the token type scale onto the system font's text
 * styles, so Dynamic Type still scales it, and holds the few pieces of furniture
 * every screen shares: the grouped-list surfaces, raised edges and the offline line.
 * The app keeps the system font: the token brand face is for the web.
 */
enum Theme {
    /* The token scale (packages/tokens `type`), as system text styles at the same default sizes. */
    enum Text {
        /* titleLarge, 34 heavy: large titles. */
        static let titleLarge = Font.largeTitle.weight(.heavy)
        /* title, 22 bold: section headings, sheet and alert titles. */
        static let title = Font.title2.weight(.bold)
        /* headline, 17 semibold: row titles that lead, buttons. */
        static let headline = Font.headline
        /* body: running text and row names (iOS keeps 17 for list rows). */
        static let body = Font.body
        /* callout, 15: supporting lines in sheets, cards and banners. */
        static let callout = Font.subheadline
        /* footnote, 13: metadata and footers. */
        static let footnote = Font.footnote
        /* label, 12 semibold: badges and chips only, never a section's or a field's name. */
        static let label = Font.caption.weight(.semibold)
    }

    /*
     * Row dividers. Not a token yet (packages/tokens has `rule`, which in high contrast is a
     * 4.5:1 edge colour): dividers between rows are decorative, so in high contrast they
     * step up from the normal hairline but never reach the edge strength controls need.
     */
    static let divider = Color(uiColor: UIColor { traits in
        let dark = traits.userInterfaceStyle == .dark
        guard traits.accessibilityContrast == .high else {
            return dark ? UIColor(red: 0x38 / 255, green: 0x38 / 255, blue: 0x3A / 255, alpha: 1) : UIColor(red: 0xE2 / 255, green: 0xE5 / 255, blue: 0xEE / 255, alpha: 1)
        }
        return dark ? UIColor(red: 0x3A / 255, green: 0x41 / 255, blue: 0x55 / 255, alpha: 1) : UIColor(red: 0xC5 / 255, green: 0xCA / 255, blue: 0xD8 / 255, alpha: 1)
    })

    /*
     * The quiet button's fill, and every button's while it is off: a little ink. The dark has more, so that on
     * black it doesn't look like one of the cards.
     */
    static let quiet = ink(light: 0.07, dark: 0.2)
    static let quietPressed = ink(light: 0.12, dark: 0.26)
    /* The words of a button that is off: the muted ink, a little lighter in the dark, where on a card in a sheet it fell under 3 to 1. */
    static let offInk = Color(uiColor: UIColor { traits in
        guard traits.userInterfaceStyle == .dark, traits.accessibilityContrast != .high else { return UIColor(Alpine.inkMuted).resolvedColor(with: traits) }
        return UIColor(red: 0xA6 / 255, green: 0xAA / 255, blue: 0xB4 / 255, alpha: 1)
    })

    private static func ink(light: CGFloat, dark: CGFloat) -> Color {
        Color(uiColor: UIColor { traits in
            UIColor(Alpine.ink).resolvedColor(with: traits).withAlphaComponent(traits.userInterfaceStyle == .dark ? dark : light)
        })
    }

    /* Minimum touch target, list row and the mark inside a row (packages/tokens `size`). */
    static let control: CGFloat = 44
    static let row: CGFloat = 56
    static let mark: CGFloat = 36
    /* The corner iOS 26 gives an inset grouped list's cards, for a card drawn beside one outside a list (Files' tiles). */
    static let listCorner: CGFloat = 26

    /*
     * Between the system bar and a list's first card or control. The bar ends 20pt below a big title and 10pt
     * below a search field; 2 more puts the first card where main's one-row header put it (22 and 12 on
     * iPhone 17), the same on every screen.
     */
    static let listTop: CGFloat = 2

    /* UIKit's own bars, which SwiftUI's large titles are drawn by. */
    @MainActor static func configureAppearance() {
        let large = UIFontMetrics(forTextStyle: .largeTitle).scaledFont(for: .systemFont(ofSize: 34, weight: .heavy))
        let ink = UIColor(Alpine.ink)
        let bar = UINavigationBar.appearance()
        bar.largeTitleTextAttributes = [.font: large, .foregroundColor: ink, .kern: -1.0]
        bar.titleTextAttributes = [.foregroundColor: ink]
    }
}

/*
 * A section's name over a grouped list: a real heading at the title scale in ink, never a small
 * muted kicker (DESIGN.md, No eyebrows). Pulled in to line up with the card's edge.
 */
struct SectionTitle: View {
    let text: String
    init(_ text: String) { self.text = text }
    var body: some View {
        Text(text).font(Theme.Text.title).foregroundStyle(Alpine.ink).textCase(nil)
            .padding(.leading, -Alpine.Space.s1).accessibilityAddTraits(.isHeader)
    }
}

/* A field's name over the field: callout at 600 in ink, sentence case. */
struct FieldLabel: View {
    let text: String
    init(_ text: String) { self.text = text }
    var body: some View {
        Text(text).font(Theme.Text.callout.weight(.semibold)).foregroundStyle(Alpine.ink).textCase(nil)
    }
}

extension View {
    /* A grouped list or form on the ground colour; rows sit on the surface. */
    func alpineGrouped() -> some View {
        self.scrollContentBackground(.hidden)
            // Under the keyboard too, whose rounded corners show what is behind it.
            .background { Alpine.ground.ignoresSafeArea() }
            .listRowBackground(Alpine.surface)
            .listRowSeparatorTint(Theme.divider)
    }

    /* A row on a surface card, inset grouped; a picked row adds the tint behind its check. */
    func alpineRow(selected: Bool = false) -> some View {
        self.listRowBackground(selected ? Alpine.tint : Alpine.surface)
            .listRowSeparatorTint(Theme.divider)
    }

    /* A 56pt item row: the row sets its own height, the list adds only the side margins. */
    func itemRow(selected: Bool = false) -> some View {
        self.alpineRow(selected: selected)
            .listRowInsets(EdgeInsets(top: 0, leading: Alpine.Space.s4, bottom: 0, trailing: Alpine.Space.s4))
    }

    /* Furniture above or between the cards (capsules, banners, chips): no card behind it. */
    func bareRow(top: CGFloat = 0, bottom: CGFloat = Alpine.Space.s3) -> some View {
        self.listRowBackground(Color.clear)
            .listRowSeparator(.hidden)
            .listRowInsets(EdgeInsets(top: top, leading: 0, bottom: bottom, trailing: 0))
    }

    /* A banner or card that floats on the ground: a faint edge normally, a solid one in high contrast. */
    func alpineCardEdge<S: InsettableShape>(_ shape: S) -> some View {
        modifier(CardEdge(shape: shape))
    }

    /* Glass controls keep the system's glass; in high contrast they also get the solid 4.5:1 edge every control needs. */
    func highContrastEdge<S: InsettableShape>(_ shape: S) -> some View {
        modifier(HighContrastEdge(shape: shape))
    }

    /* Raised furniture (notices, bars): a soft ink shadow normally, a solid edge in high contrast where shadows carry nothing. */
    func alpineRaised<S: InsettableShape>(_ shape: S) -> some View {
        modifier(Raised(shape: shape))
    }

    /*
     * A menu's items, on what a context menu or a Menu lists: each icon in the colour of its words, and a
     * destructive item red, icon and words alike. The app's tint would otherwise reach the icons alone and
     * paint them blue beside black words. iOS draws a destructive item's words in its own red and takes no
     * other colour for them, so menus keep that red rather than Alpine's danger (DESIGN.md, Menus).
     */
    func menuItems() -> some View {
        tint(nil)
    }
}

/*
 * One swipe action, as Mail draws them: the icon alone, white, on a fill that keeps white readable in
 * either scheme (primary fill, or danger fill for a destructive one). The title is what VoiceOver reads.
 */
struct SwipeAction: View {
    let title: String
    let symbol: String
    var role: ButtonRole?
    var fill: Color
    let action: () -> Void

    init(_ title: String, symbol: String, role: ButtonRole? = nil, fill: Color = Alpine.primaryFill, action: @escaping () -> Void) {
        (self.title, self.symbol, self.role, self.fill, self.action) = (title, symbol, role, fill, action)
    }

    var body: some View {
        Button(role: role, action: action) { Label(title, systemImage: symbol).labelStyle(.iconOnly) }
            .tint(fill)
    }
}

extension View {
    /*
     * A row of chips scrolls past its column to the screen's edge, except where that edge holds
     * a vertical bar (iPhone Duo's strip of status, tabs and back): chips drawn into the strip
     * would sit under the system's controls, so there the row stops at its column.
     */
    func chipRowClip() -> some View {
        modifier(ChipRowClip())
    }
}

private struct ChipRowClip: ViewModifier {
    func body(content: Self.Content) -> some View {
        if #available(iOS 27.1, *) {
            content.modifier(BarAwareChipRowClip())
        } else {
            content.scrollClipDisabled()
        }
    }
}

@available(iOS 27.1, *)
private struct BarAwareChipRowClip: ViewModifier {
    @Environment(\.toolbarVerticalEdge) private var barEdge

    func body(content: Self.Content) -> some View {
        content.scrollClipDisabled(barEdge == nil)
    }
}

private struct CardEdge<S: InsettableShape>: ViewModifier {
    let shape: S

    func body(content: Self.Content) -> some View {
        // `edge` is the faint outline normally and the solid 4.5:1 edge in high contrast.
        content.overlay { shape.strokeBorder(Alpine.edge, lineWidth: 1) }
    }
}

private struct HighContrastEdge<S: InsettableShape>: ViewModifier {
    let shape: S
    @Environment(\.colorSchemeContrast) private var contrast

    func body(content: Self.Content) -> some View {
        content.overlay { if contrast == .increased { shape.strokeBorder(Alpine.edge, lineWidth: 1).allowsHitTesting(false) } }
    }
}

private struct Raised<S: InsettableShape>: ViewModifier {
    let shape: S
    @Environment(\.colorSchemeContrast) private var contrast

    func body(content: Self.Content) -> some View {
        if contrast == .increased {
            content.overlay(shape.strokeBorder(Alpine.edge, lineWidth: 1))
        } else {
            content
                .overlay(shape.strokeBorder(Alpine.edge, lineWidth: 1))
                .shadow(color: Color.black.opacity(0.12), radius: 12, y: 6)
        }
    }
}

/* "You're offline. Showing what's on this phone.": a quiet capsule at the top of a list, not a full-width bar. */
struct OfflineCapsule: View {
    var text = "You’re offline. Showing what’s on this phone."
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        HStack(spacing: Alpine.Space.s2) {
            Image(systemName: "icloud.slash").font(.subheadline).foregroundStyle(Alpine.inkMuted)
            Text(text).font(Theme.Text.callout).foregroundStyle(Alpine.ink)
                .lineLimit(typeSize.isAccessibilitySize ? nil : 2).minimumScaleFactor(0.9)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 14).padding(.vertical, 10)
        // A capsule on one line; at larger text sizes it wraps and keeps its rounded ends.
        .background(Alpine.ink.opacity(0.06), in: RoundedRectangle(cornerRadius: 20, style: .continuous))
        .accessibilityElement(children: .combine)
    }
}

/* A centred empty, error or offline state: a quiet mark, a short title, one line, then actions. */
/*
 * An empty, error or waiting state: a short title, one line, then the actions. No icon tile
 * (DESIGN.md: no icon tiles for decoration); Android's is the same.
 */
struct EmptyStateView<Actions: View>: View {
    let title: String
    var message: String? = nil
    @ViewBuilder var actions: () -> Actions

    var body: some View {
        VStack(spacing: Alpine.Space.s2) {
            Text(title).font(.title3.weight(.bold)).foregroundStyle(Alpine.ink).multilineTextAlignment(.center)
            if let message {
                Text(message).font(Theme.Text.callout).foregroundStyle(Alpine.inkMuted).multilineTextAlignment(.center)
                    .frame(maxWidth: 300)
            }
            actions().padding(.top, Alpine.Space.s3)
        }
        .frame(maxWidth: .infinity)
        .padding(.horizontal, Alpine.Space.s8)
        .padding(.vertical, Alpine.Space.s6)
    }
}

extension View {
    /* Scrolls where it doesn't fit (large text), rather than cut its line; centred as it is where it does. */
    func scrollsWhenTall() -> some View {
        ViewThatFits(in: .vertical) {
            self
            ScrollView { self }
        }
    }
}

extension EmptyStateView where Actions == EmptyView {
    init(title: String, message: String? = nil) {
        self.init(title: title, message: message) { EmptyView() }
    }
}

/* A word on its soft fill beside a name: "Easiest", or "On" in green (`good`). */
struct WordBadge: View {
    let text: String
    var good = false

    var body: some View {
        Text(text).font(Theme.Text.footnote.weight(.semibold)).foregroundStyle(good ? Alpine.success : Alpine.onTint).lineLimit(1).fixedSize()
            .padding(.horizontal, 6).padding(.vertical, 2)
            .background(good ? Alpine.successSoft : Alpine.tint, in: RoundedRectangle(cornerRadius: Alpine.Radius.chip, style: .continuous))
    }
}

/* The filled primary capsule the board draws for an empty state's action. */
struct PrimaryCapsuleStyle: ButtonStyle {
    var height = Theme.control
    func makeBody(configuration: Configuration) -> some View { Capsule_(configuration: configuration, height: height) }

    /* Off, it fades to a quiet fill with muted text, so it never reads as ready. */
    private struct Capsule_: View {
        let configuration: Configuration
        let height: CGFloat
        @Environment(\.isEnabled) private var enabled

        var body: some View {
            configuration.label
                .foregroundStyle(enabled ? Alpine.onPrimary : Theme.offInk)
                .capsuleLabel(height)
                .background(enabled ? (configuration.isPressed ? Alpine.primaryPressed : Alpine.primary) : Theme.quiet, in: Capsule())
        }
    }
}

/* The quiet capsule beside it. */
struct SecondaryCapsuleStyle: ButtonStyle {
    var height = Theme.control
    func makeBody(configuration: Configuration) -> some View { Label(configuration: configuration, height: height) }

    /* Off, it keeps its fill and so its shape; only the words are muted, and with Increase Contrast the edge fades. */
    private struct Label: View {
        let configuration: Configuration
        let height: CGFloat
        @Environment(\.isEnabled) private var enabled
        @Environment(\.colorSchemeContrast) private var contrast

        var body: some View {
            configuration.label
                .foregroundStyle(enabled ? Alpine.ink : Theme.offInk)
                .capsuleLabel(height)
                .background(enabled && configuration.isPressed ? Theme.quietPressed : Theme.quiet, in: Capsule())
                .overlay { if contrast == .increased { Capsule().strokeBorder(Alpine.field.opacity(enabled ? 1 : 0.5), lineWidth: 1).allowsHitTesting(false) } }
        }
    }
}

extension View {
    /* As tall as its text asks for: large text never touches the capsule's edge, one line or two. `height` is the least. */
    func capsuleLabel(_ height: CGFloat) -> some View {
        font(.body.weight(.semibold)).multilineTextAlignment(.center)
            .padding(.horizontal, 20).padding(.vertical, 11)
            .frame(minHeight: height)
    }
}

/* "Today, 14:02", "Yesterday", "29 Sept", "3 Mar 2025": how the board says when something changed. */
/* Day and month the en-GB way on every client ("29 Sept"), as the web writes them; times keep the phone's own clock. */
extension Locale {
    static let dayMonth = Locale(identifier: "en_GB")
}

func changedLabel(_ date: Date?, time: Bool = true) -> String? {
    guard let date else { return nil }
    let calendar = Calendar.current
    if calendar.isDateInToday(date) { return time ? "Today, " + date.formatted(date: .omitted, time: .shortened) : "Today" }
    if calendar.isDateInYesterday(date) { return "Yesterday" }
    if calendar.isDate(date, equalTo: .now, toGranularity: .year) { return date.formatted(.dateTime.day().month(.abbreviated).locale(.dayMonth)) }
    return date.formatted(.dateTime.day().month(.abbreviated).year().locale(.dayMonth))
}

/*
 * Every screen's header is iOS's own navigation bar, so the bar moves where iOS puts bars
 * (iPhone Duo's vertical strip, the tab sidebar's toggle on a wide window), with the screen's
 * actions as toolbar items (the system groups them in one glass capsule) and the system's Back.
 * The look is Alpine's through the bar appearance (`Theme.configureAppearance`) and the tint.
 *
 * - A tab root (Home, Files, Shared, Account, Search) has its big title on the row with its
 *   buttons (inlineLarge; nothing sits in a row above the title, as DESIGN.md asks of phones).
 * - A pushed screen (a folder, Trash, Devices, …) follows Apple's Files app: the title leading,
 *   right after Back, on the same row as the buttons (the browser role, which leads the title,
 *   with the title inline). UIKit documents that a large inline title reverts to its own row
 *   under the buttons once there is a Back button (`UINavigationItem.LargeTitleDisplayMode.inline`),
 *   so a pushed screen never asks for one.
 */

/*
 * Controls that stand alone between a list's cards (a segmented picker, capsule buttons), edge to edge: a section's
 * header rather than a row. An inset grouped list rounds a lone row's corners to its cards' (26pt), which cuts the
 * ends off anything rounder than that drawn to the row's edges; a header is not clipped, and sits where the row did.
 */
struct BareSection<Content: View>: View {
    @ViewBuilder let content: () -> Content

    var body: some View {
        Section {} header: { content().bareHeader() }
    }
}

extension View {
    /*
     * Controls drawn as a section's header (BareSection): the body's own type and case, flush with the cards' edges,
     * and read by VoiceOver as the controls they are, not folded into one heading.
     */
    func bareHeader() -> some View {
        font(.body).textCase(nil).listRowInsets(EdgeInsets())
            .accessibilityElement(children: .contain).accessibilityRemoveTraits(.isHeader)
    }
}

/* An icon in the bar: the system sizes it and makes the 44pt target. */
struct HeaderIcon: View {
    let symbol: String

    var body: some View {
        Image(systemName: symbol)
    }
}

/* A word in the bar ("Done", "Select all"), one line always: a word that wraps reads as two buttons. */
struct HeaderWord: View {
    let text: String

    var body: some View {
        Text(text).lineLimit(1)
    }
}

extension View {
    /*
     * The chrome of a screen: the system bar with this title and these actions at its trailing
     * end; `root` for a tab's first screen. On a wide window the rows keep a readable column.
     */
    func screenChrome<Actions: View>(title: String, root: Bool = false, @ViewBuilder actions: @escaping () -> Actions) -> some View {
        modifier(ScreenChrome(title: title, root: root, actions: actions))
    }

    /* `badge`: what the page's thing is now, beside its title ("On"). */
    func screenChrome(title: String, root: Bool = false, badge: String? = nil) -> some View {
        modifier(ScreenChrome(title: title, root: root, badge: badge, actions: { EmptyView() }))
    }
}

private struct ScreenChrome<Actions: View>: ViewModifier {
    let title: String
    let root: Bool
    var badge: String?
    let actions: () -> Actions
    @State private var width: CGFloat = 0
    @Environment(\.verticalSizeClass) private var verticalSizeClass

    func body(content: Self.Content) -> some View {
        content
            // Where the window is wider than a list reads well (iPhone Duo's inner display on its side, an
            // iPad), the rows keep a readable column in the middle rather than stretching edge to edge.
            .contentMargins(.horizontal, ReadableColumn.margin(forWidth: width, regularHeight: verticalSizeClass == .regular), for: .scrollContent)
            // The list starts just under the system bar, as main's own header had its first card: the inset-grouped
            // list's own top margin (about 35pt) left a gap the old header never had.
            .contentMargins(.top, Theme.listTop, for: .scrollContent)
            .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
            .navigationTitle(title)
            .toolbarTitleDisplayMode(root ? .inlineLarge : .inline)
            .toolbarRole(root ? .automatic : .browser)
            .toolbar {
                if !root {
                    // Sized as Apple's Files sizes a folder's title beside Back; the system's own inline title is 17pt.
                    ToolbarItem(placement: .title) {
                        HStack(spacing: Alpine.Space.s2) {
                            Text(title).font(.title3.weight(.bold)).foregroundStyle(Alpine.ink).lineLimit(1)
                            if let badge { WordBadge(text: badge, good: true) }
                        }
                        .accessibilityElement(children: .combine).accessibilityAddTraits(.isHeader)
                    }
                }
                ToolbarItemGroup(placement: .topBarTrailing) { actions() }
            }
    }
}

/* How wide a list or a settings page gets before it stops growing and centres instead. */
enum ReadableColumn {
    static let width: CGFloat = 720

    /*
     * Each side's margin, the list's own 16 outside a centred column; nil (the system's own
     * margins, as today) wherever the window is no wider than the column, and on any iPhone screen
     * on its side (compact height), which stays as it is.
     */
    static func margin(forWidth available: CGFloat, regularHeight: Bool) -> CGFloat? {
        regularHeight && available > width ? (available - width) / 2 + Alpine.Space.s4 : nil
    }
}

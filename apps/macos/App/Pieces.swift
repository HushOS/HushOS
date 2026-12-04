import SwiftUI

/*
 * The Mac's few screens are the system's own controls: its window, its form rows, its buttons and sheets.
 * HushOS is in the words, the mark and one blue. Nothing here draws a control of its own.
 */
/*
 * The window's one main button. The system writes white on it, which our blue in the dark is too light for, so the
 * word itself takes the colour made for it. Behind another window the system draws the button grey, and the word its own.
 */
struct MainButton: View {
    let title: String
    let action: () -> Void
    @Environment(\.appearsActive) private var active
    @Environment(\.isEnabled) private var enabled

    init(_ title: String, action: @escaping () -> Void) { (self.title, self.action) = (title, action) }

    var body: some View {
        Button(action: action) {
            Text(title).foregroundStyle(active && enabled ? AnyShapeStyle(Alpine.onPrimary) : AnyShapeStyle(.primary))
        }
        .buttonStyle(.borderedProminent).tint(Alpine.primary)
    }
}

/* What went wrong, in a form's own row. */
struct Problem: View {
    let text: String

    var body: some View {
        Label { Text(text).fixedSize(horizontal: false, vertical: true) } icon: { Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.yellow) }
            .accessibilityElement(children: .combine)
    }
}

/* The mark and what the window is for, over a form. */
struct WindowHeading: View {
    let title: String
    var detail: Text?

    var body: some View {
        VStack(spacing: 6) {
            Image(nsImage: NSApp.applicationIconImage).resizable().frame(width: 64, height: 64).accessibilityHidden(true)
            Text(title).font(.title2.weight(.semibold)).accessibilityAddTraits(.isHeader)
            if let detail { detail.foregroundStyle(.secondary) }
        }
        .multilineTextAlignment(.center).frame(maxWidth: .infinity).padding(.top, 20)
    }
}

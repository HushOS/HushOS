import HushOSKit
import SwiftUI

/*
 * The Unverified mark (docs/integrity-design.md, "Reading"; docs/optional-verification.md 6.12):
 * an item whose writer can't be confirmed. A first-seen writer's records carry none. A caution,
 * not a lock: the item still opens. Small and in the warning colour, with the reason a tap away
 * in calm words, and the way out where there is one.
 */
extension Provenance {
    var colour: Color {
        if case .family(let mark) = self, mark.danger { return Alpine.danger }
        return Alpine.warning
    }

    /* A check that could not run offers Try again. */
    var retryable: Bool {
        if self == .unchecked { return true }
        if case .family(let mark) = self { return mark.retry }
        return false
    }

    /* The mark's word: drawn alike, but a check that couldn't run says so rather than passing for a verdict. */
    var title: String {
        if self == .unchecked { return "Couldn’t check" }
        if case .family(let mark) = self { return mark.label }
        // Keys that look different are said calmly in the mark's own words (6.12), under the same label as anything else.
        return "Unverified"
    }
}

/*
 * Someone to check, where a pin action makes sense: an unknown signer this person has pinned
 * without a words check that counts, or who shared the item with them. The server names the
 * signer by id only, so a stranger it names offers nothing: there is no one to look up.
 */
struct CheckTarget: Identifiable, Hashable {
    let id: String
    let email: String
    var name = ""
    /* In Contacts already: checked by their address. Anyone else is found first. */
    var pinned = false
}

extension DriveStore {
    func checkTarget(for provenance: Provenance) -> CheckTarget? {
        let signer: String?
        switch provenance {
        case .unknownSigner(let id): signer = id
        case .family(let mark): signer = mark.check
        default: signer = nil
        }
        guard let signerId = signer else { return nil }
        let id = signerId.lowercased()
        if let pin = pins[id], !pin.email.isEmpty { return CheckTarget(id: id, email: pin.email, name: pin.name, pinned: true) }
        // Someone nobody pinned: Check who wrote this asks for their email, and only the writer's account is taken.
        guard case .unknownSigner = provenance else { return nil }
        return CheckTarget(id: id, email: "")
    }
}

/* The mark as words on a row's line, for places that can't take a tap of their own (grid tiles). */
enum UnverifiedText {
    static func text(_ provenance: Provenance) -> Text {
        Text("\(LineIcon.text("exclamationmark.shield", colour: provenance.colour, label: "")) \(Text(provenance.title).foregroundStyle(provenance.colour).fontWeight(.semibold))")
    }
}

/*
 * What is said of who wrote the file on screen, in the viewer and both editors: its mark, "Saved from a link", or who added
 * it when nobody checked them (Info has the way to check). On a line of its own under the bar, and whole, however long the
 * name: between the bar's buttons it was cut, and "Added… erified" reads as verified. Nothing for a file with nothing to say.
 */
struct FileVerdict: View {
    var provenance: Provenance?
    var saved: SavedCopy?
    var seen: DriveStore.SeenWriter?

    var body: some View {
        Group {
            if let provenance {
                UnverifiedMark(provenance: provenance).frame(minHeight: 16)
            } else if let line = saved?.line ?? seen.map({ "Added by \($0.shown) · Not\u{a0}verified" }) {
                Text(line).font(.caption).foregroundStyle(Alpine.inkMuted).multilineTextAlignment(.center).fixedSize(horizontal: false, vertical: true)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.horizontal, Alpine.Space.s4)
        .background(Alpine.ground)
    }
}

/*
 * The mark as a button: "Unverified" with a small shield, which explains itself in a
 * popover and, where there is one, offers the way out: checking someone's words, or
 * trying again when the check couldn't run.
 */
struct UnverifiedMark: View {
    @Environment(DriveStore.self) private var store
    let provenance: Provenance
    /* A whole row's worth (Info), rather than the compact mark on a line. */
    var row = false
    @State private var explaining = false
    /* Where the check this mark starts is shown: a parent that stays when the mark goes (ContactHost). */
    @Environment(\.contactHost) private var host
    /* The check asked for, held until the popover has gone: a host can't show a sheet while it is still up. */
    @State private var asked: ContactFlow?

    var body: some View {
        Button { explaining = true } label: { label }
            .buttonStyle(.borderless)
            .accessibilityLabel(provenance.title)
            .accessibilityHint(provenance.explanation)
            .popover(isPresented: $explaining) {
                UnverifiedExplanation(provenance: provenance, target: store.checkTarget(for: provenance)) { target in
                    // Someone nobody can name is found by their email first (Add someone), then checked.
                    asked = ContactFlow(step: target.pinned ? .check(email: target.email, name: target.name) : .add(writer: target.id), host: host)
                    explaining = false
                } retry: {
                    explaining = false
                    Task { await store.refreshSigners() }
                }
                .presentationCompactAdaptation(.popover)
                .onDisappear {
                    if let asked { store.contactFlow = asked }
                    asked = nil
                }
            }
    }

    @ViewBuilder private var label: some View {
        if row {
            HStack {
                Label(provenance.title, systemImage: "exclamationmark.shield").foregroundStyle(provenance.colour).fontWeight(.semibold)
                Spacer()
                Image(systemName: "info.circle").foregroundStyle(Alpine.inkMuted)
            }
            .contentShape(Rectangle())
        } else {
            HStack(spacing: 3) {
                Image(systemName: "exclamationmark.shield")
                Text(provenance.title)
            }
            .font(Theme.Text.footnote.weight(.semibold))
            .foregroundStyle(provenance.colour)
            .lineLimit(1)
            .fixedSize()
            .frame(minHeight: 30)
            .contentShape(Rectangle())
        }
    }
}

/* Why an item is unverified, in the words every client uses, and the way out when there is one. */
struct UnverifiedExplanation: View {
    let provenance: Provenance
    let target: CheckTarget?
    let check: (CheckTarget) -> Void
    let retry: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: Alpine.Space.s3) {
            Label(provenance.title, systemImage: "exclamationmark.shield").font(Theme.Text.headline).foregroundStyle(provenance.colour)
            Text(provenance.explanation).font(Theme.Text.callout).foregroundStyle(Alpine.ink).fixedSize(horizontal: false, vertical: true)
            if provenance.retryable {
                Button { retry() } label: { Text("Try again").frame(maxWidth: .infinity) }
                    .buttonStyle(PrimaryCapsuleStyle())
            } else if let target {
                Button { check(target) } label: { Text(target.pinned ? "Check it’s \(firstName(target.name))" : "Check who wrote this").frame(maxWidth: .infinity) }
                    .buttonStyle(PrimaryCapsuleStyle())
            }
        }
        .padding(Alpine.Space.s4)
        .frame(idealWidth: 320, maxWidth: 360)
    }
}

import HushOSKit
import SwiftUI
import UIKit

/*
 * Settings › Invite friends (DESIGN.md, Settings): the link and the code, each with its own Copy, one
 * button for the phone's share sheet, then what friends bring. The rules and the words are HushOSKit's
 * (`Invite`), the web's page the reference. Creator codes and everything about buying stay on the web.
 */
struct InviteView: View {
    @Environment(DriveStore.self) private var store
    @State private var read = PageRead<Void>()

    private var invite: Invite? { if case .served(let invite) = store.accountInvite { invite } else { nil } }

    var body: some View {
        List {
            if let problem = read.problem { NotRead(words: problem) { await load() } }
            if let invite {
                let sells = store.accountBilling?.enabled == true
                Section {
                    copied("Your link", invite.shownLink, copies: invite.url.absoluteString, as: "Copy link", said: "Link copied")
                    copied("Your code", invite.code, copies: invite.code, as: "Copy invite code", said: "Code copied")
                }
                Section {
                    ShareLink(item: invite.url, subject: Text("Join me on HushOS"), message: invite.message.map { Text($0) }) {
                        Text("Share your link").frame(maxWidth: .infinity)
                    }
                    .buttonStyle(PrimaryCapsuleStyle()).bareRow(bottom: 0)
                }
                Section {
                    ForEach(invite.rows(sells: sells, pooled: store.accountAllowance?.pool != nil)) { InviteFact(row: $0).alpineRow() }
                } header: {
                    if invite.earns(sells: sells) { SectionTitle("Space you earn") }
                }
            } else if read.reading {
                ProgressView().frame(maxWidth: .infinity).bareRow()
            }
        }
        .listStyle(.insetGrouped)
        .alpineGrouped()
        .navigationTitle("Invite friends")
        .screenChrome(title: "Invite friends")
        .refreshable { await load() }
        .task { await load() }
    }

    private func load() async {
        let question = read.ask()
        // In a task of its own: a pull that ends doesn't make a failure of it.
        let whole = await Task { await store.loadInvite() }.value
        if whole, invite != nil { read.answer((), to: question) }
        // The link still works; what it brings may have changed since.
        else { read.fail(invite == nil ? "Your invite didn’t load." : "This page couldn’t be updated.", to: question) }
    }

    private func copied(_ title: String, _ value: String, copies: String, as label: String, said: String) -> some View {
        HStack(spacing: Alpine.Space.s3) {
            VStack(alignment: .leading, spacing: 2) {
                Text(title).foregroundStyle(Alpine.ink)
                Text(value).font(.footnote.monospaced()).foregroundStyle(Alpine.inkMuted)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityElement(children: .combine)
            Button("Copy") { UIPasteboard.general.string = copies; store.notify(said) }
                .font(Theme.Text.callout.weight(.semibold)).foregroundStyle(Alpine.primary).buttonStyle(.borderless)
                .accessibilityLabel(label)
        }
        .alpineRow()
    }
}

/* A row that only says something, and what has come of it so far. */
private struct InviteFact: View {
    let row: Invite.Row

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(row.title).foregroundStyle(Alpine.ink)
            Text(row.text).font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted)
            if row.seats != nil || row.progress != nil {
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: Alpine.Space.s2) { progress }
                    VStack(alignment: .leading, spacing: Alpine.Space.s1) { progress }
                }
                .padding(.top, row.seats == nil ? 0 : Alpine.Space.s1)
            }
        }
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder private var progress: some View {
        if let seats = row.seats { InviteSeatsRow(seats: seats) }
        if let progress = row.progress { Text(progress).font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted) }
    }
}

/*
 * A seat for each friend whose space counts, and one kept for each to come. A taken one has somebody in
 * it and never says who. One taken since this phone last looked has them come up into it, once.
 */
private struct InviteSeatsRow: View {
    let seats: Invite.Seats
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var shown: Int

    init(seats: Invite.Seats) {
        self.seats = seats
        _shown = State(initialValue: min(InviteSeats.seen() ?? seats.taken, seats.taken))
    }

    var body: some View {
        HStack(spacing: 6) {
            ForEach(0 ..< seats.total, id: \.self) { seat in
                let tone = Self.tones[seat % Self.tones.count]
                ZStack {
                    if seat < shown {
                        Circle().fill(tone.0)
                        Image(systemName: "person.fill").font(.system(size: 19)).foregroundStyle(tone.1).offset(y: 5).transition(.move(edge: .bottom))
                    } else {
                        Circle().strokeBorder(Alpine.edge, style: StrokeStyle(lineWidth: 1.5, dash: [3, 3]))
                    }
                }
                // Ten don't fit a small iPhone at their size: they share its width then, a little smaller.
                .aspectRatio(1, contentMode: .fit).frame(minWidth: 0, idealWidth: 26, maxWidth: 26).clipShape(Circle())
            }
        }
        .accessibilityElement(children: .ignore).accessibilityLabel("\(seats.taken) of \(seats.total) seats taken")
        .onAppear(perform: seat)
        .onChange(of: seats) { _, _ in seat() }
    }

    private func seat() {
        InviteSeats.see(seats.taken)
        if reduceMotion || shown > seats.taken { shown = seats.taken } else { withAnimation(.snappy(duration: 0.3)) { shown = seats.taken } }
    }

    private static let tones = [(Alpine.avatar1, Alpine.onAvatar1), (Alpine.avatar2, Alpine.onAvatar2), (Alpine.avatar3, Alpine.onAvatar3), (Alpine.avatar4, Alpine.onAvatar4)]
}

import SwiftUI

/*
 * Photo backup's screens (docs/photos-design.md 3): turning it on, and Settings › Photos, which says how it is doing.
 * They only draw what they are given (`BackupCard`, `BackupRows`) and hand every press back: nothing opens them yet,
 * and no photo is read or sent from here. Android's are BackupScreens.kt, with the same words.
 */

/* What a press on the rows does. */
struct BackupPresses {
    var onBackup: (Bool) -> Void = { _ in }
    var onFolder: () -> Void = {}
    var onStart: () -> Void = {}
    var onWho: () -> Void = {}
    var onVideos: (Bool) -> Void = { _ in }
    var onMobileData: (Bool) -> Void = { _ in }
}

/* What it does, before anything is asked or counted. */
struct BackupIntroView: View {
    let onContinue: () -> Void

    var body: some View {
        List {
            Section {
                ZStack {
                    picture("BackupLake").rotationEffect(.degrees(-9)).offset(x: -78)
                    picture("BackupSnow").rotationEffect(.degrees(9)).offset(x: 78)
                    picture("BackupTram")
                }
                .frame(maxWidth: .infinity).padding(.vertical, Alpine.Space.s8)
                .accessibilityHidden(true).bareRow(bottom: 0)
                Text("New photos and videos on this phone are saved to HushOS, encrypted.").font(.title3).foregroundStyle(Alpine.ink)
                    .multilineTextAlignment(.center).frame(maxWidth: .infinity).padding(.horizontal, Alpine.Space.s4).bareRow(bottom: Alpine.Space.s6)
                BackupButton(action: BackupAction(label: "Continue", act: onContinue), blue: true)
            }
        }
        .backupPage("Back up photos")
    }

    /* One drawn photo of the three: not this person's, whose photos HushOS can't see yet. */
    private func picture(_ name: String) -> some View {
        Image(name).resizable().scaledToFill().frame(width: 140, height: 166)
            .clipShape(RoundedRectangle(cornerRadius: 11, style: .continuous))
            .padding(5).background(.white, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            .shadow(color: .black.opacity(0.16), radius: 12, y: 6)
    }
}

/* The choices, with what it takes against the room there is. Backup begins at Turn on, and leaving here leaves it off. */
struct BackupChoicesView: View {
    let rows: BackupRows
    let size: BackupSize
    let press: BackupPresses
    let onTurnOn: () -> Void
    let onPlan: () -> Void

    var body: some View {
        List {
            BackupRowsSection(rows: rows, press: press, running: false)
            Section {
                // A size against the room for it. The row stays a fact, never a press; one that is too small says so in red.
                ForEach(size.lines, id: \.label) { line in
                    LabeledContent { Text(line.value).foregroundStyle(line.short ? Alpine.danger : Alpine.inkMuted) } label: { Text(line.label).foregroundStyle(Alpine.ink) }.alpineRow()
                }
            }
            Section {
                BackupButton(action: BackupAction(label: size.fits ? "Turn on" : "Turn on from today", enabled: size.known, act: onTurnOn), blue: true)
                if !size.fits { BackupButton(action: BackupAction(label: "Storage and plan", act: onPlan), blue: false) }
            }
        }
        .backupPage("Back up photos")
    }
}

/* Settings › Photos: how backup is doing or what it waits for, then its settings. */
struct BackupStatusView: View {
    let card: BackupCard
    let rows: BackupRows
    let press: BackupPresses
    var actions: [BackupAction] = []
    var onAnyway: (BackupWait) -> Void = { _ in }
    var onClose: () -> Void = {}
    /* Grows with the mark, which grows with the text. */
    @ScaledMetric(relativeTo: .title3) private var mark = 30

    var body: some View {
        List {
            Section {
                HStack(spacing: Alpine.Space.s2) {
                    status
                    if card.closes {
                        Spacer(minLength: 0)
                        Button("Close", systemImage: "xmark", action: onClose).labelStyle(.iconOnly).buttonStyle(.plain).foregroundStyle(Alpine.inkMuted)
                            .frame(width: 44, height: 44).contentShape(Rectangle())
                    }
                }
                .alpineRow()
                // The folder a question is about, with who can open it: pressed, another one can be chosen.
                if let folder = card.folder {
                    Button(action: press.onFolder) { SettingsRow(title: folder.name, note: folder.who, end: .opens) }.alpineRow()
                }
                ForEach(card.reasons) { reason in
                    VStack(alignment: .leading, spacing: Alpine.Space.s2) {
                        Text(reason.words).foregroundStyle(Alpine.ink)
                        if let which = reason.anyway { Button("Back up anyway") { onAnyway(which) }.buttonStyle(SecondaryCapsuleStyle()) }
                    }
                    .alpineRow()
                }
            }
            // What to do about it stands close under its card, and further from the settings below.
            .listSectionSpacing(actions.isEmpty ? .default : .custom(Alpine.Space.s3))
            if !actions.isEmpty {
                Section { ForEach(Array(actions.enumerated()), id: \.element.id) { index, action in BackupButton(action: action, blue: index == 0 && !action.quiet) } }
            }
            BackupRowsSection(rows: rows, press: press, running: true, whoKnown: card.whoKnown)
        }
        .backupPage("Photos")
    }

    private var status: some View {
        HStack(alignment: .top, spacing: Alpine.Space.s3) {
            Image(systemName: card.mark.symbol).font(.title3).foregroundStyle(card.mark == .full ? Alpine.danger : Alpine.primary).frame(width: mark)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(card.title).font(.headline).foregroundStyle(Alpine.ink)
                if let line = card.line { Text(line).font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted) }
                if let progress = card.progress { ProgressView(value: progress).tint(Alpine.primary).padding(.top, Alpine.Space.s2) }
            }
        }
        .accessibilityElement(children: .combine)
    }
}

/* Where new photos go. A press on a folder opens it; the one shown is taken with the button. */
struct BackupFolderView: View {
    let at: BackupFolders
    let onOpen: (BackupFolder) -> Void
    let onNew: () -> Void
    let onUse: () -> Void
    @Environment(\.dynamicTypeSize) private var size

    var body: some View {
        List {
            if !at.reading, at.groups.allSatisfy(\.folders.isEmpty) {
                Text("No folders in here.").font(Theme.Text.callout).foregroundStyle(Alpine.inkMuted).frame(maxWidth: .infinity).padding(.vertical, Alpine.Space.s6).alpineRow()
            }
            ForEach(Array(at.groups.enumerated()), id: \.offset) { _, group in
                if !group.folders.isEmpty {
                    Section {
                        ForEach(group.folders) { folder in
                            // One that only opens to look at is no button: a disabled one would be greyed a second time.
                            Group {
                                if folder.takes { Button { onOpen(folder) } label: { row(folder) }.buttonStyle(.plain).accessibilityAddTraits(folder.picked ? .isSelected : []) }
                                else { row(folder).accessibilityElement(children: .combine) }
                            }
                            .itemRow()
                        }
                    } header: {
                        if let title = group.title { SectionTitle(title) }
                    }
                }
            }
        }
        .backupPage(at.name ?? "Where")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { if at.makes { ToolbarItem(placement: .primaryAction) { Button("New folder", systemImage: "folder.badge.plus", action: onNew) } } }
        .safeAreaInset(edge: .bottom) {
            VStack(spacing: Alpine.Space.s2) {
                ForEach(BackupWords.notes(at), id: \.self) { Text($0).font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted).multilineTextAlignment(.center) }
                Button(action: onUse) { Text("Use this folder").frame(maxWidth: .infinity) }.buttonStyle(PrimaryCapsuleStyle()).padding(.top, Alpine.Space.s2)
                    .disabled(!at.usable)
            }
            .padding(.horizontal, Alpine.Space.s4).padding(.top, Alpine.Space.s3).padding(.bottom, Alpine.Space.s2).background(Alpine.ground)
        }
    }

    private func row(_ folder: BackupFolder) -> some View {
        HStack(spacing: Alpine.Space.s3) {
            FolderGlyph().frame(width: Theme.mark * 0.9, height: Theme.mark * 0.9 * 46 / 56).frame(width: Theme.mark, height: Theme.mark).opacity(folder.takes ? 1 : 0.45)
            VStack(alignment: .leading, spacing: 2) {
                Text(folder.name).font(Theme.Text.body).foregroundStyle(folder.takes ? Alpine.ink : Alpine.inkMuted).lineLimit(size.isAccessibilitySize ? 2 : 1)
                if let also = folder.also { Text("Also used by \(also)").font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted) }
                if !folder.takes, size.isAccessibilitySize { viewOnly }
            }
            .padding(.vertical, Alpine.Space.s1)
            Spacer(minLength: 0)
            if !folder.takes { if !size.isAccessibilitySize { viewOnly } }
            // The row says that it is the one; the mark only shows it.
            else if folder.picked { Image(systemName: "checkmark").font(.body.weight(.semibold)).foregroundStyle(Alpine.primary).accessibilityHidden(true) }
            else { SettingsArrow(symbol: "chevron.right") }
        }
        .frame(minHeight: Theme.row)
        .contentShape(Rectangle())
    }

    private var viewOnly: some View { Text("View only").font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted) }
}

/* Everyone who can open the folder new photos go to. */
struct BackupWhoView: View {
    let folder: String
    let people: [BackupPerson]
    let onFolder: () -> Void

    var body: some View {
        List {
            Section { ForEach(people) { SettingsRow(title: $0.name, value: $0.can).alpineRow() } } header: { SectionTitle(folder) }
            Section { BackupButton(action: BackupAction(label: "Choose another folder", act: onFolder), blue: false) }
        }
        .backupPage("Who can see them")
    }
}

/* Asked once, when the older photos on this phone have been compared with HushOS. Put away, it waits on the status page. */
struct BackupOlderView: View {
    let photos: Int
    let onAll: () -> Void
    let onNew: () -> Void
    /* The sheet is as tall as what it says, at every text size; past the screen's height it scrolls. */
    @State private var height: CGFloat = 260

    var body: some View {
        ScrollView {
            question.onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height = $0 }
        }
        .scrollBounceBehavior(.basedOnSize)
        .background(Alpine.ground)
        .presentationDetents([.height(height)])
    }

    private var question: some View {
        VStack(spacing: Alpine.Space.s3) {
            Text(BackupWords.older(photos)).font(.title3.weight(.bold)).foregroundStyle(Alpine.ink).accessibilityAddTraits(.isHeader)
            Text("Some may be photos you deleted there.").foregroundStyle(Alpine.inkMuted).padding(.bottom, Alpine.Space.s2)
            Button(action: onAll) { Text("Back up all").frame(maxWidth: .infinity) }.buttonStyle(PrimaryCapsuleStyle())
            Button(action: onNew) { Text("Only new ones").frame(maxWidth: .infinity) }.buttonStyle(SecondaryCapsuleStyle())
        }
        .multilineTextAlignment(.center)
        .frame(maxWidth: .infinity)
        .padding(.horizontal, Alpine.Space.s6).padding(.top, Alpine.Space.s8).padding(.bottom, Alpine.Space.s4)
    }
}

/* The rows both pages share. `running` is false before backup was ever turned on: there is no switch for it then. */
private struct BackupRowsSection: View {
    let rows: BackupRows
    let press: BackupPresses
    let running: Bool
    var whoKnown = true

    var body: some View {
        Section {
            if running { toggle("Backup", rows.on, press.onBackup) }
            // All that HushOS may see: there is nothing to choose here.
            SettingsRow(title: "What to back up", value: rows.what).alpineRow()
            // Who can see them stands with the folder, always, until backup runs; then it has a row of its own while others can.
            Button(action: press.onFolder) { SettingsRow(title: "Where", value: rows.place, note: running ? nil : rows.who, end: .opens) }.alpineRow()
            if !running { opens("Start from", rows.fromToday ? "Today" : "All photos", press.onStart) }
            if running, whoKnown, let others = rows.others { opens("Who can see them", others, press.onWho) }
            toggle("Videos", rows.videos, press.onVideos)
            toggle("Use mobile data", rows.mobileData, press.onMobileData)
        } footer: {
            if !running, !rows.consent.isEmpty { Text(rows.consent.joined(separator: "\n")).font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted) }
        }
    }

    private func opens(_ title: String, _ value: String, _ act: @escaping () -> Void) -> some View {
        Button(action: act) { SettingsRow(title: title, value: value, end: .opens) }.alpineRow()
    }

    private func toggle(_ title: String, _ on: Bool, _ change: @escaping (Bool) -> Void) -> some View {
        Toggle(isOn: Binding(get: { on }, set: change)) { Text(title).foregroundStyle(Alpine.ink) }.tint(Alpine.primaryFill).alpineRow()
    }
}

/* One thing that can be done about it, across the page. */
private struct BackupButton: View {
    let action: BackupAction
    let blue: Bool

    var body: some View {
        if blue { button.buttonStyle(PrimaryCapsuleStyle()).bareRow(bottom: Alpine.Space.s2) } else { button.buttonStyle(SecondaryCapsuleStyle()).bareRow(bottom: Alpine.Space.s2) }
    }

    private var button: some View { Button(action: action.act) { Text(action.label).frame(maxWidth: .infinity) }.disabled(!action.enabled) }
}

private extension View {
    func backupPage(_ title: String) -> some View {
        listStyle(.insetGrouped).alpineGrouped().navigationTitle(title).screenChrome(title: title)
    }
}

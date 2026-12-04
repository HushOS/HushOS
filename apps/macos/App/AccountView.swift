import HushOSKit
import SwiftUI

/* Signed in: whose account this is, and the way to the files. A settings window, as the system's are. */
struct AccountView: View {
    @Environment(MacModel.self) private var model
    @State private var confirming = false

    var body: some View {
        Form {
            Section {
                HStack(spacing: 12) {
                    Text(initials).font(.title3.weight(.semibold)).foregroundStyle(Alpine.onAvatar1)
                        .frame(width: 44, height: 44).background(Alpine.avatar1, in: Circle()).accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(name).font(.headline).lineLimit(1)
                        if let email = model.user?.email, !email.isEmpty, email != name { Text(email).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle) }
                    }
                }
                .padding(.vertical, 4)
            }

            Section {
                switch model.finder {
                case .adding:
                    LabeledContent("HushOS in Finder") { ProgressView().controlSize(.small) }
                case .ready:
                    LabeledContent("HushOS in Finder") { MainButton("Open in Finder") { Task { await model.openInFinder() } }.keyboardShortcut(.defaultAction) }
                case .off:
                    EnableStep { Task { await model.openInFinder() } }
                case .waiting:
                    LabeledContent("HushOS in Finder") { Text("Waiting") }
                case .failed:
                    LabeledContent("HushOS in Finder") { Button("Try again") { Task { await model.retryFinder() } } }
                }
                if model.finder == .ready, model.saving > 0 {
                    LabeledContent("Saving \(items(model.saving))") { ProgressView().controlSize(.small) }
                }
                ForEach(model.refused.prefix(3)) { item in
                    LabeledContent {} label: {
                        Text(item.name).lineLimit(1).truncationMode(.middle)
                        Text(item.why).foregroundStyle(Alpine.danger)
                    }
                }
                if model.refused.count > 3 { Text("And \(model.refused.count - 3) more").foregroundStyle(.secondary) }
            } footer: {
                if let finderNote { Text(finderNote).foregroundStyle(.secondary).frame(maxWidth: .infinity, alignment: .leading) }
            }

            if !model.families.isEmpty {
                Section("Families") {
                    ForEach(model.families) { family in FamilyRow(family: family) }
                }
            }

            Section {
                if let storage = model.storage, storage.quota > 0 {
                    // In a family's plan the figures are everyone's, and the label says so.
                    LabeledContent(storage.pool.map { "Storage, shared with \($0.name)" } ?? "Storage") { Text("\(formatSpace(storage.used)) of \(formatQuota(storage.quota)) used") }
                    ProgressView(value: min(1, Double(storage.used) / Double(storage.quota))).tint(Alpine.primary).accessibilityHidden(true)
                }
                if let host = model.selfHostedName { LabeledContent("Server", value: host) }
                Toggle("Open at login", isOn: Binding { model.opensAtLogin } set: { model.openAtLogin($0) })
                LabeledContent("Sharing, editing and settings") { Button("Open on the web") { model.openWeb("/app") } }
            }

            // Last, as in System Settings: never the button the window opens on.
            Section { Button("Sign out…") { confirming = true }.frame(maxWidth: .infinity, alignment: .trailing) }
        }
        .formStyle(.grouped).scrollDisabled(true).fixedSize(horizontal: false, vertical: true)
        .task {
            while !Task.isCancelled {
                await model.readFamilies()
                try? await Task.sleep(for: .seconds(30))
            }
        }
        .task {
            while !Task.isCancelled {
                await model.readStorage()
                try? await Task.sleep(for: .seconds(60))
            }
        }
        .task {
            while !Task.isCancelled {
                await model.readWaiting()
                model.readLoginItem()
                try? await Task.sleep(for: .seconds(2))
            }
        }
        .alert("Sign out of HushOS on this Mac?", isPresented: $confirming) {
            Button("Sign out") { Task { await model.signOut() } }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("HushOS leaves Finder, and files it downloaded are removed from this Mac. They stay in your account. Anything that hasn’t reached HushOS is kept in a folder on this Mac, which opens for you.")
        }
    }

    private func items(_ count: Int) -> String { count == 1 ? "1 item" : "\(count) items" }

    /* Only when something is asked of the person, or went wrong. */
    private var finderNote: String? {
        switch model.finder {
        case .adding: "Adding HushOS to Finder."
        case .ready: nil
        case .off: "macOS asks this once, and only you can answer it."
        case .waiting: "HushOS is checking that you’re still signed in. It goes on when it can reach the server."
        case .failed: "HushOS couldn’t be added to Finder."
        }
    }

    private var name: String {
        guard let user = model.user else { return "HushOS" }
        return !user.name.isEmpty ? user.name : !user.email.isEmpty ? user.email : "Signed in"
    }

    private var initials: String { String(name.split(separator: " ").prefix(2).compactMap(\.first)).uppercased() }
}

/* A family: its folder in Finder, or the one thing that is in the way. */
private struct FamilyRow: View {
    @Environment(MacModel.self) private var model
    let family: FamilyLocation

    var body: some View {
        LabeledContent {
            switch family.state {
            case .ready: Button("Open in Finder") { Task { await model.openFamily(family) } }.accessibilityLabel("Open \(family.name) in Finder")
            case .missing: Button("Try again") { Task { await model.readFamilies() } }
            case .waiting: Text("Waiting to be let in")
            case .joining: Button("Join on the web") { model.openWeb("/app/family") }
            case .refused: Button("Open on the web") { model.openWeb("/app/family") }
            case .unanswered: Text("Can’t connect")
            }
        } label: {
            Text(family.name).lineLimit(1).truncationMode(.middle)
            if case .refused(let words) = family.state { Text(words).foregroundStyle(Alpine.danger) }
            if family.state == .missing { Text("It couldn’t be added to Finder.").foregroundStyle(Alpine.danger) }
        }
    }
}

/*
 * The one thing only the person can do: press Enable in Finder. The bar Finder shows is drawn here, so it is known when
 * it is seen; a press anywhere on it opens that window.
 */
private struct EnableStep: View {
    let open: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Text("One step left: press Enable in Finder").font(.headline)
                Text("This bar is at the top of the HushOS folder.").foregroundStyle(.secondary)
            }
            Button(action: open) {
                HStack(spacing: 8) {
                    Text("“HushOS” is not enabled. To access “HushOS” click Enable.").font(.callout.weight(.semibold)).foregroundStyle(.secondary)
                        .lineLimit(2).frame(maxWidth: .infinity, alignment: .leading)
                    Text("Enable").font(.callout).padding(.horizontal, 10).padding(.vertical, 3)
                        .background(.quaternary, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 9, style: .continuous).strokeBorder(Alpine.primary, lineWidth: 2).padding(-4))
                }
                .padding(12)
                .background(.background, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(.separator))
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain).accessibilityHidden(true)
            HStack {
                Spacer()
                MainButton("Open Finder", action: open).keyboardShortcut(.defaultAction)
            }
        }
        .padding(.vertical, 4)
    }
}

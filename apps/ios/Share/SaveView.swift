import HushOSKit
import SwiftUI

/*
 * The sheet: what is being saved, where it goes (the folder last added to, or Files, with
 * Change), and Save. Signed out, it says so and offers nothing else: an extension can't
 * open the app. Android's words throughout.
 */
struct SaveView: View {
    @Bindable var model: SaveModel
    let close: () -> Void
    @State private var path: [Places.Folder] = []

    var body: some View {
        NavigationStack(path: $path) {
            Group {
                switch model.phase {
                case .signedOut, .left:
                    Text(model.phase == .left ? "Open HushOS to finish." : "Sign in to HushOS in the app first.")
                        .font(.body).foregroundStyle(Alpine.inkMuted)
                        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                        .padding(Alpine.Space.s6)
                        .background(Alpine.ground)
                case .opening:
                    ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity).background(Alpine.ground)
                default:
                    items
                }
            }
            .navigationTitle("Save to HushOS")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button(model.phase == .left ? "Done" : "Cancel", action: close).disabled(model.phase == .saving) }
            }
            .navigationDestination(for: Places.Folder.self) { folder in
                FolderPicker(model: model, here: folder, path: $path)
            }
        }
        .tint(Alpine.primary)
        // The folder picker's names go with it, and its button.
        .onChange(of: model.locked) { _, locked in if locked { path = [] } }
        .onReceive(NotificationCenter.default.publisher(for: .NSExtensionHostWillEnterForeground)) { _ in model.back() }
    }

    private var saving: Bool { model.phase == .saving }

    private var items: some View {
        List {
            Section {
                let shown = Self.shownFirst(model.items)
                ForEach(shown) { item in
                    HStack(spacing: Alpine.Space.s3) {
                        PageGlyph(label: Self.label(item.name), name: item.name).frame(width: Theme.mark * 0.66, height: Theme.mark * 0.66 * 54 / 44)
                            .frame(width: Theme.mark, height: Theme.mark)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(item.name).font(Theme.Text.body).foregroundStyle(Alpine.ink).lineLimit(1).truncationMode(.middle)
                            if item.copy == .unreadable {
                                Text("Couldn’t be read, so it won’t be saved.").font(Theme.Text.footnote).foregroundStyle(Alpine.danger)
                            } else if item.copy == .reading {
                                ProgressView().controlSize(.mini).accessibilityLabel("Reading")
                            } else if let note = model.note {
                                Text(note).font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted)
                            } else if let size = item.size {
                                Text(formatBytes(size)).font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted)
                            }
                        }
                    }
                    .frame(minHeight: Theme.row)
                    .alpineRow()
                }
                if model.items.count > shown.count {
                    Text("and \(model.items.count - shown.count) more").font(Theme.Text.callout).foregroundStyle(Alpine.inkMuted).alpineRow()
                }
            }
            if model.locked {
                Section {} footer: { Text(model.problem ?? "Saves to Files once you open HushOS").foregroundStyle(model.problem == nil ? Alpine.inkMuted : Alpine.danger) }
            } else {
            Section {
                // Where it goes: the folder last added to, or Files; Change opens the picker.
                Button {
                    if let root = model.root { path = [root] }
                } label: {
                    HStack(spacing: Alpine.Space.s3) {
                        FolderGlyph().frame(width: Theme.mark * 0.9, height: Theme.mark * 0.9 * 46 / 56).frame(width: Theme.mark, height: Theme.mark)
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Save in").font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted)
                            Text(model.folder?.name ?? "Finding your files").font(Theme.Text.body).foregroundStyle(Alpine.ink).lineLimit(1)
                        }
                        Spacer()
                        if model.root != nil { Text("Change").font(Theme.Text.callout.weight(.semibold)).foregroundStyle(Alpine.primary) }
                    }
                    .frame(minHeight: Theme.row)
                }
                .buttonStyle(.plain)
                .disabled(saving || model.root == nil)
                .alpineRow()
            } footer: {
                if let problem = model.problem { Text(problem).foregroundStyle(Alpine.danger) }
            }
            }
            Section {
                Button { Task { await model.save() } } label: { Text(saving ? "Saving…" : "Save").frame(maxWidth: .infinity) }
                    .buttonStyle(PrimaryCapsuleStyle())
                    .disabled(saving || model.folder == nil && !model.locked || !model.canSave)
                    .listRowBackground(Color.clear).listRowInsets(EdgeInsets())
            }
        }
        .alpineGrouped()
    }

    /*
     * The rows shown of what is saved: those that couldn't be read first and all of them, then the rest, six in all. Among more
     * than six, those still being read come next, and one of them always shows: it is what Save waits for.
     */
    private static func shownFirst(_ items: [SaveModel.Item]) -> [SaveModel.Item] {
        let unread = items.filter { $0.copy == .unreadable }
        let rest = items.filter { $0.copy != .unreadable }
        guard items.count > 6 else { return unread + rest }
        let reading = rest.filter { $0.copy == .reading }
        let here = rest.filter { $0.copy != .reading }
        return Array((unread + reading + here).prefix(max(6, unread.count + min(reading.count, 1))))
    }

    static func label(_ name: String) -> String? {
        let ext = (name as NSString).pathExtension.uppercased()
        return (1 ... 4).contains(ext.count) ? ext : nil
    }
}

/*
 * The folders of your drive, walked from Files, and below Files' own, each family you're in under its name with its
 * folders (a family folder walks within its family); Save here picks the one you're in.
 */
private struct FolderPicker: View {
    let model: SaveModel
    let here: Places.Folder
    @Binding var path: [Places.Folder]
    @State private var folders: Result<[Opened], Error>?
    private var failed: Bool { if case .failure = folders { true } else { false } }

    var body: some View {
        List {
            switch folders {
            case nil:
                ProgressView().frame(maxWidth: .infinity).listRowBackground(Color.clear)
            case let .failure(error):
                Text(DriveAPIError.refusesDrive(error) ? DriveAPIError.unloaded : ErrorWords.say(error, otherwise: AuthError.unreachable) ?? AuthError.unreachable)
                    .font(Theme.Text.callout).foregroundStyle(Alpine.inkMuted).frame(maxWidth: .infinity).multilineTextAlignment(.center)
                    .listRowBackground(Color.clear)
            case let .success(list) where list.isEmpty:
                Text("No folders in here.").font(Theme.Text.callout).foregroundStyle(Alpine.inkMuted).frame(maxWidth: .infinity)
                    .padding(.vertical, 40).listRowBackground(Color.clear)
            case let .success(list):
                Section {
                    // A family folder's folders are its family's: walked within the same family and workspace.
                    ForEach(list, id: \.id) { folder in
                        row(Places.Folder(id: folder.id, name: folder.name, groupId: here.groupId, workspaceId: here.workspaceId))
                    }
                }
            }
            // Below Files' own: each family you're in, by its name, with the folders you may save into.
            if here == model.root {
                ForEach(model.families) { family in
                    Section {
                        ForEach(family.folders, id: \.id) { folder in row(folder) }
                    } header: {
                        Text(family.name).font(Theme.Text.label).foregroundStyle(Alpine.inkMuted)
                    }
                }
            }
        }
        .alpineGrouped()
        .navigationTitle("Save in")
        .safeAreaInset(edge: .bottom) {
            Button {
                model.folder = here
                path = []
            } label: { Text("Save here").frame(maxWidth: .infinity) }
                .buttonStyle(PrimaryCapsuleStyle())
                .disabled(failed)
                .padding(Alpine.Space.s6)
                .background(Alpine.ground)
        }
        .toolbar {
            ToolbarItem(placement: .principal) {
                VStack(spacing: 0) {
                    Text("Save in").font(.headline).foregroundStyle(Alpine.ink)
                    Text(here.name).font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted).lineLimit(1)
                }
            }
        }
        .task(id: here) {
            do { folders = .success(try await model.folders(in: here)) } catch where !ErrorWords.isCancellation(error) { folders = .failure(error) } catch {}
        }
    }

    private func row(_ folder: Places.Folder) -> some View {
        NavigationLink(value: folder) {
            HStack(spacing: Alpine.Space.s3) {
                FolderGlyph().frame(width: Theme.mark * 0.9, height: Theme.mark * 0.9 * 46 / 56).frame(width: Theme.mark, height: Theme.mark)
                Text(folder.name).font(Theme.Text.body).foregroundStyle(Alpine.ink).lineLimit(1)
            }
            .frame(minHeight: Theme.row)
        }
        .alpineRow()
    }
}

import HushOSCore
import HushOSKit
import SwiftUI

/*
 * Compress (docs/file-tools-design.md, feature (f)): the selection walked (every folder listed, the
 * caps counted as it goes), what the zip will hold, its name (the next free one in the folder,
 * editable), and the large-file card past 256 MB of files. Compressing keeps the sheet up with its
 * progress and Stop, which asks first; a stop, a refusal or a failure leaves nothing in the folder
 * (Compress.run cleans up).
 */
struct CompressSheet: View {
    @Environment(DriveStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let items: [Opened]
    @State private var folder: Opened?
    @State private var walked: Compress.Walked?
    @State private var problem: String?
    @State private var name = ""
    @State private var phase = Phase.choosing
    @State private var work: Task<Void, Never>?
    @State private var askingStop = false
    @State private var walking: Task<Void, Never>?

    enum Phase: Equatable {
        case choosing
        case running(Compress.Progress?)
        case failed(String)
    }

    private var busy: Bool { if case .running = phase { true } else { false } }
    private var large: Bool { (walked?.plan.total ?? 0) > Compress.limits.cardBytes }
    private var title: String { items.count == 1 ? "Compress “\(items[0].name)”" : "Compress \(items.count) items" }

    var body: some View {
        NavigationStack {
            Form {
                if let walked {
                    Section {
                        TextField("Name", text: $name)
                            .autocorrectionDisabled()
                            .textInputAutocapitalization(.never)
                            .disabled(busy)
                        if !name.trimmingCharacters(in: .whitespaces).isEmpty && !compressNameValid(name: name.trimmingCharacters(in: .whitespaces)) {
                            Text("Drive can’t save a file under that name.").foregroundStyle(Alpine.danger)
                        }
                        Text(holds(walked.plan)).foregroundStyle(.secondary)
                        if large {
                            Text("These files come to \(bytes(walked.plan.total)). Compressing them takes a while.")
                        }
                    }
                } else if problem == nil {
                    Section { ProgressView { Text("Counting the files") } }
                }
                switch phase {
                case .running(let progress):
                    Section { ProgressView(value: fraction(progress)) { Text(line(progress)) } }
                case .failed(let message):
                    Section { Text(message).foregroundStyle(Alpine.danger) }
                case .choosing:
                    if let problem { Section { Text(problem).foregroundStyle(Alpine.danger) } }
                }
            }
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    if busy { Button("Stop") { askingStop = true } } else { Button(problem == nil ? "Cancel" : "Close") { dismiss() } }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(large ? "Continue" : "Compress") { compress() }
                        .disabled(walked == nil || folder == nil || busy || !compressNameValid(name: name.trimmingCharacters(in: .whitespaces)))
                }
            }
            .confirmationDialog("Stop compressing?", isPresented: $askingStop, titleVisibility: .visible) {
                Button("Stop", role: .destructive) { work?.cancel() }
                Button("Keep going", role: .cancel) {}
            } message: {
                Text("The zip won’t be saved.")
            }
        }
        .interactiveDismissDisabled(busy)
        .onDisappear { walking?.cancel() }
        .task {
            do {
                let target = try await store.vault.editTarget(items[0]).folder
                folder = target
                let base = Compress.zipName(for: items, in: target)
                let taken = try await store.vault.children(of: target.id, in: target.node.workspaceId).map(\.name)
                name = UploadNames.freeName(base, among: taken)
            } catch {
                if sessionRefused(error) { dismiss(); return }
                problem = ErrorWords.say(error) ?? toolFailedMessage()
                return
            }
            let vault = store.vault, items = items
            walking = Task {
                do {
                    walked = try await Compress.walk(vault: vault, items: items)
                } catch {
                    if Task.isCancelled { return }
                    if sessionRefused(error) { dismiss(); return }
                    problem = ErrorWords.say(error) ?? toolFailedMessage()
                }
            }
        }
    }

    private func holds(_ plan: CompressPlan) -> String {
        let files = plan.files == 1 ? "1 file" : "\(plan.files) files"
        let folders = plan.folders == 0 ? "" : plan.folders == 1 ? ", 1 folder" : ", \(plan.folders) folders"
        return "\(files)\(folders), \(bytes(plan.total))"
    }

    private func bytes(_ count: UInt64) -> String { ByteCountFormatter.string(fromByteCount: Int64(count), countStyle: .file) }

    private func fraction(_ progress: Compress.Progress?) -> Double? {
        if case .reading(let done, let of) = progress, of > 0 { return Double(done) / Double(of) }
        return nil
    }

    private func line(_ progress: Compress.Progress?) -> String {
        switch progress {
        case .reading(let done, let of): "Reading \(done) of \(of) \(of == 1 ? "file" : "files")"
        case .saving: "Saving"
        case nil: "Starting"
        }
    }

    /* A 401 under the run: the app's session check, never a line in the sheet. */
    private func sessionRefused(_ error: Error) -> Bool {
        let refusal: Error? = endsSession(error) ? error : (error as? SaveRunStopped)?.sessionRefusal
        guard let refusal else { return false }
        store.report(refusal)
        return true
    }

    private func compress() {
        guard let folder, let walked else { return }
        let vault = store.vault, chosen = name.trimmingCharacters(in: .whitespaces)
        phase = .running(nil)
        work = Task {
            do {
                let made = try await Compress.run(vault: vault, walked: walked, folder: folder, name: chosen) { progress in
                    Task { @MainActor in if case .running = phase { phase = .running(progress) } }
                }
                await store.refresh(folder: folder.id)
                store.notify("Saved “\(made.name)”.")
                dismiss()
            } catch {
                if sessionRefused(error) { work = nil; dismiss(); return }
                phase = .failed((error as? ToolFailed)?.message ?? ErrorWords.say(error) ?? toolFailedMessage())
            }
            work = nil
        }
    }
}

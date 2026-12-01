import HushOSCore
import HushOSKit
import SwiftUI

/*
 * Extract (docs/file-tools-design.md, feature (d)): what the archive holds (read in a tool run),
 * the new folder's name, the password when a file needs one (checked before Extract is offered),
 * and the large-file card past what this phone takes easily. Extracting keeps the sheet up with its
 * progress and Stop, which asks first; a stop, a refusal or a failure leaves nothing in the folder
 * (Extract.run cleans up).
 */
struct ExtractSheet: View {
    @Environment(DriveStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let archive: Opened
    @State private var folder: Opened?
    @State private var look: Extract.Inspection?
    @State private var problem: String?
    @State private var password = ""
    @State private var checking = true
    @State private var phase = Phase.choosing
    @State private var work: Task<Void, Never>?
    @State private var askingStop = false
    /* The look in flight: a new one, or the sheet going, cancels it, so its reads and the tool slot go with it. */
    @State private var looking: Task<Void, Never>?
    /* A tar past 512 MiB (the row read, OpenArchive.reader): its size, until the person goes on; then `allowLarge`. */
    @State private var largeTar: UInt64?
    @State private var allowLarge = false

    enum Phase: Equatable {
        case choosing
        case running(Extract.Progress?)
        case failed(String)
    }

    private var busy: Bool { if case .running = phase { true } else { false } }
    private var asks: Bool { look?.password == .needed || look?.password == .wrong }
    private var ready: Bool { look?.password == Extract.Password.none || look?.password == .ok }
    private var large: Bool { (look?.total ?? 0) > Extract.limits.cardBytes }

    var body: some View {
        NavigationStack {
            Form {
                if let look {
                    Section {
                        Text("Into a new folder, “\(Extract.folderName(for: archive.name))”")
                        Text(holds(look)).foregroundStyle(.secondary)
                        if look.left > 0 {
                            Text(look.left == 1
                                ? "1 item won’t be extracted: a link, a special file or a path outside the folder."
                                : "\(look.left) items won’t be extracted: links, special files or paths outside the folder.")
                        }
                        if large && ready {
                            Text("This archive expands to \(bytes(look.total)). Extracting it takes a while and uses that much of your storage.")
                        }
                    }
                    if asks {
                        Section {
                            SecureField("Password", text: $password).textContentType(.password)
                        } footer: {
                            if look.password == .wrong && !checking { Text("That password doesn’t open this archive.").foregroundStyle(Alpine.danger) }
                        }
                        .disabled(busy)
                    }
                } else if let largeTar {
                    // Reading what is inside a tar reads all of it: asked first, as the viewer asks.
                    Section {
                        Text(ArchiveWords.archiveLarge(bytes(largeTar)))
                        Text(ArchiveWords.archiveLargeRisk).foregroundStyle(.secondary)
                    }
                } else if problem == nil {
                    Section { ProgressView { Text("Reading the archive") } }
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
            .navigationTitle("Extract")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    if busy { Button("Stop") { askingStop = true } } else { Button(problem == nil ? "Cancel" : "Close") { dismiss() } }
                }
                ToolbarItem(placement: .confirmationAction) {
                    if largeTar != nil {
                        Button("Continue") { goOnLarge() }
                    } else if asks {
                        Button("Open") { check(password) }.disabled(checking || password.isEmpty || busy)
                    } else {
                        Button(large ? "Continue" : "Extract") { extract() }.disabled(!ready || checking || busy || folder == nil)
                    }
                }
            }
            .confirmationDialog("Stop extracting?", isPresented: $askingStop, titleVisibility: .visible) {
                Button("Stop", role: .destructive) { work?.cancel() }
                Button("Keep going", role: .cancel) {}
            } message: {
                Text("What was extracted so far is deleted.")
            }
        }
        .interactiveDismissDisabled(busy)
        .onDisappear { looking?.cancel() }
        .task {
            do {
                folder = try await store.vault.editTarget(archive).folder
            } catch {
                if sessionRefused(error) { dismiss(); return }
                problem = ErrorWords.say(error) ?? toolFailedMessage()
                return
            }
            check(nil)
        }
    }

    private func holds(_ look: Extract.Inspection) -> String {
        let files = look.files == 1 ? "1 file" : "\(look.files) files"
        let folders = look.folders == 0 ? "" : look.folders == 1 ? ", 1 folder" : ", \(look.folders) folders"
        return "\(files)\(folders), \(bytes(look.total))"
    }

    private func bytes(_ count: UInt64) -> String { ByteCountFormatter.string(fromByteCount: Int64(count), countStyle: .file) }

    private func fraction(_ progress: Extract.Progress?) -> Double? {
        switch progress {
        case .folders(let done, let of), .files(let done, let of): of == 0 ? nil : Double(done) / Double(of)
        default: nil
        }
    }

    private func line(_ progress: Extract.Progress?) -> String {
        switch progress {
        case .folders(let done, let of): "Making folders, \(done) of \(of)"
        case .files(let done, let of): "\(done) of \(of) files"
        case .saving: "Saving"
        case nil: "Starting"
        }
    }

    /* A 401 under the extraction: the app's session check, never a line in the sheet. */
    private func sessionRefused(_ error: Error) -> Bool {
        let refusal: Error? = endsSession(error) ? error : (error as? SaveRunStopped)?.sessionRefusal
        guard let refusal else { return false }
        store.report(refusal)
        return true
    }

    /* The large-file card's Continue: the look again, and the run after it, allowed past 512 MiB. */
    private func goOnLarge() {
        largeTar = nil
        allowLarge = true
        check(nil)
    }

    private func check(_ tried: String?) {
        checking = true
        let vault = store.vault, archive = archive, allowLarge = allowLarge
        looking?.cancel()
        looking = Task {
            do {
                look = try await Extract.inspect(vault: vault, archive: archive, password: tried, allowLarge: allowLarge)
            } catch let large as ArchiveListConfirm {
                if Task.isCancelled { return }
                largeTar = large.size
            } catch {
                if Task.isCancelled { return }
                if sessionRefused(error) { dismiss(); return }
                problem = (error as? ToolFailed)?.message ?? ErrorWords.say(error) ?? toolFailedMessage()
            }
            checking = false
        }
    }

    private func extract() {
        guard let folder else { return }
        let vault = store.vault, archive = archive
        let tried = look?.password == .ok ? password : nil
        let allowLarge = allowLarge
        phase = .running(nil)
        work = Task {
            do {
                let made = try await Extract.run(vault: vault, archive: archive, folder: folder, password: tried, allowLarge: allowLarge) { progress in
                    Task { @MainActor in if case .running = phase { phase = .running(progress) } }
                }
                await store.refresh(folder: folder.id)
                let left = Extract.leftWords(made.left)
                // What was left out stays until read: it is a list, too long for a few seconds.
                if left.isEmpty { store.notify("Extracted into “\(made.folder.name)”.") } else {
                    store.notify("Extracted into “\(made.folder.name)”. \(left)", untilRead: true)
                }
                dismiss()
            } catch let large as ArchiveListConfirm {
                // The file became a tar past 512 MiB since the look (a family's replacement): asked again.
                phase = .choosing
                look = nil
                self.allowLarge = false
                largeTar = large.size
            } catch {
                if sessionRefused(error) { work = nil; dismiss(); return }
                phase = .failed((error as? ToolFailed)?.message ?? ErrorWords.say(error) ?? toolFailedMessage())
            }
            work = nil
        }
    }
}

import Foundation
import HushOSKit
import Observation
import UIKit
import UniformTypeIdentifiers

/*
 * Save to HushOS: what another app shared, copied into the app group as it arrives
 * (files are copied on disk, never held in memory, so a long video stays inside the
 * extension's memory limit), then sealed into the queue's folder and handed to a
 * background session on Save, as the app's own uploads are (ShareHandoff). A family folder's
 * is sealed as the queue's family upload, its family checked here first and again before it is
 * sealed (SaveTargets), and handed to the app as one. Words and behaviour follow Android's SaveToHushOS.
 */
@MainActor
@Observable
final class SaveModel {
    /* `left`: handed to HushOS as it came, which is locked. */
    enum Phase: Equatable { case opening, signedOut, ready, saving, left, done }

    struct Item: Identifiable {
        let id = UUID()
        var name: String
        var size: Int64?
        var mime: String?
        /* The copy in the app group. */
        var copy = StagedSave.Copy.reading
    }

    /* Every file read, or known not to be readable, and at least one to save. */
    var canSave: Bool { StagedSave.ready(items.map(\.copy))?.isEmpty == false }

    var phase: Phase = .opening
    /*
     * App lock is on: whose the files are, which wait for HushOS (ShareWaiting). The lock key is the app's alone, so nothing can be
     * sealed from here, and no folder is offered.
     */
    private var waiting: AccountOwner?
    var locked: Bool { waiting != nil }
    var items: [Item] = []
    /* "Saves the link as a file." for a page or a link; "Saves the text as a file." for text. */
    var note: String?
    var root: Places.Folder?
    var folder: Places.Folder?
    /* The families this account is an accepted member of, each with the folders it may save into: listed below Files. */
    var families: [SaveTargets.Family] = []
    var problem: String?
    /* Called once the uploads are handed over, to close the sheet. */
    @ObservationIgnored var saved: (() -> Void)?

    private var vault: Vault?
    private var targets: SaveTargets?
    private var staging: URL

    init() {
        NewInstallation.note()
        Unbacked.apply()
        ShareHandoff.sweepStaging()
        ShareWaiting.sweep()
        staging = ShareHandoff.staging.appendingPathComponent(UUID().uuidString, isDirectory: true)
    }

    // MARK: - Opening

    func open(_ extensionItems: [NSExtensionItem]) async {
        // What a deleted HushOS left signed in is nobody's here.
        await NewInstallation.settle()
        // Suspended by a 401 somewhere: the server is asked before anyone is told to sign in.
        if let session = SharedKeychain.session, !SharedKeychain.isLeaving(session) { _ = await Auth.settled(session) }
        // The session's own family sync, none once that session ended: the gate every family call here goes through.
        if AppLock.shared.isOn, let session = SharedKeychain.sessionInUse {
            waiting = AccountOwner(session)
        } else {
            guard let vault = Vault.fromKeychain(), let sync = FamilySync.shared(for: vault) else { phase = .signedOut; return }
            self.vault = vault
            targets = SaveTargets(vault: vault, families: sync)
        }
        // Plaintext of what was shared, until it is sealed: never in a backup.
        if waiting != nil {
            staging = ShareWaiting.sheet()
        } else {
            Unbacked.folder(ShareHandoff.staging)
            try? FileManager.default.createDirectory(at: staging, withIntermediateDirectories: true)
            // This sheet's: another sheet's sweep leaves it while this process runs.
            ShareHandoff.claim(staging)
        }
        phase = .ready
        guard let vault else { return await read(extensionItems) }
        async let place: Void = findFolder(vault)
        await read(extensionItems)
        await place
    }

    /*
     * The folder last added to, if it is still there and not in the Trash (a family folder's only once its family is
     * checked again here); else Files. Then the families are listed for the picker.
     */
    private func findFolder(_ vault: Vault) async {
        let rootId: String
        do { rootId = try await vault.rootId() } catch {
            problem = DriveAPIError.refusesDrive(error) ? DriveAPIError.unloaded : "Couldn’t reach HushOS. Check your connection and try again."
            return
        }
        let top = Places.Folder(id: rootId, name: "Files")
        root = top
        if let last = Places.last(), last.family != nil, let targets, (try? await targets.open(last)) != nil {
            folder = last
        } else if let last = Places.last(), last.family == nil, last.id != rootId, let found = try? await vault.resolve(last.id), found.isFolder, found.node.trashedAt == nil {
            folder = Places.Folder(id: found.id, name: found.name)
        } else {
            folder = top
        }
        await loadFamilies()
    }

    /* The families for the picker; none when they can't be listed (your own drive still is). */
    private func loadFamilies() async {
        guard let targets else { return }
        do { families = try await targets.listFamilies() } catch is SaveTargets.SessionEnded {
            // A save under way finds out for itself, and says what came of it.
            if phase != .saving { ended() }
        } catch {}
    }

    /* The folders in a folder, for the picker: none in the trash, by name; a family folder's once its family is checked again. */
    func folders(in target: Places.Folder) async throws -> [Opened] {
        guard let targets else { return [] }
        return try await targets.folders(in: target)
    }

    /* Back in front: the lock may have been turned on in HushOS meanwhile. A save under way finds out for itself. */
    func back() {
        if vault != nil, phase == .ready, AppLock.shared.isOn { ended() }
    }

    /* What this sheet opened is over: the lock was turned on meanwhile, and the files wait for HushOS, or nobody is signed in. */
    private func ended() {
        // The families' answer may still come after that.
        guard waiting == nil else { return }
        guard AppLock.shared.isOn, let owner = vault.map({ AccountOwner($0.api.session) }), SharedKeychain.sessionInUse.map(AccountOwner.init) == owner else { phase = .signedOut; return }
        (waiting, folder, root, families, problem) = (owner, nil, nil, [], nil)
        (vault, targets) = (nil, nil)
        ShareWaiting.shut(staging)
        phase = .ready
    }

    // MARK: - Reading what was shared

    private func read(_ extensionItems: [NSExtensionItem]) async {
        var files: [(NSItemProvider, UTType)] = []
        var link: (url: URL, title: String?)?
        var text: String?
        for item in extensionItems {
            let title = item.attributedContentText?.string ?? item.attributedTitle?.string
            for provider in item.attachments ?? [] {
                // A browser's page through the preprocessing script: its title and address.
                if provider.hasItemConformingToTypeIdentifier(UTType.propertyList.identifier),
                   let page = await Self.pageResults(provider), let url = page.url {
                    link = (url, page.title ?? title)
                } else if let type = Self.fileType(of: provider) {
                    files.append((provider, type))
                } else if provider.hasItemConformingToTypeIdentifier(UTType.url.identifier), let url = await Self.url(provider) {
                    if link == nil { link = (url, title) }
                } else if provider.hasItemConformingToTypeIdentifier(UTType.plainText.identifier), let shared = await Self.text(provider) {
                    text = shared
                }
            }
        }
        // A page's PDF or web archive (Safari's Options) is the file; its address is not saved twice.
        if !files.isEmpty {
            items = files.map { provider, type in Item(name: Self.name(provider.suggestedName, type: type), mime: type.preferredMIMEType) }
            let waits = waiting != nil
            await withTaskGroup(of: (Int, URL?, Int64?, String?).self) { group in
                for (index, entry) in files.enumerated() {
                    let target = staging.appendingPathComponent(UUID().uuidString)
                    group.addTask { await Self.copy(entry.0, type: entry.1, to: target, waits: waits).map { (index, $0.url, $0.size, $0.name) } ?? (index, nil, nil, nil) }
                }
                for await (index, url, size, name) in group {
                    // The lock was turned on while this one was still coming.
                    if !waits, waiting != nil, let url { ShareWaiting.protect(url) }
                    items[index].copy = url.map { .here($0) } ?? .unreadable
                    items[index].size = size
                    // A file shared from Files keeps its own name; a photo's suggested name gets its type's extension.
                    if let name, items[index].name.hasPrefix("Shared file") { items[index].name = name }
                }
            }
            return
        }
        let saved: SharedText.Saved?
        if let link {
            saved = SharedText.of(text: link.url.absoluteString, subject: link.title)
        } else {
            saved = SharedText.of(text: text, subject: nil)
        }
        guard let saved else { return }
        let target = staging.appendingPathComponent(UUID().uuidString)
        let written = (try? Data(saved.body.utf8).write(to: target, options: waiting == nil ? [] : .completeFileProtection)) != nil
        items = [Item(name: saved.name, size: Int64(saved.body.utf8.count), mime: "text/plain", copy: written ? .here(target) : .unreadable)]
        note = saved.link ? "Saves the link as a file." : "Saves the text as a file."
    }

    /*
     * The richest file-like type a provider offers: not an address or the script's results.
     * Text counts as a file only when it comes with a file name (a .txt or .md from Files);
     * a few lines shared from a note are saved as text instead. Photos offers a JPEG made for the sheet before the HEIC it
     * holds: the HEIC is taken. Both are the photo as edited there, and without its place when the sheet's Options leave it out.
     */
    private static func fileType(of provider: NSItemProvider) -> UTType? {
        var first: UTType?
        let named = !((provider.suggestedName ?? "") as NSString).pathExtension.isEmpty
        for identifier in provider.registeredTypeIdentifiers {
            guard let type = UTType(identifier) else { continue }
            if type.conforms(to: .url) || type.conforms(to: .propertyList) { continue }
            if type.conforms(to: .plainText), !named { continue }
            guard type.conforms(to: .data) || type.conforms(to: .package) || type.conforms(to: .content) else { continue }
            if first == nil {
                first = type
                if type != .jpeg { break }
            } else if type.conforms(to: .heic) || type.conforms(to: .heif) {
                return type
            }
        }
        return first
    }

    /* A name with the type's extension, as the drive shows it. */
    static func name(_ suggested: String?, type: UTType) -> String {
        let base = suggested?.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: "/", with: " ") ?? ""
        let stem = base.isEmpty ? "Shared file" : base
        guard let ext = type.preferredFilenameExtension else { return stem }
        let said = (stem as NSString).pathExtension
        if said.isEmpty { return stem + "." + ext }
        // Named for the JPEG offered first, though the HEIC was taken.
        if type.conforms(to: .heif) || type.conforms(to: .heic), UTType(filenameExtension: said)?.conforms(to: .jpeg) == true {
            return (stem as NSString).deletingPathExtension + "." + ext
        }
        return stem
    }

    /* Copies the provider's file into the staging folder, on disk; nil when it couldn't be read. */
    nonisolated private static func copy(_ provider: NSItemProvider, type: UTType, to target: URL, waits: Bool) async -> (url: URL, size: Int64, name: String?)? {
        await withCheckedContinuation { continuation in
            _ = provider.loadFileRepresentation(for: type, openInPlace: false) { url, _, _ in
                // A document that is really a folder can't be sealed: it is said, as one that couldn't be read.
                guard let url, ShareWaiting.isFile(url),
                      (try? waits ? ShareWaiting.copy(url, to: target) : FileManager.default.copyItem(at: url, to: target)) != nil else { return continuation.resume(returning: nil) }
                let size = (try? FileManager.default.attributesOfItem(atPath: target.path)[.size] as? Int64) ?? nil
                // The temporary file's name is the file's own when it came from Files.
                let own = url.lastPathComponent
                continuation.resume(returning: (target, size ?? 0, own.isEmpty ? nil : own))
            }
        }
    }

    nonisolated private static func pageResults(_ provider: NSItemProvider) async -> (url: URL?, title: String?)? {
        await withCheckedContinuation { continuation in
            provider.loadItem(forTypeIdentifier: UTType.propertyList.identifier) { item, _ in
                guard let dictionary = item as? NSDictionary,
                      let results = dictionary[NSExtensionJavaScriptPreprocessingResultsKey] as? [String: Any] else { return continuation.resume(returning: nil) }
                let title = (results["title"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
                continuation.resume(returning: ((results["url"] as? String).flatMap(URL.init(string:)), title?.isEmpty == false ? title : nil))
            }
        }
    }

    nonisolated private static func url(_ provider: NSItemProvider) async -> URL? {
        await withCheckedContinuation { continuation in
            provider.loadItem(forTypeIdentifier: UTType.url.identifier) { item, _ in
                continuation.resume(returning: item as? URL ?? (item as? String).flatMap(URL.init(string:)))
            }
        }
    }

    nonisolated private static func text(_ provider: NSItemProvider) async -> String? {
        await withCheckedContinuation { continuation in
            provider.loadItem(forTypeIdentifier: UTType.plainText.identifier) { item, _ in
                continuation.resume(returning: item as? String ?? (item as? Data).map { String(decoding: $0, as: UTF8.self) })
            }
        }
    }

    // MARK: - Saving

    /*
     * Seals each file into the queue's folder and hands its parts to the background session,
     * holding the note; waits a few seconds, finishing here what landed in that time (a photo
     * usually does; the app might never be woken for it otherwise); then releases the rest to
     * the app, which shows them in the transfers list and finishes them.
     */
    func save() async {
        if let waiting { return await leave(for: waiting) }
        guard canSave, let vault, let targets, let target = folder else { return }
        phase = .saving
        problem = nil
        // Signed out or another account mid-sheet: nothing is sealed, and nothing is offered.
        guard targets.stands() else { return ended() }
        let listed: [Opened]
        if let family = target.family {
            // Checked again: a family that's gone or refused, or a folder that no longer opens, stops it in its own words.
            do { listed = try await targets.open(target) } catch {
                if error is SaveTargets.SessionEnded { return ended() }
                if SaveTargets.notInFamily(error) { families.removeAll { $0.groupId.lowercased() == family.groupId.lowercased() } }
                problem = StagedSave.words(error)
                phase = .ready
                return
            }
        } else {
            listed = (try? await targets.open(target)) ?? []
        }
        let taken = FreeNames(taken: listed.filter { !$0.isFolder }.map(\.name))
        var notes: [ShareHandoff] = []
        var sent: Set<UUID> = []
        let uploads = ShareUploads.shared
        for item in items {
            guard case .here(let copy) = item.copy else { continue }
            let name = taken.next(name: item.name)
            let id = UUID()
            do {
                Unbacked.folder(ShareHandoff.transfers)
                // Failing or cancelled before the note is written, the sheet still has the copy for Try again (StagedSave).
                let note = try await StagedSave.seal(copy, in: ShareHandoff.directory(id)) { content in
                    let thumbnail = await Thumbnails.make(for: content, name: item.name, mime: item.mime, room: PreviewPlan.inShareSheet)
                    let sealed: Vault.SealedUpload
                    if let family = target.family {
                        var upload = FamilyUpload(family: family, folderId: target.id, name: name, mime: item.mime, replacingId: nil, replacingVersionId: nil)
                        try await targets.sealFamily(&upload, in: ShareHandoff.directory(id), thumbnail: thumbnail)
                        guard let made = upload.sealed else { throw DriveAPIError.server(409, StagedSave.failed) }
                        sealed = made
                    } else {
                        try targets.requireStands()
                        sealed = try await vault.sealUpload(fileURL: content, name: name, mime: item.mime, in: target.id, replacing: nil,
                                                            thumbnail: thumbnail, into: ShareHandoff.directory(id))
                    }
                    let note = ShareHandoff(id: id, name: name, folderId: target.id, mime: item.mime, size: item.size, sealed: sealed,
                                            owner: AccountOwner(vault.api.session), family: target.family)
                    try note.write()
                    return note
                }
                uploads.start(note)
                notes.append(note)
                sent.insert(item.id)
            } catch {
                // Never nothing: a cancellation saved nothing either, and the sheet must not say Saved.
                problem = StagedSave.words(error)
            }
        }
        // What went to the queue leaves the sheet; what didn't stays, with why, to try again.
        items.removeAll { sent.contains($0.id) }
        if notes.isEmpty, problem != nil { return stopped() }
        Places.used(target)
        // Small files land in a moment: finish them here, then let the app have the rest.
        let deadline = Date().addingTimeInterval(6)
        var open = notes
        while !open.isEmpty, Date() < deadline {
            try? await Task.sleep(for: .milliseconds(300))
            for note in open where uploads.landed(note.id).count == note.sealed.partCount {
                // Landed even when its row doesn't open in this process (UploadLanded): finished either way.
                let finished: Bool
                if let family = note.family {
                    // A family folder's finishes as the queue's family upload does (the family opened, the plaintext then gone).
                    let upload = FamilyUpload(family: family, folderId: note.folderId, name: note.name, mime: note.mime, replacingId: nil, replacingVersionId: nil,
                                              sealed: note.sealed, etags: uploads.landed(note.id))
                    finished = await targets.finishFamily(upload, in: ShareHandoff.directory(note.id))
                } else {
                    do { _ = try await vault.finishUpload(note.sealed, etags: uploads.landed(note.id)); finished = true } catch is UploadLanded { finished = true } catch { finished = false }
                }
                if finished {
                    try? FileManager.default.removeItem(at: ShareHandoff.directory(note.id))
                    open.removeAll { $0.id == note.id }
                }
            }
        }
        for var note in open {
            note.released = true
            try? note.write()
        }
        // Some saved, some not: the sheet stays on the ones that didn't, rather than closing as if all had.
        if problem != nil { return stopped() }
        phase = .done
        saved?()
    }

    /* Not all of it was saved. Where App lock was turned on meanwhile, that is why, and the rest waits for HushOS. */
    private func stopped() {
        phase = .ready
        if AppLock.shared.isOn { ended() }
    }

    private func leave(for owner: AccountOwner) async {
        let files = items.compactMap { item in if case .here(let copy) = item.copy { ShareWaiting.File(name: item.name, mime: item.mime, copy: copy) } else { nil } }
        guard canSave, !files.isEmpty else { return }
        problem = nil
        phase = .saving
        do {
            // Off the screen's own thread: they are copied, and one may be large.
            try await Task.detached { try ShareWaiting.leave(files, of: owner) { SharedKeychain.sessionInUse.map(AccountOwner.init) == owner } }.value
            phase = .left
        } catch CocoaError.userCancelled {
            phase = .signedOut
        } catch {
            problem = StagedSave.words(error)
            phase = .ready
        }
    }

    /* Closed or saved: the staged copies go (saved ones were moved into the queue already). */
    func close() {
        try? FileManager.default.removeItem(at: staging)
    }
}

import FileProvider
import HushOSKit
import UniformTypeIdentifiers
import os

private let log = Logger(subsystem: "com.hushos.app.files", category: "extension")

/*
 * HushOS in the Files app. The session and the remembered device come from the
 * shared keychain; every key is opened in the Rust core; content is fetched by
 * chunk and decrypted here, and uploaded the same way. Folders, renames, moves
 * and the trash go through the Drive API with envelopes sealed here.
 */
final class FileProviderExtension: NSObject, NSFileProviderReplicatedExtension, NSFileProviderThumbnailing {
    private let domain: NSFileProviderDomain
    /*
     * Every call goes through the gate: the session must belong to the account this location was
     * added for (FilesDomainOwner), or nothing is listed, read or sent, and a location still
     * holding another account's pending folders and files is refused until the app replaces it.
     */
    private let gate = FilesGate<Vault>(
        owner: { FilesDomainOwner.shared.read() },
        session: { SharedKeychain.sessionInUse },
        changed: { owner in
            TemporaryCopies.claim(owner)
            // Someone is signed in again (from the Files sheet or the app): the next refusal may ask again.
            if owner != nil { SignInPrompt.reset() }
        },
        // The drive's location is another account's (before the app replaces it): copies not of the account signed in go.
        refusedForeign: { owner in TemporaryCopies.claim(owner) },
        over: { $0.close() },
        allowed: { try AppLock.shared.requireFilesAllowed() },
        make: { Vault(api: DriveAPI(session: $0), session: $0) }
    )

    /* The family this location is for (FamilyFileIds); nil for the drive's. */
    let family: String?

    /*
     * A family location's way to its family: the session must be the account its record names
     * (another's, or nobody: `.notAuthenticated`), and the family is that session's vault's own sync
     * in this process (one vault per session, so the ledger and the syncs take turns per family).
     */
    private lazy var familyGate: FilesGate<FamilyFilesSource>? = family.map { groupId in
        FilesGate<FamilyFilesSource>(
            owner: { (try? FamilyDomainRecords.shared.read())?[groupId]?.owner },
            session: { SharedKeychain.sessionInUse },
            changed: { owner in
                TemporaryCopies.claim(owner)
                if owner != nil { SignInPrompt.reset() }
            },
            // Another account's family location (it outlived a switch): refused alone and taken away; the account signed
            // in keeps its copies and its other families' sources.
            refusedForeign: { owner in
                TemporaryCopies.claim(owner)
                FamilyFilesDomains.shared.dropForeign(groupId, current: owner)
            },
            // With App lock on it goes though the session stands.
            over: { Vault.letGo(ofShared: $0.vault, signedIn: AppLock.shared.isOn ? nil : SharedKeychain.sessionInUse) },
            allowed: { try AppLock.shared.requireFilesAllowed() },
            ended: { $0.vault.isOver },
            make: { session in
                let vault = Vault.shared(for: session)
                guard let sync = FamilySync.shared(for: vault) else { return nil }
                return FamilyFilesSource(groupId: groupId, vault: vault, sync: sync)
            }
        )
    }

    /*
     * Every call of a family location: its record first. A family let go of (no record) is gone
     * from this location whoever is signed in, without asking the server; then the gate.
     */
    func requireFamily() throws -> FamilyFilesSource {
        guard let family, let familyGate else { throw NSFileProviderError(.noSuchItem) }
        switch FamilyDomainRecords.shared.admission(family, owner: SharedKeychain.session.map(AccountOwner.init)) {
        case .letGo:
            // Let go of (by a process that couldn't reach this one's copies): what this process decrypted of it goes first.
            FamilyFilesDomains.shared.sweepUnrecorded()
            throw FamilyFilesError.letGo
        case .unreadable: throw GuardError.unreadable
        case .admitted, .otherAccount: break
        }
        return try familyGate.open()
    }

    /* The family location's name, as its record keeps it. */
    private var familyName: String {
        family.flatMap { (try? FamilyDomainRecords.shared.read())?[$0]?.name } ?? domain.displayName
    }

    required init(domain: NSFileProviderDomain) {
        self.domain = domain
        family = FamilyFileIds.group(ofDomain: domain.identifier.rawValue)
        NewInstallation.note()
        Unbacked.apply()
        // Copies of family folders no record names any more (let go of while this process was away) go before anything is answered.
        FamilyFilesDomains.shared.sweepUnrecorded()
        Self.finishOwedWipe()
        // Decrypted downloads (and partials) Files never took, older than a day.
        TemporaryCopies.sweep()
        #if os(macOS)
        TemporaryCopies.sweepDownloads()
        TemporaryCopies.sweep(in: Unbacked.familyCopies)
        #endif
        super.init()
    }

    /*
     * Called as the system lets this instance go, a sign-out's removal of the location included.
     * Signed out (no session left), this process's temporary folder goes: Files' decrypted
     * downloads not moved into place and the record of whose they are, which nothing else can
     * reach (the app can't open this extension's container).
     */
    func invalidate() {
        // A session the server said is over or removed is nobody's either, though it may still be stored as this runs.
        if let session = SharedKeychain.session {
            if let verdict = SessionVerdicts.of(session), [.ended, .removed].contains(verdict) { TemporaryCopies.claim(nil) }
        } else {
            TemporaryCopies.claim(nil)
        }
        // A family location removed (or any let go of meanwhile): its copies in this process go with it.
        FamilyFilesDomains.shared.sweepUnrecorded()
    }

    /* An account's wipe the app put off, or was stopped in, or never got to (`NewInstallation`): its data goes here too, off whichever thread Files called on. */
    private static func finishOwedWipe() { Task.detached { if await NewInstallation.settle() { await AccountWipe.finishOwed() } } }

    static func translate(_ error: Error, domain: NSFileProviderDomainIdentifier = FilesDomain.identifier) -> Error {
        // An error's text can carry decrypted names and paths: only its type is public.
        log.error("\(String(describing: type(of: error)), privacy: .public) \(String(describing: error), privacy: .private)")
        switch error {
        case let refused as NSFileProviderError:
            // The gate's refusal (signed out, or another account's location) reaches Files as it is.
            if refused.code == .notAuthenticated {
                finishOwedWipe()
                SignInPrompt.ask(domain)
            }
            return refused
        case DriveAPIError.notAuthenticated where !endsSession(error, current: SharedKeychain.session):
            // A late 401 of a session no longer stored (signed in again meanwhile): nothing to sign in to; Files tries again.
            return NSFileProviderError(.cannotSynchronize)
        case DriveAPIError.notAuthenticated:
            SignInPrompt.ask(domain)
            return NSFileProviderError(.notAuthenticated)
        // Or of a session that ended under it: Files asks again, under the next one or to be told to sign in.
        case DriveAPIError.transport, is CatchingUp, is SessionOver:
            // Out of reach, or catching up with the server before a write: Files tries again, and nothing was lost.
            return NSFileProviderError(.serverUnreachable)
        case is CancellationError:
            return CocoaError(.userCancelled)
        case let failure as CoreError:
            // Files accepts only Cocoa and FileProvider errors; the core's sentence survives in userInfo, never its type's description.
            return CocoaError(.fileReadCorruptFile, userInfo: [NSLocalizedDescriptionKey: ErrorWords.say(failure) ?? ErrorWords.generic])
        case DriveAPIError.notFound(let message):
            // Only a node the server no longer has is "no such item"; Files removes those locally.
            return message == "This item no longer exists."
                ? NSFileProviderError(.noSuchItem)
                : CocoaError(.fileReadUnknown, userInfo: [NSLocalizedDescriptionKey: message])
        case DriveAPIError.trashed:
            // Files shows no HushOS trash, so an item trashed elsewhere (or under a trashed folder) is gone
            // from this location: saying so lets Files drop it instead of keeping a copy it can't sync.
            return NSFileProviderError(.noSuchItem)
        case DriveAPIError.server(_, let message):
            return CocoaError(.fileReadUnknown, userInfo: [NSLocalizedDescriptionKey: message])
        default:
            // Files shows this text: HushOS's own words, or plain ones, never the error's own description.
            return CocoaError(.fileReadUnknown, userInfo: [NSLocalizedDescriptionKey: ErrorWords.say(error) ?? ErrorWords.generic])
        }
    }

    /*
     * The session in the keychain wins: a sign-in from the Files sheet or the app, or a new
     * session after a password change or key reset, replaces a vault built on the old token.
     * Signed out, or another account in: refused, and the files this extension decrypted for
     * the last one go (TemporaryCopies.claim), so Files never answers from an account that has
     * left the phone and never sends one account's pending changes under another's session.
     */
    private func requireVault() throws -> Vault {
        try gate.open()
    }

    func item(for identifier: NSFileProviderItemIdentifier, request: NSFileProviderRequest,
              completionHandler: @escaping (NSFileProviderItem?, Error?) -> Void) -> Progress {
        let progress = Progress(totalUnitCount: 1)
        if identifier == .trashContainer {
            completionHandler(ContainerItem(.trashContainer, name: "Trash"), nil)
            progress.completedUnitCount = 1
            return progress
        }
        if identifier == .workingSet {
            completionHandler(nil, NSFileProviderError(.noSuchItem))
            progress.completedUnitCount = 1
            return progress
        }
        if family != nil {
            Task {
                do {
                    let item = try await familyItem(identifier, source: try requireFamily(), name: familyName)
                    try AppLock.shared.requireFilesAllowed()
                    completionHandler(item, nil)
                } catch {
                    completionHandler(nil, FamilyErrors.translate(error, domain: self.domain.identifier))
                }
                progress.completedUnitCount = 1
            }
            return progress
        }
        Task {
            var asked: Vault?
            do {
                let vault = try requireVault()
                asked = vault
                let rootId = try await vault.rootId()
                let opened: Opened
                if identifier == .rootContainer {
                    _ = try await vault.listChildren(of: rootId)
                    guard let rootItem = try await vault.heldItem(rootId) else { throw NSFileProviderError(.noSuchItem) }
                    opened = rootItem
                } else {
                    opened = try await vault.resolve(identifier.rawValue)
                }
                try AppLock.shared.requireFilesAllowed()
                completionHandler(FileProviderItem(opened, rootId: rootId), nil)
            } catch {
                completionHandler(nil, Self.translate(await Self.said(error, of: identifier, asked)))
            }
            progress.completedUnitCount = 1
        }
        return progress
    }

    func fetchContents(for itemIdentifier: NSFileProviderItemIdentifier, version requestedVersion: NSFileProviderItemVersion?,
                       request: NSFileProviderRequest,
                       completionHandler: @escaping (URL?, NSFileProviderItem?, Error?) -> Void) -> Progress {
        let progress = Progress(totalUnitCount: 100)
        if family != nil {
            let task = Task {
                do {
                    let (file, item) = try await familyContents(itemIdentifier, source: try requireFamily(), progress: progress)
                    try Self.stillAllowed(file)
                    completionHandler(file, item, nil)
                } catch {
                    completionHandler(nil, nil, FamilyErrors.translate(error, domain: self.domain.identifier))
                }
            }
            progress.cancellationHandler = { task.cancel() }
            return progress
        }
        let task = Task {
            var asked: Vault?
            do {
                // The vault first (opening may claim this folder for the account), then the copy's gate, kept to that
                // vault's session: an account change after it writes nothing, and the claim itself never refuses this download.
                let vault = try self.gate.open()
                asked = vault
                let copyGate = vault.copyGate(familyWorkspace: nil)
                let rootId = try await vault.rootId()
                // Decrypted into the extension's own temporary directory; Files moves it into place. The path is the
                // item's and its version's, so when Files asks again after a failure the partial is continued, not orphaned.
                let item = try await vault.resolve(itemIdentifier.rawValue)
                let directory = Unbacked.downloads
                    .appendingPathComponent("\(item.id)/\(item.node.currentVersion?.id ?? "none")", isDirectory: true)
                try copyGate.perform {
                    #if os(macOS)
                    // Marked out of backups as it is made: a Mac keeps it in the shared folder, which a backup takes.
                    Unbacked.folder(Unbacked.downloads)
                    #endif
                    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
                }
                let file = directory.appendingPathComponent("content")
                try await vault.download(itemIdentifier.rawValue, to: file, gate: copyGate) { fraction in
                    progress.completedUnitCount = Int64(fraction * 100)
                }
                let opened = try await vault.resolve(itemIdentifier.rawValue)
                try Self.stillAllowed(file)
                completionHandler(file, FileProviderItem(opened, rootId: rootId), nil)
            } catch {
                completionHandler(nil, nil, Self.translate(await Self.said(error, of: itemIdentifier, asked)))
            }
        }
        progress.cancellationHandler = { task.cancel() }
        return progress
    }

    /* App lock turned on while it was downloaded: the copy goes, and isn't handed over. */
    private static func stillAllowed(_ file: URL) throws {
        do { try AppLock.shared.requireFilesAllowed() } catch { try? FileManager.default.removeItem(at: file); throw error }
    }

    private func parentNodeId(_ identifier: NSFileProviderItemIdentifier, vault: Vault) async throws -> String {
        identifier == .rootContainer ? try await vault.rootId() : identifier.rawValue
    }

    /*
     * What the disk keeps and HushOS has nowhere for: tags, a file's own dates, extended attributes, whether it can be run. On a
     * Mac they are handed back as still to do: asked once more and given back unchanged, the system takes them for unsupported
     * and leaves them as they are. Acknowledged, it would write HushOS's answer over them, which is nothing.
     */
    private static func unsupported(_ fields: NSFileProviderItemFields) -> NSFileProviderItemFields {
        #if os(macOS)
        fields.subtracting([.contents, .filename, .parentItemIdentifier])
        #else
        fields.subtracting([.contents, .filename, .parentItemIdentifier, .contentModificationDate, .creationDate, .lastUsedDate, .tagData, .favoriteRank, .extendedAttributes])
        #endif
    }

    #if os(macOS)
    /* What Safari is still downloading is a bundle with its own notes inside. A folder somebody gave the same ending isn't. */
    private static func isSafarisDownload(_ item: NSFileProviderItem, _ url: URL?) -> Bool {
        guard item.filename.lowercased().hasSuffix(".download"), let url, let notes = NSDictionary(contentsOf: url.appendingPathComponent("Info.plist")) else { return false }
        return notes.allKeys.contains { ($0 as? String)?.hasPrefix("DownloadEntry") == true }
    }
    #endif

    /*
     * A document that is a folder of files (`.rtfd`, an app, some Pages documents). The system hands it over as one item and
     * wants one regular file back for it, which HushOS has no form for. It stays where it was put, and Finder and the app say why.
     */
    private static let folderDocument = NSFileProviderError(.cannotSynchronize, userInfo: [NSLocalizedDescriptionKey:
        "This is a folder of files, which HushOS can’t save yet. It stays on this Mac. Compress it first."])

    private static let familyReadOnly = "It stays on this Mac. Add it to the family on the web."

    /*
     * The app is told what can't be saved and why (nil: it is saved). Not what goes by itself once there is a connection or a
     * sign-in, nor what the system settles (a name that is taken, an item that is gone).
     */
    private func told(_ item: NSFileProviderItem, _ error: Error?, _ vault: Vault) {
        #if os(macOS)
        var why: String?
        switch error {
        case nil: break
        case let error as NSFileProviderError:
            switch error.code {
            case .insufficientQuota: why = DriveAPIError.noRoom
            case .cannotSynchronize:
                guard let words = error.userInfo[NSLocalizedDescriptionKey] as? String else { return }
                why = words
            default: return
            }
        case let error as CocoaError where error.code == .userCancelled: return
        case let error?: why = error.localizedDescription
        }
        vault.diskRefusals.note(item.itemIdentifier.rawValue, name: item.filename, folder: item.parentItemIdentifier.rawValue, why: why)
        #endif
    }

    /* What `error` of a request about an item says. The system lets go of one that is gone, so only the drive's own word is that (`Vault.verdict`). */
    static func said(_ error: Error, of item: NSFileProviderItemIdentifier, _ vault: Vault?) async -> Error {
        guard let vault else { return error }
        return await vault.verdict(of: error, on: [.rootContainer, .workingSet, .trashContainer].contains(item) ? nil : item.rawValue)
    }

    /* An error of a change made on disk. A name that is taken is the system's to settle, and no room is said as that. */
    private static func translateChange(_ error: Error, rootId: String? = nil) -> Error {
        switch error {
        case let taken as DiskCollision:
            return NSError.fileProviderErrorForCollision(with: FileProviderItem(taken.existing, rootId: rootId ?? ""))
        case let gone as DiskFolderGone:
            // The folder, not what was put in it: the system makes it again first.
            return NSError.fileProviderErrorForNonExistentItem(withIdentifier: gone.id == rootId ? .rootContainer : NSFileProviderItemIdentifier(gone.id))
        case is DiskFolderNotEmpty:
            return NSFileProviderError(.directoryNotEmpty)
        #if os(macOS)
        case DriveAPIError.server(402, _), DriveAPIError.server(413, _), DriveAPIError.server(507, _):
            return NSFileProviderError(.insufficientQuota)
        #endif
        default:
            return AppLock.changeRefused(translate(error))
        }
    }

    /* A folder or a file from Files or Finder: a sealed folder node, or an encrypted upload. */
    func createItem(basedOn itemTemplate: NSFileProviderItem, fields: NSFileProviderItemFields, contents url: URL?,
                    options: NSFileProviderCreateItemOptions = [], request: NSFileProviderRequest,
                    completionHandler: @escaping (NSFileProviderItem?, NSFileProviderItemFields, Bool, Error?) -> Void) -> Progress {
        let progress = Progress(totalUnitCount: 100)
        let isFolder = itemTemplate.contentType == .folder
        #if os(macOS)
        let isDirectory = isFolder || itemTemplate.contentType?.conforms(to: .directory) == true
        // What the Mac and its apps leave in a folder, and a link to somewhere on this Mac, stay here, and are no failure.
        if HushOSKit.staysOnDisk(itemTemplate.filename, folder: isDirectory) || itemTemplate.contentType == .symbolicLink || Self.isSafarisDownload(itemTemplate, url) {
            completionHandler(nil, [], false, NSFileProviderError(.excludedFromSync))
            return progress
        }
        #endif
        if let family {
            // Read only: nothing is made in it from Files.
            #if os(macOS)
            // Its folders are locked, and its top can't be: what is put there stays, and the app says so.
            do {
                try requireFamily().vault.diskRefusals.note(itemTemplate.itemIdentifier.rawValue, name: itemTemplate.filename,
                                                            folder: itemTemplate.parentItemIdentifier.rawValue, why: Self.familyReadOnly, family: family)
                completionHandler(nil, [], false, NSFileProviderError(.cannotSynchronize, userInfo: [NSLocalizedDescriptionKey: Self.familyReadOnly]))
            } catch {
                // Nobody signed in, or not just now: asked again once that is over, and said then.
                completionHandler(nil, [], false, FamilyErrors.translate(error, domain: domain.identifier))
            }
            #else
            completionHandler(nil, [], false, CocoaError(.fileWriteNoPermission))
            #endif
            return progress
        }
        let task = Task {
            var rootId: String?
            var admitted: Vault?
            do {
                // The picture first, as a video's can take half a minute: what is in the folder is asked after it.
                let mime = itemTemplate.contentType?.preferredMIMEType
                let (vault, thumbnail) = try await self.gate.open {
                    if let url, !isFolder { await PreviewsAtSave.shared.make(for: url, name: itemTemplate.filename, mime: mime, item: itemTemplate.itemIdentifier.rawValue) } else { nil }
                }
                admitted = vault
                #if os(macOS)
                if isDirectory, !isFolder { throw Self.folderDocument }
                #endif
                let top = try await vault.rootId()
                rootId = top
                let parentId = try await parentNodeId(itemTemplate.parentItemIdentifier, vault: vault)
                // The same each time the system asks for this one, and nobody's else.
                let key = itemTemplate.itemIdentifier.rawValue
                let mayExist = options.contains(.mayAlreadyExist)
                log.notice("new \(key, privacy: .public): options \(options.rawValue), contents \(url != nil)")
                let created: Opened
                // Not what is on disk: someone saved over it before its answer came, and theirs is fetched.
                var fetch = false
                if isFolder {
                    created = try await vault.addFolderFromDisk(key, name: itemTemplate.filename, in: parentId, mayExist: mayExist)
                } else if let url {
                    let contents = DiskContents(file: url, mime: mime, thumbnail: thumbnail) { fraction in
                        progress.completedUnitCount = Int64(fraction * 100)
                    }
                    let made = try await vault.addFromDisk(key, contents, name: itemTemplate.filename, in: parentId, mayExist: mayExist)
                    PreviewsAtSave.shared.saved(key)
                    created = made.file
                    fetch = !made.current
                } else if mayExist {
                    // A file the system has only the name of: HushOS's, or nobody's.
                    let known = try await vault.knownOnDisk(itemTemplate.filename, in: parentId)
                    completionHandler(known.map { FileProviderItem($0, rootId: top) }, [], false, nil)
                    return
                } else {
                    throw CocoaError(.featureUnsupported)
                }
                #if os(macOS)
                let pending = Self.unsupported(fields)
                #else
                let pending: NSFileProviderItemFields = []
                #endif
                told(itemTemplate, nil, vault)
                completionHandler(FileProviderItem(created, rootId: top), pending, fetch, nil)
            } catch {
                let said = Self.translateChange(await Self.said(error, of: itemTemplate.parentItemIdentifier, admitted), rootId: rootId)
                if AppLock.shared.isOn { FilesOpened.unsent.note(itemTemplate.itemIdentifier.rawValue, changed: false) }
                if let admitted { told(itemTemplate, said, admitted) }
                completionHandler(nil, [], false, said)
            }
        }
        progress.cancellationHandler = { task.cancel() }
        return progress
    }

    /* Rename, move, trash (a move into the trash container) or new contents. */
    func modifyItem(_ item: NSFileProviderItem, baseVersion version: NSFileProviderItemVersion,
                    changedFields: NSFileProviderItemFields, contents newContents: URL?,
                    options: NSFileProviderModifyItemOptions = [], request: NSFileProviderRequest,
                    completionHandler: @escaping (NSFileProviderItem?, NSFileProviderItemFields, Bool, Error?) -> Void) -> Progress {
        let progress = Progress(totalUnitCount: 100)
        if family != nil {
            // Read only: contents, a name or a place are refused, and nothing is sent. What Files changes on its own when a
            // file is opened (last used, tags, ranks, attributes) is acknowledged without being stored, as the drive does,
            // or every opened file would wait to sync for ever.
            guard changedFields.isDisjoint(with: [.contents, .filename, .parentItemIdentifier]) else {
                completionHandler(nil, [], false, CocoaError(.fileWriteNoPermission))
                return progress
            }
            Task {
                do {
                    let current = try await familyItem(item.itemIdentifier, source: try requireFamily(), name: familyName)
                    completionHandler(current, [], false, nil)
                } catch {
                    completionHandler(nil, [], false, FamilyErrors.translate(error, domain: self.domain.identifier))
                }
                progress.completedUnitCount = 100
            }
            return progress
        }
        let task = Task {
            var rootId: String?
            var admitted: Vault?
            do {
                // First, as in `createItem`.
                let mime = item.contentType?.preferredMIMEType
                let (vault, thumbnail) = try await self.gate.open {
                    if let newContents, changedFields.contains(.contents) { await PreviewsAtSave.shared.make(for: newContents, name: item.filename, mime: mime, item: item.itemIdentifier.rawValue) } else { nil }
                }
                admitted = vault
                let top = try await vault.rootId()
                rootId = top
                let nodeId = item.itemIdentifier == .rootContainer ? top : item.itemIdentifier.rawValue
                let moved = changedFields.contains(.parentItemIdentifier)
                if moved, item.parentItemIdentifier == .trashContainer {
                    try await vault.trashFromDisk(nodeId, withContents: true)
                    completionHandler(nil, [], false, nil)
                    return
                }
                let parentId = try await parentNodeId(item.parentItemIdentifier, vault: vault)
                let pending = Self.unsupported(changedFields)
                log.notice("change \(nodeId, privacy: .public): fields \(changedFields.rawValue), base \(String(data: version.contentVersion, encoding: .utf8) ?? "?", privacy: .public), options \(options.rawValue)")
                let renamed = changedFields.contains(.filename)
                // The contents first: over a file someone else saved meanwhile they go beside it, and its name and place are theirs.
                if changedFields.contains(.contents), let newContents {
                    let contents = DiskContents(file: newContents, mime: mime, thumbnail: thumbnail) { fraction in
                        progress.completedUnitCount = Int64(fraction * 100)
                    }
                    // Nothing on disk was ever known to be what HushOS has: nothing to go over.
                    let base = version.contentVersion == NSFileProviderItemVersion.beforeFirstSyncComponent ? nil : String(data: version.contentVersion, encoding: .utf8)
                    do {
                        let save = try await vault.saveFromDisk(nodeId, contents, base: base, name: item.filename, in: parentId)
                        PreviewsAtSave.shared.saved(item.itemIdentifier.rawValue)
                        told(item, nil, vault)
                        switch save {
                        case .savedAnew(let file, let current):
                            completionHandler(FileProviderItem(file, rootId: top), pending, !current, nil)
                        case .saved(let file, let current):
                            var answer = file
                            var left = pending
                            if moved || renamed {
                                do {
                                    if let placed = try await vault.placeFromDisk(file.id, in: moved ? parentId : nil, name: renamed ? item.filename : nil) { answer = placed }
                                } catch {
                                    // The contents are saved whatever becomes of this: the system asks for the rest by itself.
                                    log.notice("place later: \(nodeId, privacy: .public)")
                                    left.formUnion(changedFields.intersection([.filename, .parentItemIdentifier]))
                                }
                            }
                            completionHandler(FileProviderItem(answer, rootId: top), left, !current, nil)
                        case .keptBoth(let theirs, let copy, _):
                            log.notice("kept both: \(nodeId, privacy: .public) and \(copy.id, privacy: .public)")
                            // The file on disk goes back to theirs, and the copy appears beside it.
                            completionHandler(FileProviderItem(theirs, rootId: top), pending, true, nil)
                            FilesDomain.signal(folderId: copy.node.parentId)
                        }
                    } catch is UploadLanded {
                        // The new version is on the server; only its row couldn't be looked up here. Answered as done, never an
                        // error, so the same contents aren't sent again as another version. What is there now is fetched.
                        PreviewsAtSave.shared.saved(item.itemIdentifier.rawValue)
                        completionHandler(FileProviderItem(try await vault.resolve(nodeId), rootId: top), pending, true, nil)
                    }
                    return
                }
                let current = moved || renamed ? try await vault.placeFromDisk(nodeId, in: moved ? parentId : nil, name: renamed ? item.filename : nil)
                    : try await vault.resolve(nodeId)
                // Gone from HushOS, or in its trash: it goes from the disk too.
                guard let current else { throw NSFileProviderError(.noSuchItem) }
                completionHandler(FileProviderItem(current, rootId: top), pending, false, nil)
            } catch {
                let said = Self.translateChange(await Self.said(error, of: item.itemIdentifier, admitted), rootId: rootId)
                if changedFields.contains(.contents), let admitted { told(item, said, admitted) }
                if AppLock.shared.isOn {
                    let changed = !changedFields.isDisjoint(with: [.contents, .filename, .parentItemIdentifier])
                    FilesOpened.shared.note(item.itemIdentifier.rawValue, changed: changed)
                    if changed { FilesOpened.unsent.note(item.itemIdentifier.rawValue, changed: false) }
                }
                completionHandler(nil, [], false, said)
            }
        }
        progress.cancellationHandler = { task.cancel() }
        return progress
    }

    /* Deleting from Files puts the item in the HushOS trash; nothing is purged from here. */
    func deleteItem(identifier: NSFileProviderItemIdentifier, baseVersion version: NSFileProviderItemVersion,
                    options: NSFileProviderDeleteItemOptions = [], request: NSFileProviderRequest,
                    completionHandler: @escaping (Error?) -> Void) -> Progress {
        let progress = Progress(totalUnitCount: 1)
        if family != nil {
            completionHandler(NSFileProviderError(.deletionRejected))
            progress.completedUnitCount = 1
            return progress
        }
        log.notice("delete \(identifier.rawValue, privacy: .public): options \(options.rawValue)")
        Task {
            var asked: Vault?
            do {
                let vault = try requireVault()
                asked = vault
                try await vault.trashFromDisk(identifier.rawValue, withContents: options.contains(.recursive))
                completionHandler(nil)
            } catch {
                completionHandler(Self.translateChange(await Self.said(error, of: identifier, asked)))
            }
            progress.completedUnitCount = 1
        }
        return progress
    }

    /* Every location's small pictures are fetched two at a time: Files asks for a folder's in many calls at once. */
    private static let pictures = Turns(2)

    func fetchThumbnails(for itemIdentifiers: [NSFileProviderItemIdentifier], requestedSize size: CGSize,
                         perThumbnailCompletionHandler: @escaping (NSFileProviderItemIdentifier, Data?, Error?) -> Void,
                         completionHandler: @escaping (Error?) -> Void) -> Progress {
        let progress = Progress(totalUnitCount: Int64(itemIdentifiers.count))
        let task: Task<Void, Never>
        if family != nil {
            task = Task {
                do {
                    let source = try requireFamily()
                    try await FilesPictures.serve(itemIdentifiers) { identifier in
                        guard let ref = FamilyFileIds.ref(identifier.rawValue) else { throw FamilyFilesError.notInFamily }
                        let data = try await source.thumbnail(ref, turns: Self.pictures)
                        try AppLock.shared.requireFilesAllowed()
                        return data
                    } answer: { identifier, got in
                        switch got {
                        case .success(let data): perThumbnailCompletionHandler(identifier, data, nil)
                        case .failure(let error): perThumbnailCompletionHandler(identifier, nil, FamilyErrors.translate(error, domain: self.domain.identifier))
                        }
                        progress.completedUnitCount += 1
                    }
                    completionHandler(nil)
                } catch {
                    completionHandler(FamilyErrors.translate(error, domain: self.domain.identifier))
                }
            }
        } else {
            task = Task {
                do {
                    let vault = try requireVault()
                    try await FilesPictures.serve(itemIdentifiers) { identifier in
                        let data = try await vault.thumbnail(identifier.rawValue, turns: Self.pictures)
                        try AppLock.shared.requireFilesAllowed()
                        return data
                    } answer: { identifier, got in
                        switch got {
                        case .success(let data): perThumbnailCompletionHandler(identifier, data, nil)
                        // Never that the item is gone: whether it is takes several questions, and its listing and its own request ask them.
                        case .failure(let error): perThumbnailCompletionHandler(identifier, nil, Self.translate(await vault.verdict(of: error, on: nil)))
                        }
                        progress.completedUnitCount += 1
                    }
                    completionHandler(nil)
                } catch {
                    completionHandler(Self.translate(error))
                }
            }
        }
        // Files hears the end of a cancelled request once, as cancelled (`translate`).
        progress.cancellationHandler = { task.cancel() }
        return progress
    }

    func enumerator(for containerItemIdentifier: NSFileProviderItemIdentifier,
                    request: NSFileProviderRequest) throws -> NSFileProviderEnumerator {
        if family != nil {
            do { _ = try requireFamily() } catch { throw FamilyErrors.translate(error, domain: self.domain.identifier) }
            return FamilyEnumerator(container: containerItemIdentifier, domain: domain.identifier) { [weak self] in
                guard let self else { throw NSFileProviderError(.noSuchItem) }
                return try self.requireFamily()
            }
        }
        _ = try requireVault()
        return FileProviderEnumerator(container: containerItemIdentifier, gate: gate)
    }
}

/*
 * Files offers the Sign in sheet (FileProviderUIController) only when listing a location fails
 * with `.notAuthenticated`. A replicated location lists from what it cached, so a session that
 * ended showed only a dead-end "You need to authenticate" alert when a file was opened. The first
 * refusal asks Files for the working set's changes, which fail the same way and put the location
 * into its signed-out state, where Files offers the sheet; once is enough until someone signs in.
 */
enum SignInPrompt {
    /* The location `domain` (the drive's, or a family's) asks, once until someone signs in. */
    static func ask(_ domain: NSFileProviderDomainIdentifier = FilesDomain.identifier) {
        guard SignInAsks.shared.first(domain.rawValue),
              let manager = NSFileProviderManager(for: NSFileProviderDomain(identifier: domain, displayName: "HushOS")) else { return }
        Task {
            // Only suspended: the server is asked whether it stands first, as something in front of it may have answered the 401.
            if let session = SharedKeychain.session, SessionVerdicts.of(session) == .suspended {
                guard let wait = SignInAsks.shared.wait(domain.rawValue) else { return }
                try? await Task.sleep(for: .seconds(wait))
                if await Auth.settled(session) {
                    reset()
                    try? await manager.signalErrorResolved(NSFileProviderError(.notAuthenticated))
                    return
                }
            }
            try? await manager.signalEnumerator(for: .workingSet)
        }
    }

    static func reset() { SignInAsks.shared.reset() }
}

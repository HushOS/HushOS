package com.hushos.app.files

import android.app.AuthenticationRequiredException
import android.app.PendingIntent
import android.content.Intent
import android.content.res.AssetFileDescriptor
import android.database.Cursor
import android.database.MatrixCursor
import android.graphics.Point
import android.os.CancellationSignal
import android.os.ParcelFileDescriptor
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import android.provider.DocumentsContract.Root
import android.provider.DocumentsProvider
import android.webkit.MimeTypeMap
import com.hushos.app.data.account.AppLock
import com.hushos.app.data.drive.copyKept
import com.hushos.app.data.drive.inPlace
import com.hushos.app.data.drive.KeptFile
import com.hushos.app.data.drive.FilesRoots
import com.hushos.app.data.drive.NotAuthenticated
import com.hushos.app.data.drive.keptCopy
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.transfers.WriteBacks
import com.hushos.app.data.drive.sync
import com.hushos.app.data.drive.buildCatalogue
import com.hushos.app.data.trust.SharedLoad
import com.hushos.app.data.trust.TrustState
import com.hushos.app.data.drive.whole
import com.hushos.app.data.trust.providerSummary
import java.io.File
import java.io.FileNotFoundException

/*
 * How a mode another app opens a file in treats what the file holds (ParcelFileDescriptor.parseMode): "w", "wt" and
 * "rwt" truncate, so the write starts empty; "wa" appends and "rw" writes over it in place, so both start from the
 * current version, or the new version would lose everything the other app didn't write again.
 */
object WriteModes {
    fun keepsContents(mode: String): Boolean = mode.contains('a') || (mode.contains('r') && !mode.contains('t'))
}

/*
 * HushOS in Android's Files and every app's file picker. Runs in the app's
 * process: the session and the remembered device come from the encrypted
 * shared store, every key is opened in the Rust core, and content is fetched
 * by chunk and decrypted here (and encrypted on the way up). A missing
 * session becomes an AuthenticationRequiredException, which the system shows
 * as a sign-in affordance that opens the app.
 */
class HushOSDocumentsProvider : DocumentsProvider() {
    /* Read on any thread; replaced only under vaultLock, one Vault per session. */
    @Volatile private var vault: Vault? = null
    /* The families Files shows for that vault's session (one root each), made and dropped with it under vaultLock. */
    @Volatile private var families: ProviderFamilies? = null
    private val vaultLock = Any()

    override fun onCreate(): Boolean {
        current = this
        return true
    }

    private val authority: String get() = "${context!!.packageName}.documents"

    /*
     * The vault for the session signed in now. A sign-out, another account signing in, or a
     * new session after a password change or a key reset drops the one held here, so the
     * Files app never answers from an account (or a token) that is gone.
     */
    private fun requireVault(): Vault = openVault().also(served::set)

    private fun openVault(): Vault {
        val ctx = context ?: throw FileNotFoundException("no context")
        val session = Shared.session(ctx)
        // With App lock on, nothing of HushOS opens here, whether or not the app is open just now: an app that was let in before too.
        if (session != null && AppLock.isOn(ctx)) throw FileNotFoundException(SHUT)
        // One whose session ended (the app's vault closed it: a sign-out, another sign-in) is replaced, never answered from.
        vault?.let { if (session != null && it.api.session == session && !it.closed) return it }
        return synchronized(vaultLock) {
            // Another request may have replaced it while this one waited: then it is that one.
            vault?.let { if (session != null && it.api.session == session && !it.closed) return it }
            vault = null
            families = null
            // A load begun for the vault dropped here neither lands nor is joined by the next one's requests.
            trustLoad.reset(null) { trust = TrustState.Loading }
            session ?: throw authenticationRequired()
            // A session read before a wipe this request then waited through opens nothing: the account is gone.
            val created = Vault.of(ctx, session) ?: throw authenticationRequired()
            // The tree on the phone first: listings answer from it, and without a network they still answer.
            runCatching { created.buildCatalogue() }
            trustLoad.reset(created)
            // Whoever ends its session: the vault and its families, with their names, don't stay until Files asks for something.
            created.whenEnded { background.execute { dropVault(created) } }
            // Its own area ledger, filled by its own family sync: one per session, never the app's.
            families = ProviderFamilies(created)
            vault = created
            created
        }
    }

    /* The session of `from` is gone: it goes, and nothing loaded for it lands. By now the next session's may be here, which stays. */
    private fun dropVault(from: Vault?) = synchronized(vaultLock) {
        if (from == null || vault !== from) return@synchronized
        vault = null
        families = null
        trustLoad.reset(null) { trust = TrustState.Loading }
    }

    /* The vault the request on this thread asked last, whose session it is that a refusal speaks of. */
    private val served = ThreadLocal<Vault?>()

    /*
     * The picker starts this for a result, in its own task, so no FLAG_ACTIVITY_NEW_TASK (a new task answers
     * RESULT_CANCELED at once). PickerSignInActivity finishes with RESULT_OK once the account is open, and the
     * picker comes back to the foreground and lists the drive. The app's launcher entry is untouched.
     */
    private fun authenticationRequired(): Exception {
        val ctx = context!!
        val signIn = Intent(ctx, com.hushos.app.PickerSignInActivity::class.java)
        val pending = PendingIntent.getActivity(ctx, 0, signIn, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        return AuthenticationRequiredException(NotAuthenticated(), pending)
    }

    /* App lock turned on while `answer` was being got, which can take a download: it isn't handed over. */
    private fun stillAllowed(answer: Any?) {
        if (Shared.session(context!!) == null || !AppLock.isOn(context!!)) return
        (answer as? AutoCloseable)?.close()
        throw FileNotFoundException(SHUT)
    }

    /* The same of a copy to write in, which holds what the file had: nothing of it is saved. */
    private fun stillAllowedEdit(edit: File) {
        if (!AppLock.isOn(context!!)) return
        WriteBacks.discardEdit(edit)
        throw FileNotFoundException(SHUT)
    }

    /* Errors the system can show: sign-in for a dead session, otherwise a file-not-found with the message. */
    private fun <T> guarded(reads: Boolean = false, block: () -> T): T = try {
        block().also { if (reads) stillAllowed(it) }
    } catch (e: NotAuthenticated) {
        dropVault(served.get())
        throw authenticationRequired()
    } catch (e: com.hushos.app.data.vault.SessionEnded) {
        // It ended under this request: never an answer, and the next one opens the session signed in then.
        dropVault(served.get())
        throw if (Shared.session(context!!) == null) authenticationRequired() else FileNotFoundException(e.message)
    } catch (e: AuthenticationRequiredException) {
        throw e
    } catch (e: FileNotFoundException) {
        throw e
    } catch (e: Exception) {
        // The message can carry a decrypted name or path: only the exception's type goes to the log.
        android.util.Log.w("HushOSFiles", "provider request failed: ${e.javaClass.name}")
        throw FileNotFoundException(e.message ?: e.toString())
    } finally {
        served.remove()
    }

    /* Whom this account trusts, for the rows' Unverified label, and when it was last asked. */
    @Volatile private var trust: TrustState = TrustState.Loading
    @Volatile private var trustAt = 0L
    private val trustLoad = SharedLoad<Vault, Result<com.hushos.app.data.trust.Trust>>()

    /*
     * The trust set, loaded at most every few minutes (a failed load is asked again sooner), as the app's own lists
     * use it. A load that fails marks every row, never none (docs/integrity-design.md, "Checking fails closed").
     * Requests arrive on many threads: they share one load (SharedLoad), which is kept only while its vault is still
     * this provider's (`reset` in requireVault); one for a vault dropped since answers its own request and keeps nothing.
     */
    private fun trustFor(vault: Vault): TrustState {
        val now = android.os.SystemClock.elapsedRealtime()
        val current = trust
        val fresh = if (current is TrustState.Ready) TRUST_TTL_MS else TRUST_RETRY_MS
        if (current !is TrustState.Loading && now - trustAt < fresh) return current
        val result = trustLoad.load(vault, { runCatching { vault.trust() } }) { read ->
            if (read.exceptionOrNull() !is NotAuthenticated) {
                trust = trust.after(read)
                trustAt = now
            }
        }
        if (result.exceptionOrNull() is NotAuthenticated) throw result.exceptionOrNull()!!
        return current.after(result)
    }

    /* Each row's label, their envelopes read back in one go; one that couldn't be says that it couldn't be checked. */
    private fun addRows(cursor: MatrixCursor, items: List<Opened>, vault: Vault, trust: TrustState = trustFor(vault)) = items.chunked(500).forEach { part ->
        part.zip(part.map { it.node }.whole()) { item, whole -> addRow(cursor, item, vault, providerSummary(whole ?: item.node, trust)) }
    }

    private val rootColumns = arrayOf(Root.COLUMN_ROOT_ID, Root.COLUMN_FLAGS, Root.COLUMN_ICON, Root.COLUMN_TITLE, Root.COLUMN_DOCUMENT_ID, Root.COLUMN_SUMMARY)
    private val documentColumns = arrayOf(
        Document.COLUMN_DOCUMENT_ID, Document.COLUMN_MIME_TYPE, Document.COLUMN_DISPLAY_NAME,
        Document.COLUMN_LAST_MODIFIED, Document.COLUMN_FLAGS, Document.COLUMN_SIZE, Document.COLUMN_SUMMARY,
    )

    override fun queryRoots(projection: Array<out String>?): Cursor {
        val cursor = MatrixCursor(projection ?: rootColumns)
        val ctx = context ?: return cursor
        // App lock is on: HushOS isn't in the pickers, and no address or family name is.
        if (AppLock.isOn(ctx)) return cursor
        cursor.newRow()
            .add(Root.COLUMN_ROOT_ID, "hushos")
            .add(Root.COLUMN_FLAGS, Root.FLAG_SUPPORTS_CREATE or Root.FLAG_SUPPORTS_IS_CHILD or Root.FLAG_SUPPORTS_RECENTS)
            .add(Root.COLUMN_ICON, ctx.applicationInfo.icon)
            .add(Root.COLUMN_TITLE, "HushOS")
            // The account it opens, as the board has it; signed out, the way in.
            .add(Root.COLUMN_SUMMARY, Shared.session(ctx)?.let { it.email.ifEmpty { null } } ?: if (Shared.session(ctx) == null) "Sign in to HushOS" else null)
            .add(Root.COLUMN_DOCUMENT_ID, "root")
        // One root per family this vault's own ledger accepted, titled the family's name. No recents: Recent is the
        // personal drive's, as on the web.
        if (Shared.session(ctx) != null) for (family in familyRootsNow()) cursor.newRow()
            .add(Root.COLUMN_ROOT_ID, family.rootId)
            .add(Root.COLUMN_FLAGS, Root.FLAG_SUPPORTS_IS_CHILD or if (family.folders.any { it.writable }) Root.FLAG_SUPPORTS_CREATE else 0)
            .add(Root.COLUMN_ICON, ctx.applicationInfo.icon)
            .add(Root.COLUMN_TITLE, family.name)
            .add(Root.COLUMN_DOCUMENT_ID, family.documentId)
        // Turned on while this was read: none of it is handed out.
        return if (AppLock.isOn(ctx)) MatrixCursor(projection ?: rootColumns) else cursor
    }

    /* Family loads, off the binder thread, one queued at a time. */
    private val familyLoads = java.util.concurrent.Executors.newSingleThreadExecutor()
    private val familyLoadQueued = java.util.concurrent.atomic.AtomicBoolean()
    /* Tests: runs a family load on the calling thread. */
    internal var runFamilyLoad: ((Runnable) -> Unit)? = null

    /*
     * The family roots as last loaded for the session signed in now; a load is queued when none was made yet, a family
     * appeared or went elsewhere, or the last is old. It tells Files when the roots changed (ProviderFamilies.load).
     */
    private fun familyRootsNow(): List<FamilyRoot> {
        fun held() = liveVault()?.takeIf { !it.closed }?.let { families?.takeIf { f -> f.vault === it } }
        if (held()?.due() != false) loadFamiliesLater()
        return held()?.roots.orEmpty()
    }

    private fun loadFamiliesLater() {
        if (!familyLoadQueued.compareAndSet(false, true)) return
        val load = Runnable {
            try {
                runCatching { openVault(); families?.load() }
            } finally {
                familyLoadQueued.set(false)
            }
        }
        runFamilyLoad?.invoke(load) ?: familyLoads.execute(load)
    }

    /* The families of the session's vault, made with it. */
    private fun familiesOf(vault: Vault): ProviderFamilies =
        families?.takeIf { it.vault === vault } ?: throw FileNotFoundException(com.hushos.app.data.families.FamilyWords.OPEN_AGAIN)

    private fun familyCursor(cursor: MatrixCursor, row: FamilyRow) {
        cursor.newRow()
            .add(Document.COLUMN_DOCUMENT_ID, row.documentId)
            .add(Document.COLUMN_MIME_TYPE, row.mime)
            .add(Document.COLUMN_DISPLAY_NAME, row.name)
            .add(Document.COLUMN_LAST_MODIFIED, row.modified)
            .add(Document.COLUMN_FLAGS, row.flags)
            .add(Document.COLUMN_SIZE, row.size)
            .add(Document.COLUMN_SUMMARY, row.summary)
    }

    private fun docId(id: String, vault: Vault) = FilesRoots.documentId(id, vault.rootId)
    private fun nodeId(documentId: String, vault: Vault) = FilesRoots.nodeId(documentId, vault.rootId)

    private fun mimeOf(item: Opened): String {
        if (item.isFolder) return Document.MIME_TYPE_DIR
        item.metadata.mime?.let { return it }
        val ext = item.name.substringAfterLast('.', "")
        return MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext.lowercase()) ?: "application/octet-stream"
    }

    private fun addRow(cursor: MatrixCursor, item: Opened, vault: Vault, summary: String?) {
        var flags = Document.FLAG_SUPPORTS_DELETE or Document.FLAG_SUPPORTS_RENAME or Document.FLAG_SUPPORTS_MOVE
        if (item.isFolder) flags = flags or Document.FLAG_DIR_SUPPORTS_CREATE
        else {
            flags = flags or Document.FLAG_SUPPORTS_WRITE
            if (item.hasThumbnail) flags = flags or Document.FLAG_SUPPORTS_THUMBNAIL
        }
        // A file with a pending save shows that save's size and date: the bytes a read returns.
        val pending = if (item.isFolder) null else WriteBacks.pendingMeta(context!!, WriteBacks.slotOf(item.node.workspaceId, item.id))
        cursor.newRow()
            .add(Document.COLUMN_DOCUMENT_ID, docId(item.id, vault))
            .add(Document.COLUMN_MIME_TYPE, mimeOf(item))
            .add(Document.COLUMN_DISPLAY_NAME, if (item.id == vault.rootId) "HushOS" else item.name)
            .add(Document.COLUMN_LAST_MODIFIED, pending?.second ?: item.modifiedMillis)
            .add(Document.COLUMN_FLAGS, flags)
            .add(Document.COLUMN_SIZE, pending?.first ?: item.size)
            // The same verdict the app's rows show, so a planted file is not passed off as clean in a picker.
            .add(Document.COLUMN_SUMMARY, if (item.id == vault.rootId) null else summary)
    }

    override fun queryDocument(documentId: String, projection: Array<out String>?): Cursor = guarded(reads = true) {
        val cursor = MatrixCursor(projection ?: documentColumns)
        // Signed out, the root still answers as an empty folder; listing it is what asks for sign-in.
        if (documentId == "root" && Shared.session(context!!) == null) {
            cursor.newRow().add(Document.COLUMN_DOCUMENT_ID, "root").add(Document.COLUMN_MIME_TYPE, Document.MIME_TYPE_DIR)
                .add(Document.COLUMN_DISPLAY_NAME, "HushOS").add(Document.COLUMN_FLAGS, 0)
            return@guarded cursor
        }
        val vault = requireVault()
        FamilyDoc.of(documentId)?.let { doc ->
            familyCursor(cursor, familiesOf(vault).document(doc))
            return@guarded cursor
        }
        val id = nodeId(documentId, vault)
        val item = if (id == vault.rootId) { vault.listChildren(id); vault.item(id)!! } else vault.resolve(id)
        addRows(cursor, listOf(item), vault)
        cursor
    }

    override fun queryChildDocuments(parentDocumentId: String, projection: Array<out String>?, sortOrder: String?): Cursor = guarded(reads = true) {
        val vault = requireVault()
        val cursor = MatrixCursor(projection ?: documentColumns)
        FamilyDoc.of(parentDocumentId)?.let { doc ->
            for (row in familiesOf(vault).children(doc)) familyCursor(cursor, row)
            // A family folder's writes tell its node id (Vault.foldersChanged); the family's top, its own id.
            val told = if (doc is FamilyDoc.Node) doc.nodeId else doc.id
            cursor.setNotificationUri(context!!.contentResolver, DocumentsContract.buildChildDocumentsUri(authority, told))
            listedAt = android.os.SystemClock.elapsedRealtime()
            FilesPoll.start(context!!)
            return@guarded cursor
        }
        val trust = trustFor(vault)
        addRows(cursor, vault.listChildren(nodeId(parentDocumentId, vault)), vault, trust)
        cursor.setNotificationUri(context!!.contentResolver, DocumentsContract.buildChildDocumentsUri(authority, parentDocumentId))
        listedAt = android.os.SystemClock.elapsedRealtime()
        pulls.request(parentDocumentId)
        FilesPoll.start(context!!)
        cursor
    }

    private val background = java.util.concurrent.Executors.newSingleThreadExecutor()

    /*
     * The listing answers from what the phone holds; the feed is pulled after, off the binder thread, and the sync
     * tells Files of every folder it changed (Vault.sync). A slow or absent network never holds a listing up.
     */
    private val pulls = FeedPulls(
        execute = { background.execute(it) },
        pull = { liveVault()?.sync() },
        tell = { folders ->
            val ctx = context ?: return@FeedPulls
            for (folder in folders) ctx.contentResolver.notifyChange(DocumentsContract.buildChildDocumentsUri(authority, folder), null)
        },
    )

    /* When Files or a picker last asked for a listing: polls run until FilesPoll.WINDOW_MS after it. */
    @Volatile private var listedAt = 0L

    /*
     * One poll of the feed, on the calling job's thread, which keeps this process thawed until it returns (the sync tells
     * Files of what changed). False once no listing was asked for within the window: the polls stop.
     */
    internal fun pollOnce(): Boolean {
        if (listedAt == 0L || android.os.SystemClock.elapsedRealtime() - listedAt >= FilesPoll.WINDOW_MS) return false
        val vault = liveVault() ?: return false
        runCatching { vault.sync() }
        // The family roots as well, when due: a family that went disappears from Files while it looks.
        if (families?.takeIf { it.vault === vault }?.due() != false) loadFamiliesLater()
        // The family folders Files shows, listed again (they have no feed here): each that changed is told.
        families?.takeIf { it.vault === vault }?.let { shown -> runCatching { shown.refreshShown(FilesPoll.WINDOW_MS) } }
        return true
    }

    /*
     * Files' pull-down (DocumentsUI's swipe calls this with the folder's document URI): a sync now, then the folder told
     * to ask again (ProviderRefresh), with the binder waiting at most REFRESH_WAIT_MS. False when signed out or no vault
     * is open yet, and when the sync didn't reach the server in time: Files then reloads the folder itself.
     */
    override fun refresh(uri: android.net.Uri, extras: android.os.Bundle?, cancellationSignal: CancellationSignal?): Boolean = runCatching {
        val ctx = context ?: return false
        val documentId = runCatching { DocumentsContract.getDocumentId(uri) }.getOrNull() ?: return false
        // A family folder lists from the server each time: false, and Files reloads it itself. A family's own listing (its
        // folders) comes from the loaded roots: those are loaded again off the binder thread, which waits at most
        // REFRESH_WAIT_MS, and Files is told the listing changed once the load is done, however long it took.
        FamilyDoc.of(documentId)?.let { doc ->
            if (doc !is FamilyDoc.Top) return false
            val families = liveVault()?.let { runCatching { familiesOf(it) }.getOrNull() } ?: return false
            return ProviderRefresh.run(
                submit = { background.submit(it) },
                sync = { families.reload(); true },
                tell = { ctx.contentResolver.notifyChange(DocumentsContract.buildChildDocumentsUri(authority, doc.id), null) },
                waitMs = REFRESH_WAIT_MS,
                cancelled = { cancellationSignal?.isCanceled == true },
            )
        }
        val vault = liveVault() ?: return false
        val rootId = vault.rootId
        val folder = FilesRoots.nodeId(documentId, rootId)
        // Someone is looking: the polls run on from now.
        listedAt = android.os.SystemClock.elapsedRealtime()
        FilesPoll.start(ctx)
        ProviderRefresh.run(
            submit = { background.submit(it) },
            sync = { vault.sync() != null },
            tell = { FilesRoots.foldersChanged(ctx, listOf(folder), rootId) },
            waitMs = REFRESH_WAIT_MS,
            cancelled = { cancellationSignal?.isCanceled == true },
        )
    }.getOrDefault(false)

    /* The vault while its session is still the one signed in: nothing is pulled for an account that has left. */
    private fun liveVault(): Vault? {
        val held = vault ?: return null
        val ctx = context ?: return null
        return held.takeIf { Shared.session(ctx) == it.api.session && !AppLock.isOn(ctx) }
    }

    override fun queryRecentDocuments(rootId: String, projection: Array<out String>?): Cursor = guarded(reads = true) {
        val cursor = MatrixCursor(projection ?: documentColumns)
        // Recent is the personal drive's only, as on the web: a family root has none.
        if (rootId != "hushos") return@guarded cursor
        val vault = requireVault()
        val trust = trustFor(vault)
        // Files only: DocumentsUI's Recent drops folders from what a provider returns (its RecentsLoader
        // rejects the directory type), so a folder standing in for what it holds would hide its files.
        addRows(cursor, vault.recents(64) { !it.isFolder }.rows, vault, trust)
        cursor
    }

    override fun isChildDocument(parentDocumentId: String, documentId: String): Boolean = guarded {
        val vault = requireVault()
        val familyParent = FamilyDoc.of(parentDocumentId)
        val familyDoc = FamilyDoc.of(documentId)
        // Never across a family's root and the drive, or two families.
        if (familyParent != null || familyDoc != null) return@guarded familyParent != null && familyDoc != null && familiesOf(vault).isChild(familyParent, familyDoc)
        isUnder(vault, nodeId(parentDocumentId, vault), nodeId(documentId, vault))
    }

    /*
     * Whether `id` sits under `parent` now, as the server says, before a tree grant is honoured: this account's own drive
     * brought to the feed's head first (Vault.sync), so a node another device moved out of the tree since is where it is
     * now, never where the cache last saw it. The provider lists only this account's own drive, so a node of any other
     * workspace is outside every tree, as is anything that can't be confirmed (no answer, a node the drive doesn't hold).
     */
    private fun isUnder(vault: Vault, parent: String, id: String): Boolean {
        val own = vault.ownWorkspaceId
        var synced = false
        var current: String? = id
        repeat(MAX_TREE_DEPTH) {
            val at = current ?: return false
            if (at == parent) return true
            current = try {
                val held = vault.resolve(at)
                val ws = held.node.workspaceId
                if (ws.equals(own, ignoreCase = true)) {
                    if (!synced) {
                        if (vault.sync() == null) return false
                        synced = true
                    }
                    vault.resolve(at).node.parentId
                } else return false
            } catch (error: NotAuthenticated) {
                throw error
            } catch (_: Exception) {
                return false
            }
        }
        return false
    }

    /* Tests: runs right after an open looked its file up, before anything else. */
    @Volatile internal var afterResolve: (() -> Unit)? = null

    /* Per version, so a download resumed after a replacement never mixes two versions' bytes. */
    private fun cacheFile(id: String, versionId: String?): File = File(context!!.cacheDir, "files/$id/${versionId ?: "new"}")

    /*
     * `id`'s bytes as `versionId`, the cache's copy of them (kept per version), for the account `vault` opens for: a copy
     * already there, or one downloaded now into a file named by nothing of the account (cache/incoming/<random>, outside
     * any lock) and moved into place only while that account is still here (under the wipe's lock). The account gone
     * meanwhile (a sign-out mid-download), the download is deleted and the open fails: nothing of it outlives the wipe.
     * A process that dies mid-download leaves its file for a later start to delete (HushOSApplication).
     */
    /* Tests: runs as a download for the cache is about to start. */
    @Volatile internal var beforeCacheDownload: (() -> Unit)? = null

    private fun cached(vault: Vault, id: String, versionId: String?, kept: KeptFile? = null, workspaceId: String? = null): File {
        val file = cacheFile(id, versionId)
        if (file.isFile) return file
        vault.inPlace(kept)?.let { return it }
        val incoming = File(context!!.cacheDir, "$INCOMING/${java.util.UUID.randomUUID()}")
        try {
            beforeCacheDownload?.invoke()
            if (!vault.copyKept(kept, incoming, workspaceId)) vault.download(id, incoming)
            com.hushos.app.data.transfers.Reservations.whileAccount(vault.ledgerGeneration) {
                file.parentFile?.mkdirs()
                check(incoming.renameTo(file) || file.isFile) { "The file couldn't be kept." }
            } ?: throw authenticationRequired()
        } finally {
            // Whatever of it is left, kept or not: the download and its partial (Resumable's `.part`).
            incoming.delete()
            File(incoming.path + ".part").delete()
        }
        return file
    }

    override fun openDocument(documentId: String, mode: String, signal: CancellationSignal?): ParcelFileDescriptor = guarded(reads = "r" in mode && "w" !in mode) {
        val vault = requireVault()
        (FamilyDoc.of(documentId) as? FamilyDoc.Node)?.let { return@guarded openFamily(familiesOf(vault), it, mode) }
        if (FamilyDoc.of(documentId) != null) throw FileNotFoundException("Choose a file.")
        val id = nodeId(documentId, vault)
        val item = vault.resolve(id)
        val slot = WriteBacks.slotOf(item.node.workspaceId, id)
        afterResolve?.invoke()
        if (mode.contains("r") && !mode.contains("w")) {
            // A save of it still pending (waiting, retrying, failed) is what another app last wrote: read that, never the
            // server's older version, which an app that reads then truncates would write the save away with.
            val pending = File(context!!.cacheDir, "files/$id/pending-${java.util.UUID.randomUUID()}")
            // Copied only while the account the read is for is still here, as every copy the cache keeps.
            val copied = com.hushos.app.data.transfers.Reservations.whileAccount(vault.ledgerGeneration) { WriteBacks.copyNewestTo(context!!, slot, pending) } ?: throw authenticationRequired()
            if (copied) return@guarded ParcelFileDescriptor.open(pending, ParcelFileDescriptor.MODE_READ_ONLY).also { pending.delete() }
            // A save of it landed from its job's own vault since: this vault may still hold the version before. The version is
            // checked with the server first; without an answer, the landed bytes are read (kept as that version's read copy),
            // or nothing is: never the version before, which an app that reads then saves would write over the landed save.
            // The row is looked up again after the landing is read: a read that refreshed for it and cleared it meanwhile
            // left the fresh row here, so a row taken before that is never served.
            val landing = WriteBacks.landing(context!!, slot)
            val item = if (landing == null) vault.asSaved(vault.resolve(id)) else {
                runCatching { currentVersion(vault, id) }.getOrNull()?.also { WriteBacks.caughtUp(context!!, slot, landing.id, vault.ledgerGeneration) } ?: run {
                    val landed = landing.version?.let { cacheFile(id, it) }?.takeIf { it.isFile }
                        ?: throw FileNotFoundException(com.hushos.app.data.families.GroupsApiError.NO_ANSWER)
                    return@guarded ParcelFileDescriptor.open(landed, ParcelFileDescriptor.MODE_READ_ONLY)
                }
            }
            // A kept file opens from the phone, network or not; anything else comes down once per version.
            val kept = vault.keptCopy(item)
            return@guarded ParcelFileDescriptor.open(cached(vault, id, item.node.currentVersion?.id, kept, item.node.workspaceId), ParcelFileDescriptor.MODE_READ_ONLY)
        }
        val edit = personalEdit(vault, id, mode)
        // Opened only while the account it was made for is still here (under the wipe's lock): a mode that creates would
        // otherwise make the file again after a sign-out.
        com.hushos.app.data.transfers.Reservations.whileAccount(vault.ledgerGeneration) {
            stillAllowedEdit(edit)
            ParcelFileDescriptor.open(edit, ParcelFileDescriptor.parseMode(mode), WriteBacks.closes) { error -> onEditClosed(error, vault, edit, item) }
        } ?: run { WriteBacks.discardEdit(edit); throw authenticationRequired() }
    }

    /*
     * The other app closed what it wrote: it becomes the file's pending save (WriteBacks.save, in the close callback
     * itself, so saves land in the order the app closed them), and the file's job is queued to send it. Nothing is sent
     * from here: the job sends the newest save, and the provider never uploads past it. A save the account's sign-out
     * overtook keeps nothing.
     */
    internal fun onEditClosed(error: java.io.IOException?, vault: Vault, edit: File, opened: com.hushos.app.data.vault.Opened) {
        // Nothing escapes the close thread, whatever happens: a closed edit left on disk is the next reconcile's to keep.
        try {
            closeEdit(error, vault, edit, opened)
        } catch (failure: Throwable) {
            android.util.Log.w("HushOSFiles", "a save couldn't be kept: ${failure.javaClass.name}")
        }
    }

    private fun closeEdit(error: java.io.IOException?, vault: Vault, edit: File, opened: com.hushos.app.data.vault.Opened) {
        // The other app's write failed: what it left was never saved.
        if (error != null) { WriteBacks.discardEdit(edit); return }
        val ctx = context!!
        val target = WriteBacks.Target(opened.node.workspaceId, opened.id, opened.name, opened.metadata.mime, opened.node.parentId ?: vault.rootId, root = vault.rootId)
        val slot = WriteBacks.slotOf(target.workspaceId, target.nodeId)
        // Its order among the file's saves (never fails), then the edit marked as that save by one rename (no room needed):
        // from here it goes only once kept, dismissed, or with the account. Both only while the account it was opened in is
        // still here (under the wipe's lock): after a sign-out nothing of it is written, not even its number (a counter
        // naming the account's file would outlive the account).
        // The account left meanwhile: the edit goes (deleting writes nothing of it back).
        val (number, closed) = WriteBacks.reserveAndClose(ctx, slot, edit, vault.ledgerGeneration) ?: run { WriteBacks.discardEdit(edit); return }
        val kept = try {
            WriteBacks.stage(ctx, vault.ledgerGeneration, target, closed, number)
        } catch (failure: Exception) {
            android.util.Log.w("HushOSFiles", "a save couldn't be kept: ${failure.javaClass.name}")
            // A row to retry it, when one can be written; when not, the closed edit waits for the next reconcile.
            com.hushos.app.data.TransferQueue.stagingFailed(ctx, target, closed, failure, vault.ledgerGeneration, number)
            // Its listing shows the kept edit's size and date (what a read returns) now.
            WriteBacks.notifyFolder(ctx, target)
            return
        }
        // The account left meanwhile: nothing of it is kept.
        if (kept == null) { WriteBacks.discardEdit(closed); return }
        com.hushos.app.data.TransferQueue.enqueueSlot(ctx, slot, opened.name, accountGeneration = vault.ledgerGeneration)
        // Its listing shows the save's size and date now: Files reads the folder again.
        WriteBacks.notifyFolder(ctx, target)
    }

    /*
     * Where another app writes a file of the drive: a file of its own that becomes the file's pending save when it
     * closes, never the version's read copy. It starts from the current contents whenever the mode keeps them (WriteModes):
     * appending, or reading and writing without truncating. Those are the file's pending save when it has one (what the
     * app last wrote, not landed yet); else the server's version, checked first (currentVersion), so an edit never builds
     * on a version replaced since.
     */
    internal fun personalEdit(vault: Vault, id: String, mode: String): File {
        // Durable (filesDir/edits): a save that couldn't be kept is retried from it, whatever clears the cache meanwhile.
        // Made, filled and its target written only while the account it opens for is still here (under the wipe's lock,
        // each step): after a sign-out (another account signed in since, say) nothing of it is written, what was made goes,
        // and the open fails. The target names the account, so no later start takes it for another account's.
        val opened = vault.resolve(id)
        val ctx = context!!
        fun <T> forItsAccount(body: () -> T): T = com.hushos.app.data.transfers.Reservations.whileAccount(vault.ledgerGeneration, body) ?: throw authenticationRequired()
        val edit = forItsAccount {
            WriteBacks.personalEdit(ctx, WriteBacks.Target(opened.node.workspaceId, opened.id, opened.name, opened.metadata.mime,
                opened.node.parentId ?: vault.rootId, root = vault.rootId), vault.api.session.userId)
        }
        try {
            afterEditMade?.invoke()
            if (WriteModes.keepsContents(mode)) {
                if (forItsAccount { WriteBacks.copyNewestTo(ctx, WriteBacks.slotOf(opened.node.workspaceId, id), edit) }) return edit
                val item = currentVersion(vault, id)
                val file = cached(vault, id, item.node.currentVersion?.id)
                forItsAccount { file.copyTo(edit, overwrite = true) }
            }
            return edit
        } catch (failure: Throwable) {
            WriteBacks.discardEdit(edit)
            throw failure
        }
    }

    /* Tests: runs once an open's edit is made, before it is filled. */
    @Volatile internal var afterEditMade: (() -> Unit)? = null

    /*
     * A family file: read from the family folder's copies; written into an edit of its own, queued as a new version when
     * the other app closes it (ProviderFamilies.writeBack: the transfer queue, its ledger and its retries). One the family
     * refuses before it is queued is deleted, as the family's plaintext never outlives the try.
     */
    private fun openFamily(families: ProviderFamilies, doc: FamilyDoc.Node, mode: String): ParcelFileDescriptor {
        if (mode.contains("r") && !mode.contains("w")) {
            // A save of it still pending (waiting, retrying, failed) is what another app last wrote: read that, never the
            // server's older version.
            try {
                families.pendingRead(doc)?.let { pending -> return ParcelFileDescriptor.open(pending, ParcelFileDescriptor.MODE_READ_ONLY).also { pending.delete() } }
                return ParcelFileDescriptor.open(families.readCopy(doc), ParcelFileDescriptor.MODE_READ_ONLY)
            } catch (error: Exception) {
                // The family can't be opened here now: a file kept on this phone opens all the same. A lost session opens nothing.
                if (error is NotAuthenticated || error is com.hushos.app.data.vault.SessionEnded) throw error
                return ParcelFileDescriptor.open(families.keptRead(doc) ?: throw error, ParcelFileDescriptor.MODE_READ_ONLY)
            }
        }
        // The folder's invalidation count before anything is checked: the edit is made, and its save kept, only while it holds.
        val epoch = families.epochOf(doc)
        val edit = families.editFor(doc, mode, epoch)
        val opened = families.node(doc)
        // On the saves' own thread (WriteBacks.closes), in close order, never the main one.
        // Opened only while the account it was made for is still here: a mode that creates would make it again after a sign-out.
        return com.hushos.app.data.transfers.Reservations.whileAccount(families.vault.ledgerGeneration) {
            stillAllowedEdit(edit)
            ParcelFileDescriptor.open(edit, ParcelFileDescriptor.parseMode(mode), WriteBacks.closes) { error -> onFamilyEditClosed(error, families, doc, edit, opened, epoch) }
        } ?: run { WriteBacks.discardEdit(edit); throw FileNotFoundException(com.hushos.app.data.families.FamilyWords.OPEN_AGAIN) }
    }

    /*
     * The other app closed a family file it wrote: it becomes the file's pending save, here in the close callback so saves
     * keep the order they were closed in (ProviderFamilies.save). Nothing is sent from here; the slot's job sends it.
     */
    internal fun onFamilyEditClosed(error: java.io.IOException?, families: ProviderFamilies, doc: FamilyDoc.Node, edit: File, opened: com.hushos.app.data.vault.Opened, epoch: Long) {
        // Nothing escapes the close thread, whatever happens. The other app's write failed: what it left was never saved.
        // Otherwise the save decides (ProviderFamilies.save): a closed edit goes only once kept or let go of, never here.
        try {
            if (error != null) { WriteBacks.discardEdit(edit); return }
            if (!families.save(doc, edit, opened, epoch)) android.util.Log.w("HushOSFiles", "a family save wasn't kept")
        } catch (failure: Throwable) {
            android.util.Log.w("HushOSFiles", "a family save couldn't be kept: ${failure.javaClass.name}")
        }
    }

    /*
     * The file as the server holds it now: this account's own drive brought up to the feed's head (Vault.sync), a share's
     * folder listed again. A version that landed elsewhere (another device, a transfer job's vault) replaces the row held
     * here. No answer is refused: an edit built on a version that can't be checked could replace a newer one.
     */
    private fun currentVersion(vault: Vault, id: String): com.hushos.app.data.vault.Opened {
        val held = vault.resolve(id)
        val ws = held.node.workspaceId
        if (ws.equals(vault.ownWorkspaceId, ignoreCase = true)) {
            if (vault.sync() == null) throw FileNotFoundException(com.hushos.app.data.families.GroupsApiError.NO_ANSWER)
        } else held.node.parentId?.let { vault.listChildren(it, ws) }
        return vault.resolve(id)
    }

    /* Through a pipe, never a plaintext file in the cache: the decrypted JPEG exists only in memory and in transit. */
    override fun openDocumentThumbnail(documentId: String, sizeHint: Point, signal: CancellationSignal?): AssetFileDescriptor = guarded(reads = true) {
        val vault = requireVault()
        val family = FamilyDoc.of(documentId)
        val bytes = if (family != null) (family as? FamilyDoc.Node)?.let { familiesOf(vault).thumbnail(it) } ?: throw FileNotFoundException("no thumbnail")
            else vault.thumbnail(nodeId(documentId, vault)) ?: throw FileNotFoundException("no thumbnail")
        val (read, write) = ParcelFileDescriptor.createReliablePipe()
        // At most 64 KiB, about a pipe's buffer: written on its own thread so a slow reader never holds the binder thread.
        Thread {
            ParcelFileDescriptor.AutoCloseOutputStream(write).use { out -> runCatching { out.write(bytes) }.onFailure { write.closeWithError(it.javaClass.name) } }
        }.start()
        AssetFileDescriptor(read, 0, AssetFileDescriptor.UNKNOWN_LENGTH)
    }

    override fun createDocument(parentDocumentId: String, mimeType: String, given: String): String = guarded {
        // Another app's name for what it saves: made well formed, so a lone surrogate never reaches the core.
        val displayName = com.hushos.app.data.drive.wellFormed(given)
        val vault = requireVault()
        FamilyDoc.of(parentDocumentId)?.let { doc ->
            val node = doc as? FamilyDoc.Node ?: throw FileNotFoundException("Choose a family folder.")
            return@guarded familiesOf(vault).create(node, mimeType, displayName)
        }
        val parent = nodeId(parentDocumentId, vault)
        if (mimeType == Document.MIME_TYPE_DIR) return@guarded vault.createFolder(parent, displayName).id
        // An empty file first; the bytes follow through openDocument in write mode.
        val empty = File.createTempFile("new", null, context!!.cacheDir)
        try {
            vault.upload(empty, displayName, mimeType.takeIf { it != "application/octet-stream" }, parent, null).id
        } finally {
            empty.delete()
        }
    }

    override fun renameDocument(documentId: String, displayName: String): String? = guarded {
        val vault = requireVault()
        FamilyDoc.of(documentId)?.let { doc ->
            familiesOf(vault).rename(doc as? FamilyDoc.Node ?: throw FileNotFoundException(com.hushos.app.data.families.FamilyWords.UNAVAILABLE), com.hushos.app.data.drive.wellFormed(displayName))
            return@guarded null
        }
        vault.rename(nodeId(documentId, vault), displayName)
        null
    }

    override fun moveDocument(sourceDocumentId: String, sourceParentDocumentId: String, targetParentDocumentId: String): String? = guarded {
        val vault = requireVault()
        val source = FamilyDoc.of(sourceDocumentId)
        val target = FamilyDoc.of(targetParentDocumentId)
        if (source != null || target != null) {
            // Within one family folder only: never into or out of the drive, another folder or another family.
            if (source !is FamilyDoc.Node || target !is FamilyDoc.Node) throw FileNotFoundException(com.hushos.app.data.families.FamilyWords.UNAVAILABLE)
            familiesOf(vault).move(source, target)
            return@guarded sourceDocumentId
        }
        vault.move(nodeId(sourceDocumentId, vault), nodeId(targetParentDocumentId, vault))
        // The moved document's id (unchanged: ids are node ids): DocumentsContract.moveDocument reads null as a failure.
        sourceDocumentId
    }

    override fun deleteDocument(documentId: String) = guarded {
        val vault = requireVault()
        FamilyDoc.of(documentId)?.let { doc ->
            familiesOf(vault).delete(doc as? FamilyDoc.Node ?: throw FileNotFoundException(com.hushos.app.data.families.FamilyWords.UNAVAILABLE))
            return@guarded
        }
        vault.trash(nodeId(documentId, vault))
    }

    override fun removeDocument(documentId: String, parentDocumentId: String) = deleteDocument(documentId)

    companion object {
        private const val SHUT = "HushOS files don’t open here while App lock is on."

        /* Where a download for the cache is written before it is kept (HushOSDocumentsProvider.cached); a start deletes what a dead process left. */
        const val INCOMING = "incoming"

        /* The provider's one instance in this process (the system makes it as the process starts), for FilesPoll's jobs. */
        @Volatile internal var current: HushOSDocumentsProvider? = null

        private const val TRUST_TTL_MS = 5 * 60_000L
        private const val TRUST_RETRY_MS = 30_000L
        private const val REFRESH_WAIT_MS = 5_000L
        private const val MAX_TREE_DEPTH = 256
    }
}

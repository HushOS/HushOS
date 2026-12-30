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
import com.hushos.app.data.drive.Asking
import com.hushos.app.data.drive.ItemsSaid
import com.hushos.app.data.drive.NobodyAnswered
import com.hushos.app.data.drive.Silence
import com.hushos.app.data.drive.noAnswer
import com.hushos.app.data.drive.CatalogueState
import com.hushos.app.data.drive.copyKept
import com.hushos.app.data.drive.inPlace
import com.hushos.app.data.drive.KeptFile
import com.hushos.app.data.drive.FilesRoots
import com.hushos.app.data.drive.NotAuthenticated
import com.hushos.app.data.drive.ReplacedSince
import com.hushos.app.data.drive.StandingNoes
import com.hushos.app.data.LiveVaults
import com.hushos.app.data.drive.keptCopy
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.transfers.WriteBacks
import com.hushos.app.data.drive.pullForWrite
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
    /*
     * The drive, while the app has none open: with one, Files goes by the app's (LiveVaults), and this one goes. Read on any
     * thread; replaced only under vaultLock, one per session.
     */
    @Volatile private var vault: Vault? = null
    /*
     * The families Files shows for the session served (one root each), in a vault of their own without the drive's tree: their
     * area ledger is filled by their own family sync, never the app's. Made as a session is first served and dropped with it,
     * under vaultLock.
     */
    @Volatile private var families: ProviderFamilies? = null
    private val vaultLock = Any()

    override fun onCreate(): Boolean {
        current = this
        StandingNoes.load(context!!)
        LiveVaults.opened = { leaving.execute(::leaveToTheApp) }
        LiveVaults.readAfterAll = { if (it === LiveVaults.app || it === vault) leaving.execute(::askForAll) }
        return true
    }

    private val authority: String get() = "${context!!.packageName}.documents"

    /*
     * The vault for the session signed in now: the app's own while it is open, which is never held here, or it would stay
     * once the app has another. A sign-out, another account signing in, or a new session after a password change or a key
     * reset drops the one held here, so the Files app never answers from an account (or a token) that is gone.
     */
    private fun requireVault(): Vault = openVault().also(served::set)

    private fun openVault(): Vault {
        val ctx = context ?: throw FileNotFoundException("no context")
        val session = serve(ctx, Shared.session(ctx))
        LiveVaults.of(session)?.let { return ready(it) }
        // One whose session ended (the app's vault closed it: a sign-out, another sign-in) is replaced, never answered from.
        fun held() = vault?.takeIf { it.api.session == session && !it.closed }
        held()?.let { return if (old(it)) ready(it) else it }
        synchronized(vaultLock) {
            // Another request may have replaced it while this one waited: then it is that one, or the app's.
            if (LiveVaults.of(session) != null) return@synchronized
            held()?.let { return it }
            // A session read before a wipe this request then waited through opens nothing: the account is gone.
            val created = Vault.of(ctx, session) ?: throw authenticationRequired()
            // The tree on the phone first: listings answer from it, and without a network they still answer.
            if (runCatching { created.buildCatalogue() }.getOrDefault(false)) stands(created, FRESH_MS)
            // The app may have opened one meanwhile: `leaveToTheApp` waits for this lock, and this one goes again.
            vault = created
            return created
        }
        return openVault()
    }

    /*
     * The app's vault with its tree: one being opened is waited for, and one to be opened again tells what changed. Once the server
     * has refused its session, it is asked again before anything on the phone is handed out; no answer is no refusal, as ever.
     */
    private fun ready(app: Vault): Vault {
        fun due() = refused?.get() === app || app.catalogueState != CatalogueState.READY || old(app)
        if (due()) synchronized(app.syncLock) {
            // Another request may have asked while this one waited.
            if (due()) try {
                if (app.pull() && refused?.get() === app) refused = null
            } catch (refusal: NotAuthenticated) {
                served.set(app)
                throw refusal
            } catch (_: Exception) {
            }
            if (old(app)) throw NobodyAnswered()
        }
        return app
    }

    /* Another vault of the session has been refused the drive since this one's tree was read: it is the one from before. */
    private fun old(vault: Vault): Boolean {
        val under = if (vault.catalogueUnder != -1) vault.catalogueUnder else if (vault.earlyOpened) vault.earlyUnder else return false
        return under != vault.mirror.refusals
    }

    /* The app's vault whose session the server refused, until it answers for it again. */
    @Volatile private var refused: java.lang.ref.WeakReference<Vault>? = null
    private fun refusedBy(vault: Vault) {
        LiveVaults.of(vault.api.session)?.let { refused = java.lang.ref.WeakReference(it) }
    }

    /*
     * What is held for `session`, made where it isn't, with nothing left of the one before. Every way to the drive or a family comes
     * by here first. With App lock on it refuses, whether or not the app is open just now, an app that was let in before too.
     */
    private fun serve(ctx: android.content.Context, session: Shared.Session?): Shared.Session {
        if (session != null && AppLock.isOn(ctx)) throw FileNotFoundException(SHUT)
        fun served() = session != null && families?.vault?.let { it.api.session == session && !it.closed } == true
        if (!served()) synchronized(vaultLock) {
            if (served()) return@synchronized
            letGo()
            session ?: throw authenticationRequired()
            val own = Vault.of(ctx, session) ?: throw authenticationRequired()
            trustLoad.reset(own)
            // Whoever ends its session: the drive and the families, with their names, don't stay until Files asks for something.
            own.whenEnded { background.execute { dropVault(own) } }
            families = ProviderFamilies(own)
        }
        return session!!
    }

    /* Nothing is held any more. A load begun for it neither lands nor is joined by the next session's requests. */
    private fun letGo() {
        vault = null
        families = null
        synchronized(listed) { listed.clear() }
        trustLoad.reset(null) { trust = TrustState.Loading }
    }

    /* Its own thread: a slow request on `background` would keep the drive here while the app opens its own. */
    private val leaving = java.util.concurrent.Executors.newSingleThreadExecutor()

    /*
     * The app has a vault now, or another one: Files' own drive goes, for a phone's heap may not hold a large one twice. What the
     * new one reads as it opens, it tells nobody: Files asks again for the folders it listed before.
     */
    private fun leaveToTheApp() {
        synchronized(vaultLock) {
            val app = LiveVaults.app?.takeIf { !it.closed } ?: return
            // Of another session: that one was replaced, and nothing of it stays.
            if (families?.vault?.let { LiveVaults.of(it.api.session) } == null) letGo() else if (vault !== app) vault = null
        }
        askForAll()
    }

    /* Files asks again for the drive's folders it listed. */
    private fun askForAll() {
        val folders = synchronized(listed) { listed.toList() }
        val ctx = context ?: return
        // Shut, no app is asked to list any of them again.
        if (AppLock.isOn(ctx)) return
        for (folder in folders) ctx.contentResolver.notifyChange(DocumentsContract.buildChildDocumentsUri(authority, folder), null)
    }

    /* The drive's folders Files listed last, as it names them. */
    private val listed = LinkedHashSet<String>()
    private fun listed(documentId: String) = synchronized(listed) {
        listed.remove(documentId)
        listed.add(documentId)
        if (listed.size > LISTED_KEPT) listed.remove(listed.first())
    }

    /* The session of `from`, whoever made that vault, is gone: what is held of it goes. By now the next session's may be here, which stays. */
    private fun dropVault(from: Vault?) = synchronized(vaultLock) {
        if (from != null && families?.vault?.familyState === from.familyState) letGo()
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
        Asking().on(block).also { if (reads) stillAllowed(it) }
    } catch (e: NotAuthenticated) {
        served.get()?.let(::refusedBy)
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
     * Requests arrive on many threads: they share one load (SharedLoad), which is kept only while its session is still
     * this provider's (`reset` in serve); one for a session dropped since answers its own request and keeps nothing.
     */
    private fun trustFor(vault: Vault): TrustState {
        val now = android.os.SystemClock.elapsedRealtime()
        val current = trust
        val fresh = if (current is TrustState.Ready) TRUST_TTL_MS else TRUST_RETRY_MS
        if (current !is TrustState.Loading && now - trustAt < fresh) return current
        // The key is this vault's own session: another may be served by now, whose load this one never is.
        val session = families?.vault?.takeIf { it.familyState === vault.familyState } ?: vault
        val result = trustLoad.load(session, { runCatching { vault.trust() } }) { read ->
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
        if (heldFamilies()?.due() != false) loadFamiliesLater()
        return heldFamilies()?.roots.orEmpty()
    }

    private fun loadFamiliesLater() {
        if (!familyLoadQueued.compareAndSet(false, true)) return
        val load = Runnable {
            try {
                runCatching {
                    // Not the drive: the families are asked for in a vault of their own.
                    val ctx = context ?: return@runCatching
                    serve(ctx, Shared.session(ctx))
                    families?.let { shown ->
                        // Asked first, as a family's job does; without an answer the load says what it can.
                        runCatching { shown.vault.loadWorkspace() }.onFailure { if (it is NotAuthenticated) refusedBy(shown.vault) }
                        shown.load()
                    }
                }
            } finally {
                familyLoadQueued.set(false)
            }
        }
        runFamilyLoad?.invoke(load) ?: familyLoads.execute(load)
    }

    /* The families, for a request about one of them: the drive isn't opened for it, nor asked whether it may be. */
    private fun requireFamilies(): ProviderFamilies {
        val ctx = context ?: throw FileNotFoundException("no context")
        serve(ctx, Shared.session(ctx))
        return (heldFamilies() ?: throw FileNotFoundException(com.hushos.app.data.families.FamilyWords.OPEN_AGAIN)).also { served.set(it.vault) }
    }
    /* Those of the session signed in now, where they are held; none with App lock on. */
    private fun heldFamilies(): ProviderFamilies? = families?.takeIf { !it.vault.closed && it.vault.api.session == Shared.session(context!!) && !AppLock.isOn(context!!) }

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
    private fun nodeId(documentId: String, vault: Vault): String {
        val id = FilesRoots.nodeId(documentId, vault.rootId)
        own(id, vault)
        return id
    }
    /* The drive's own item of this id, never another's that the app's vault holds. */
    private fun own(id: String, vault: Vault): Opened {
        vault.nodes.row(vault.workspaceId, id)?.let { return it }
        // Not looked for where it was last seen when that is a share.
        if (vault.parents[id]?.let { vault.workspaceOf(it).equals(vault.workspaceId, ignoreCase = true) } == false) throw FileNotFoundException("This item no longer exists.")
        // Made since the app's tree was read, by Files' own drive before: the feed names it.
        try { vault.pull() } catch (refusal: NotAuthenticated) { throw refusal } catch (_: Exception) {}
        return vault.nodes.row(vault.workspaceId, id) ?: ofTheDrive(vault.resolve(id), vault)
    }
    /* A folder to list, asked for by its id where it isn't held. */
    private fun folderId(documentId: String, vault: Vault) = FilesRoots.nodeId(documentId, vault.rootId).also { id -> vault.nodes.find(id)?.let { ofTheDrive(it, vault) } }

    /* The app's vault holds what is shared with this account and its families' folders too: here they are nothing (a family's have ids of their own, FamilyDoc). */
    private fun ofTheDrive(item: Opened, vault: Vault): Opened =
        item.also { if (!it.node.workspaceId.equals(vault.ownWorkspaceId, ignoreCase = true)) throw FileNotFoundException("This item no longer exists.") }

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
        FamilyDoc.of(documentId)?.let { doc ->
            familyCursor(cursor, requireFamilies().document(doc))
            return@guarded cursor
        }
        val vault = requireVault()
        look(vault)
        val id = nodeId(documentId, vault)
        val item = if (id == vault.rootId) { vault.listChildren(id); vault.item(id)!! } else own(id, vault)
        addRows(cursor, listOf(item), vault)
        cursor
    }

    override fun queryChildDocuments(parentDocumentId: String, projection: Array<out String>?, sortOrder: String?): Cursor {
        // Each try is a request of its own: the drive it went by is let go of before the app's is waited for.
        while (true) guarded(reads = true) { childrenOf(parentDocumentId, projection) }?.let { return it }
    }

    /* Whether requests go by another vault than `vault` by now. */
    private fun replaced(vault: Vault) = LiveVaults.of(vault.api.session).let { it != null && it !== vault }

    /* Null when the app got its vault meanwhile, and may have read as it opened what this one doesn't have. */
    private fun childrenOf(parentDocumentId: String, projection: Array<out String>?): Cursor? {
        val cursor = MatrixCursor(projection ?: documentColumns)
        FamilyDoc.of(parentDocumentId)?.let { doc ->
            for (row in requireFamilies().children(doc)) familyCursor(cursor, row)
            // A family folder's writes tell its node id (Vault.foldersChanged); the family's top, its own id.
            val told = if (doc is FamilyDoc.Node) doc.nodeId else doc.id
            cursor.setNotificationUri(context!!.contentResolver, DocumentsContract.buildChildDocumentsUri(authority, told))
            listedAt = android.os.SystemClock.elapsedRealtime()
            FilesPoll.start(context!!)
            return cursor
        }
        val vault = requireVault()
        listed(parentDocumentId)
        // Not the vault, for the look below: it may have to go meanwhile.
        val changes = vault.toldFiles
        val told = changes.get()
        val trust = trustFor(vault)
        addRows(cursor, vault.listChildren(folderId(parentDocumentId, vault), vault.workspaceId).onEach { ofTheDrive(it, vault) }, vault, trust)
        cursor.setNotificationUri(context!!.contentResolver, DocumentsContract.buildChildDocumentsUri(authority, parentDocumentId))
        if (replaced(vault)) { cursor.close(); return null }
        listedAt = android.os.SystemClock.elapsedRealtime()
        pulls.request(parentDocumentId)
        // What the app changed before Files had this listing to be told of: told now, once the pull is through.
        background.execute { if (changes.get() != told) context?.contentResolver?.notifyChange(DocumentsContract.buildChildDocumentsUri(authority, parentDocumentId), null) }
        FilesPoll.start(context!!)
        return cursor
    }

    private val background = java.util.concurrent.Executors.newSingleThreadExecutor()

    /*
     * The listing answers from what the phone holds; the feed is pulled after, off the binder thread, and the sync
     * tells Files of every folder it changed (Vault.sync). A slow or absent network never holds a listing up.
     */
    private val pulls = FeedPulls(
        execute = { background.execute(it) },
        pull = { liveVault()?.pull() },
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
        val vault = liveVault()
        if (vault == null && heldFamilies() == null) return false
        runCatching { vault?.pull() }
        // The family roots as well, when due: a family that went disappears from Files while it looks.
        val families = heldFamilies()
        if (families?.due() != false) loadFamiliesLater()
        // The family folders Files shows, listed again (they have no feed here): each that changed is told.
        families?.let { shown -> runCatching { shown.refreshShown(FilesPoll.WINDOW_MS) } }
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
            val families = heldFamilies() ?: return false
            return ProviderRefresh.run(
                submit = { background.submit(it) },
                sync = { families.reload(); true },
                tell = { ctx.contentResolver.notifyChange(DocumentsContract.buildChildDocumentsUri(authority, doc.id), null) },
                waitMs = REFRESH_WAIT_MS,
                cancelled = { cancellationSignal?.isCanceled == true },
            )
        }
        val vault = liveVault() ?: return false
        // The app's may only just have been made: never asked for on this thread.
        if (vault.ownWorkspaceId == null) return false
        val rootId = vault.rootId
        val folder = FilesRoots.nodeId(documentId, rootId)
        // Someone is looking: the polls run on from now.
        listedAt = android.os.SystemClock.elapsedRealtime()
        FilesPoll.start(ctx)
        ProviderRefresh.run(
            submit = { background.submit(it) },
            // As it is then: the app may have another by the time this has its turn.
            sync = { liveVault()?.pull() == true },
            tell = { FilesRoots.foldersChanged(ctx, listOf(folder), rootId) },
            waitMs = REFRESH_WAIT_MS,
            cancelled = { cancellationSignal?.isCanceled == true },
        )
    }.getOrDefault(false)

    /* The vault while its session is still the one signed in: nothing is pulled for an account that has left, nor with App lock on. */
    private fun liveVault(): Vault? {
        val ctx = context ?: return null
        val session = Shared.session(ctx)?.takeUnless { AppLock.isOn(ctx) } ?: return null
        return LiveVaults.of(session) ?: vault?.takeIf { it.api.session == session }
    }

    /* The drive brought to the feed's head; false without an answer. What this brings the app's vault, its screens are still to be told (`pullForWrite`). */
    private fun Vault.pull(): Boolean = try {
        val answered = if (this !== LiveVaults.app) sync() != null else synchronized(syncLock) {
            // Never built whole yet: a sync would take the few folders it opened first for all there was, and tell of every other.
            if (catalogueUnder == -1) buildCatalogue() else pullForWrite() != null
        }
        answered.also { if (it) stands(this, FRESH_MS) }
    } catch (refusal: NotAuthenticated) {
        refusedBy(this)
        throw refusal
    }
    /*
     * Before what Files shows or reads without a listing: the drive may have stood in the background for long. An answer stands for
     * FRESH_MS; without one, or none in REFRESH_WAIT_MS, it goes by what is here, and is asked again a little later. Two at once wait
     * for the one.
     */
    private fun look(vault: Vault) {
        synchronized(lookTurn) {
            if (looked?.let { (whose, until) -> whose.get() === vault && android.os.SystemClock.elapsedRealtime() < until } == true) return
            // One not answered in time goes on, or still waits for its turn: joined, or each look would leave another behind it.
            val answered = try {
                pulling(vault, since = null).answer.get(REFRESH_WAIT_MS, java.util.concurrent.TimeUnit.MILLISECONDS)
            } catch (failed: java.util.concurrent.ExecutionException) {
                (failed.cause as? NotAuthenticated)?.let { throw it }
                false
            } catch (_: java.util.concurrent.TimeoutException) {
                false
            }
            if (!answered) stands(vault, LOOK_AGAIN_MS)
        }
    }
    private val lookTurn = Any()

    /* One question for the drive's feed, on `background`. `began`: when it was put to the server; 0 while it waits for its turn. */
    private inner class Pull(vault: Vault) {
        val whose = java.lang.ref.WeakReference(vault)
        val asking = Asking()
        @Volatile var began = 0L
        val answer: java.util.concurrent.Future<Boolean> = background.submit(java.util.concurrent.Callable {
            began = ItemsSaid.now()
            asking.on { liveVault()?.let { it.pull() && it.pulledSince > began } == true }
        })
    }

    /* The question under way, or a new one; with `since`, none that was put before then. One waiting for its turn is joined, or each would leave another behind it. */
    private fun pulling(vault: Vault, since: Long?): Pull = synchronized(pullTurn) {
        lastPull?.takeIf { it.whose.get() === vault && !it.answer.isDone && (since == null || it.began.let { began -> began == 0L || began > since }) }
            ?: Pull(vault).also { lastPull = it }
    }
    private val pullTurn = Any()
    /* Under `pullTurn`. */
    private var lastPull: Pull? = null

    /*
     * The drive's feed read to its end from now on: what a file that is here already is judged by, instead of a look that may be from
     * before. Throws what stopped it, a refusal as much as no answer. How long that may take is the caller's to say (`read`).
     */
    private fun lookNow(vault: Vault) {
        val pull = pulling(vault, since = ItemsSaid.now())
        Asking.now?.joined(pull.asking)
        if (!try { pull.answer.get() } catch (failed: java.util.concurrent.ExecutionException) { throw failed.cause ?: failed }) throw NobodyAnswered()
    }
    private fun stands(vault: Vault, forMs: Long) { looked = java.lang.ref.WeakReference(vault) to android.os.SystemClock.elapsedRealtime() + forMs }
    /* The vault whose drive the server was last asked for, and until when that stands. */
    @Volatile private var looked: Pair<java.lang.ref.WeakReference<Vault>, Long>? = null

    override fun queryRecentDocuments(rootId: String, projection: Array<out String>?): Cursor = guarded(reads = true) {
        val cursor = MatrixCursor(projection ?: documentColumns)
        // Recent is the personal drive's only, as on the web: a family root has none.
        if (rootId != "hushos") return@guarded cursor
        val vault = requireVault()
        look(vault)
        val trust = trustFor(vault)
        // Files only: DocumentsUI's Recent drops folders from what a provider returns (its RecentsLoader
        // rejects the directory type), so a folder standing in for what it holds would hide its files.
        addRows(cursor, vault.recents(64) { !it.isFolder }.rows, vault, trust)
        cursor
    }

    override fun isChildDocument(parentDocumentId: String, documentId: String): Boolean = guarded {
        val familyParent = FamilyDoc.of(parentDocumentId)
        val familyDoc = FamilyDoc.of(documentId)
        // Never across a family's root and the drive, or two families.
        if (familyParent != null || familyDoc != null) return@guarded familyParent != null && familyDoc != null && requireFamilies().isChild(familyParent, familyDoc)
        val vault = requireVault()
        isUnder(vault, folderId(parentDocumentId, vault), FilesRoots.nodeId(documentId, vault.rootId))
    }

    /*
     * Whether `id` sits under `parent` now, as the server says, before a tree grant is honoured: this account's own drive
     * brought to the feed's head first (Vault.sync), so a node another device moved out of the tree since is where it is
     * now, never where the cache last saw it. The provider lists only this account's own drive, so a node of any other
     * workspace is outside every tree, as is anything that can't be confirmed (no answer, a node the drive doesn't hold).
     */
    private fun isUnder(vault: Vault, parent: String, id: String): Boolean {
        if (id == parent) return true
        try {
            if (!vault.pull()) return false
            var at: String? = id
            repeat(MAX_TREE_DEPTH) {
                if (at == parent) return true
                // Moved, by a change the phone couldn't read yet: where it is isn't known.
                if (vault.rowsMissed.containsKey(at ?: return false)) return false
                at = own(at, vault).node.parentId
            }
        } catch (error: NotAuthenticated) {
            throw error
        } catch (_: Exception) {
        }
        return false
    }

    /* Tests: runs right after an open looked its file up, before anything else. */
    @Volatile internal var afterResolve: (() -> Unit)? = null

    /* Per version, so a download resumed after a replacement never mixes two versions' bytes. */
    private fun cacheFile(id: String, versionId: String?): File = File(context!!.cacheDir, "files/$id/${versionId ?: "new"}")

    /*
     * `id`'s bytes as `item`'s version, the cache's copy of them (kept per version), for the account `vault` opens for: a copy
     * already there, or one downloaded now into a file named by nothing of the account (cache/incoming/<random>, outside
     * any lock) and moved into place only while that account is still here (under the wipe's lock). The account gone
     * meanwhile (a sign-out mid-download), the download is deleted and the open fails: nothing of it outlives the wipe.
     * A process that dies mid-download leaves its file for a later start to delete (HushOSApplication).
     */
    /* Tests: runs as a download for the cache is about to start. */
    @Volatile internal var beforeCacheDownload: (() -> Unit)? = null

    private fun cached(vault: Vault, id: String, item: Opened, kept: KeptFile? = null): File {
        val versionId = item.node.currentVersion?.id
        val workspaceId = item.node.workspaceId
        val file = cacheFile(id, versionId)
        if (file.isFile) return file
        vault.inPlace(kept)?.let { return it }
        val incoming = File(context!!.cacheDir, "$INCOMING/${java.util.UUID.randomUUID()}")
        try {
            beforeCacheDownload?.invoke()
            if (!vault.copyKept(kept, incoming, workspaceId)) vault.download(id, incoming, expectedVersionId = versionId, workspaceId = workspaceId, forApp = item)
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

    override fun openDocument(documentId: String, mode: String, signal: CancellationSignal?): ParcelFileDescriptor {
        val reads = "r" in mode && "w" !in mode
        while (true) guarded(reads = reads) { if (reads) read(documentId) else opened(documentId, mode) }?.let { return it }
    }

    /* What an open for reading found, before any of it is copied or fetched. */
    private sealed interface ToRead {
        /* The file's pending save, copied for this open. */
        class Save(val file: File) : ToRead
        /* The version the server gives this account now, and how it becomes a file another app can read. */
        class Version(val file: () -> File) : ToRead
        /* The app got its vault meanwhile: a read that went by the one before may have settled what a save here left to be looked at. */
        data object Again : ToRead
    }

    /*
     * A file another app reads. The server is asked first for all a download is asked for, whether or not a copy is on this phone:
     * only the bytes come from here. Its no decides. Where it doesn't answer, a copy here opens by what this phone was last told
     * (WithoutAnswer), and by nothing else; one that would open so is asked about for ANSWER_WAIT_MS at most, and at once by that
     * rule while the server is known to be silent (Silence). Null to start again (ToRead.Again). `again`: whether a file that changed
     * before its download began is looked at anew.
     */
    private fun read(documentId: String, again: Boolean = true): ParcelFileDescriptor? {
        val doc = FamilyDoc.of(documentId)
        if (doc is FamilyDoc.Top) throw FileNotFoundException("Choose a file.")
        doc as FamilyDoc.Node?
        // App lock and the session, before anything is read.
        val families = requireFamilies()
        val vault = families.vault
        val workspace = doc?.workspaceId ?: WithoutAnswer.drive(vault)
        fun here() = workspace?.let { WithoutAnswer.copy(vault, it, doc?.nodeId ?: documentId, doc?.groupId) }
        // Judged once more as it is there. Null: nothing opens by it.
        fun withoutAnswer() = here()?.let { WithoutAnswer.file(vault, it) }?.let { ParcelFileDescriptor.open(it, ParcelFileDescriptor.MODE_READ_ONLY) }
        val held = here() != null
        if (held && Silence.stands(context!!)) withoutAnswer()?.let { return it }
        val found = try {
            val ask = { if (doc != null) familyToRead(families, doc) else driveToRead(documentId, again) }
            if (held) Asking().within(answerWaitMs, asks) { try { ask() } finally { served.remove() } } else ask()
        } catch (error: Exception) {
            if (!noAnswer(error)) throw error.also { if (doc != null) refusedFamilyFile(families, doc) }
            Silence.begins(context!!)
            // Another request heard it meanwhile, or one before: the person signs in again, whatever this one came to.
            return withoutAnswer() ?: throw if (StandingNoes.of(vault.api.session).sessionOut()) NotAuthenticated() else error
        }
        served.set(vault)
        return when (found) {
            is ToRead.Save -> ParcelFileDescriptor.open(found.file, ParcelFileDescriptor.MODE_READ_ONLY).also { found.file.delete() }
            is ToRead.Version -> try { found.file() } catch (changed: ReplacedSince) {
                return if (again) read(documentId, again = false) else throw changed
            }.let { file ->
                // Signed out or let go of while it was got ready.
                if (vault.closed) throw com.hushos.app.data.vault.SessionEnded()
                ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)
            }
            ToRead.Again -> null
        }
    }

    /* The server is asked here for a file that is on this phone, apart from the thread that waits for it. */
    private val asks = java.util.concurrent.Executors.newCachedThreadPool { task -> Thread(task, "HushOSFilesAsk").apply { isDaemon = true } }
    /* Tests: a shorter wait. */
    @Volatile internal var answerWaitMs = ANSWER_WAIT_MS

    /* A save of it still pending (waiting, retrying, failed) is what another app last wrote: read that, never the server's older version. */
    private fun familyToRead(families: ProviderFamilies, doc: FamilyDoc.Node): ToRead =
        families.pendingRead(doc)?.let { ToRead.Save(it) } ?: families.asked(doc).let { allowed -> ToRead.Version { families.readable(allowed) } }

    /* The server said no to a family file: Files asks for its folder again, which shows it no more. */
    private fun refusedFamilyFile(families: ProviderFamilies, doc: FamilyDoc.Node) {
        val folder = families.vault.parents[doc.nodeId] ?: return
        runCatching { context!!.contentResolver.notifyChange(DocumentsContract.buildChildDocumentsUri(authority, folder), null) }
    }

    /* A file of the drive, as the server gives it now. `again`: whether one that changed under the read is read once more; the look for that is a new one. */
    private fun driveToRead(documentId: String, again: Boolean = true): ToRead {
        val vault = requireVault()
        val id = FilesRoots.nodeId(documentId, vault.rootId)
        val slot = WriteBacks.slotOf(vault.workspaceId, id)
        // A save still to go out is read whatever became of the file, one the app hasn't heard of yet included.
        pendingSave(vault, id, slot)?.let { return ToRead.Save(it) }
        if (!again || WithoutAnswer.isHere(vault, vault.workspaceId, id, null)) {
            lookNow(vault)
            // The pull may have been the app's by then.
            if (replaced(vault)) return ToRead.Again
        } else look(vault)
        own(id, vault)
        afterResolve?.invoke()
        pendingSave(vault, id, slot)?.let { return ToRead.Save(it) }
        // The drive is behind a change of this file that couldn't be read: its version may be the one before.
        if (vault.rowsMissed.containsKey(id)) throw NobodyAnswered()
        // A save of it landed from its job's own vault since: this vault may still hold the version before, so it is checked with
        // the server first. Without an answer the landed bytes are read, where they are here as that version's copy and what was
        // heard says it is the current one, or nothing is: never the version before, which an app that reads then saves would write
        // over the landed save. The row is looked up again after the landing is read: a read that refreshed for it and cleared it
        // meanwhile left the fresh row here, so a row taken before that is never served.
        val landing = WriteBacks.landing(context!!, slot)
        if (replaced(vault)) return ToRead.Again
        val item = if (landing == null) vault.asSaved(own(id, vault)) else currentVersion(vault, id).also {
            // The landing stays to be looked at until the vault that is asked from now on has caught up with it.
            if (replaced(vault)) return ToRead.Again
            WriteBacks.caughtUp(context!!, slot, landing.id, vault.ledgerGeneration)
        }
        // A kept file opens from the phone; anything else comes down once per version.
        val kept = vault.keptCopy(item)
        if (!mayRead(vault, item, kept)) return if (again) driveToRead(documentId, again = false) else throw ReplacedSince()
        return ToRead.Version { cached(vault, id, item, kept) }
    }

    /*
     * Not of a file in the Trash, or in a folder there, one this phone can't open or doesn't hold included. And one whose bytes are
     * here is asked about as a download of it would be: the address of that very version, the server's last word on whether this
     * account may have it. False where the file is another by now (Vault.asServed).
     */
    private fun mayRead(vault: Vault, item: Opened, kept: KeptFile?): Boolean {
        if (vault.liveItem(item.id, item.node.workspaceId) == null) throw FileNotFoundException("This item no longer exists.")
        val here = kept != null || item.node.currentVersion?.id?.let { cacheFile(item.id, it).isFile } == true
        return !here || vault.asServed(item) != null
    }

    /* A file another app writes: into an edit of its own, which becomes the file's pending save as it closes. */
    private fun opened(documentId: String, mode: String): ParcelFileDescriptor {
        (FamilyDoc.of(documentId) as? FamilyDoc.Node)?.let { return openFamily(requireFamilies(), it, mode) }
        if (FamilyDoc.of(documentId) != null) throw FileNotFoundException("Choose a file.")
        val vault = requireVault()
        val id = FilesRoots.nodeId(documentId, vault.rootId)
        val item = own(id, vault)
        afterResolve?.invoke()
        val edit = personalEdit(vault, id, mode)
        // Opened only while the account it was made for is still here (under the wipe's lock): a mode that creates would
        // otherwise make the file again after a sign-out.
        // Not the vault itself: the other app may keep the file open long after the app let go of it.
        val target = targetOf(item, vault)
        val generation = vault.ledgerGeneration
        return com.hushos.app.data.transfers.Reservations.whileAccount(generation) {
            stillAllowedEdit(edit)
            ParcelFileDescriptor.open(edit, ParcelFileDescriptor.parseMode(mode), WriteBacks.closes) { error -> onEditClosed(error, edit, target, generation) }
        } ?: run { WriteBacks.discardEdit(edit); throw authenticationRequired() }
    }

    /*
     * A save of a file of the drive still pending (waiting, retrying, failed) is what another app last wrote: read that, never the
     * server's older version, which an app that reads then truncates would write the save away with. Null when there is none.
     */
    private fun pendingSave(vault: Vault, id: String, slot: String): File? {
        val pending = File(context!!.cacheDir, "files/$id/pending-${java.util.UUID.randomUUID()}")
        // Copied only while the account the read is for is still here, as every copy the cache keeps.
        val copied = com.hushos.app.data.transfers.Reservations.whileAccount(vault.ledgerGeneration) { WriteBacks.copyNewestTo(context!!, slot, pending) } ?: throw authenticationRequired()
        return pending.takeIf { copied }
    }

    /*
     * The other app closed what it wrote: it becomes the file's pending save (WriteBacks.save, in the close callback
     * itself, so saves land in the order the app closed them), and the file's job is queued to send it. Nothing is sent
     * from here: the job sends the newest save, and the provider never uploads past it. A save the account's sign-out
     * overtook keeps nothing.
     */
    internal fun onEditClosed(error: java.io.IOException?, edit: File, target: WriteBacks.Target, generation: Long) {
        // Nothing escapes the close thread, whatever happens: a closed edit left on disk is the next reconcile's to keep.
        try {
            closeEdit(error, edit, target, generation)
        } catch (failure: Throwable) {
            android.util.Log.w("HushOSFiles", "a save couldn't be kept: ${failure.javaClass.name}")
        }
    }

    /* Where a file of the drive is saved to. */
    internal fun targetOf(item: Opened, vault: Vault) =
        WriteBacks.Target(item.node.workspaceId, item.id, item.name, item.metadata.mime, item.node.parentId ?: vault.rootId, root = vault.rootId)

    private fun closeEdit(error: java.io.IOException?, edit: File, target: WriteBacks.Target, generation: Long) {
        // The other app's write failed: what it left was never saved.
        if (error != null) { WriteBacks.discardEdit(edit); return }
        val ctx = context!!
        val slot = WriteBacks.slotOf(target.workspaceId, target.nodeId)
        // Its order among the file's saves (never fails), then the edit marked as that save by one rename (no room needed):
        // from here it goes only once kept, dismissed, or with the account. Both only while the account it was opened in is
        // still here (under the wipe's lock): after a sign-out nothing of it is written, not even its number (a counter
        // naming the account's file would outlive the account).
        // The account left meanwhile: the edit goes (deleting writes nothing of it back).
        val (number, closed) = WriteBacks.reserveAndClose(ctx, slot, edit, generation) ?: run { WriteBacks.discardEdit(edit); return }
        val kept = try {
            WriteBacks.stage(ctx, generation, target, closed, number)
        } catch (failure: Exception) {
            android.util.Log.w("HushOSFiles", "a save couldn't be kept: ${failure.javaClass.name}")
            // A row to retry it, when one can be written; when not, the closed edit waits for the next reconcile.
            com.hushos.app.data.TransferQueue.stagingFailed(ctx, target, closed, failure, generation, number)
            // Its listing shows the kept edit's size and date (what a read returns) now.
            WriteBacks.notifyFolder(ctx, target)
            return
        }
        // The account left meanwhile: nothing of it is kept.
        if (kept == null) { WriteBacks.discardEdit(closed); return }
        com.hushos.app.data.TransferQueue.enqueueSlot(ctx, slot, target.name, accountGeneration = generation)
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
        val opened = own(id, vault)
        val ctx = context!!
        fun <T> forItsAccount(body: () -> T): T = com.hushos.app.data.transfers.Reservations.whileAccount(vault.ledgerGeneration, body) ?: throw authenticationRequired()
        val edit = forItsAccount {
            WriteBacks.personalEdit(ctx, targetOf(opened, vault), vault.api.session.userId)
        }
        try {
            afterEditMade?.invoke()
            if (WriteModes.keepsContents(mode)) {
                if (forItsAccount { WriteBacks.copyNewestTo(ctx, WriteBacks.slotOf(opened.node.workspaceId, id), edit) }) return edit
                val file = currentCopy(vault, id)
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
     * A family file another app writes: into an edit of its own, queued as a new version when it closes it
     * (ProviderFamilies.writeBack: the transfer queue, its ledger and its retries). One the family
     * refuses before it is queued is deleted, as the family's plaintext never outlives the try.
     */
    private fun openFamily(families: ProviderFamilies, doc: FamilyDoc.Node, mode: String): ParcelFileDescriptor {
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

    /* The bytes an edit starts from: what the file is now, looked at anew once where it changed meanwhile (`read`). */
    private fun currentCopy(vault: Vault, id: String, again: Boolean = true): File {
        val item = currentVersion(vault, id)
        if (mayRead(vault, item, null)) try { return cached(vault, id, item) } catch (changed: ReplacedSince) { if (!again) throw changed }
        return if (again) currentCopy(vault, id, again = false) else throw ReplacedSince()
    }

    /*
     * The file as the server holds it now: this account's own drive brought up to the feed's head (Vault.sync). A
     * version that landed elsewhere (another device, a transfer job's vault) replaces the row held here. No answer is refused: an edit built on a version that can't be checked could replace a newer one.
     */
    private fun currentVersion(vault: Vault, id: String): com.hushos.app.data.vault.Opened {
        own(id, vault)
        // A newer row the phone couldn't read yet is no answer either.
        if (!vault.pull() || vault.rowsMissed.containsKey(id)) throw NobodyAnswered()
        return own(id, vault)
    }

    /* Through a pipe, never a plaintext file in the cache: the decrypted JPEG exists only in memory and in transit. */
    override fun openDocumentThumbnail(documentId: String, sizeHint: Point, signal: CancellationSignal?): AssetFileDescriptor = guarded(reads = true) {
        val family = FamilyDoc.of(documentId)
        val bytes = if (family != null) (family as? FamilyDoc.Node)?.let { requireFamilies().thumbnail(it) } ?: throw FileNotFoundException("no thumbnail")
            else requireVault().let { it.thumbnail(nodeId(documentId, it), it.workspaceId) } ?: throw FileNotFoundException("no thumbnail")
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
        FamilyDoc.of(parentDocumentId)?.let { doc ->
            val node = doc as? FamilyDoc.Node ?: throw FileNotFoundException("Choose a family folder.")
            return@guarded requireFamilies().create(node, mimeType, displayName)
        }
        val vault = requireVault()
        val parent = own(FilesRoots.nodeId(parentDocumentId, vault.rootId), vault)
        if (mimeType == Document.MIME_TYPE_DIR) return@guarded vault.createFolder(parent.id, displayName, drive = vault.workspaceId).id.also { pulls.request(parentDocumentId) }
        // An empty file first; the bytes follow through openDocument in write mode.
        val empty = File.createTempFile("new", null, context!!.cacheDir)
        try {
            vault.upload(empty, displayName, mimeType.takeIf { it != "application/octet-stream" }, parent.id, null, held = parent).id
                // The phone's copy of the feed has it soon: an app opened after this, without a network even, knows the file.
                .also { pulls.request(parentDocumentId) }
        } finally {
            empty.delete()
        }
    }

    override fun renameDocument(documentId: String, displayName: String): String? = guarded {
        FamilyDoc.of(documentId)?.let { doc ->
            requireFamilies().rename(doc as? FamilyDoc.Node ?: throw FileNotFoundException(com.hushos.app.data.families.FamilyWords.UNAVAILABLE), com.hushos.app.data.drive.wellFormed(displayName))
            return@guarded null
        }
        val vault = requireVault()
        vault.rename(vault.workspaceId, nodeId(documentId, vault), displayName)
        null
    }

    override fun moveDocument(sourceDocumentId: String, sourceParentDocumentId: String, targetParentDocumentId: String): String? = guarded {
        val source = FamilyDoc.of(sourceDocumentId)
        val target = FamilyDoc.of(targetParentDocumentId)
        if (source != null || target != null) {
            // Within one family folder only: never into or out of the drive, another folder or another family.
            if (source !is FamilyDoc.Node || target !is FamilyDoc.Node) throw FileNotFoundException(com.hushos.app.data.families.FamilyWords.UNAVAILABLE)
            requireFamilies().move(source, target)
            return@guarded sourceDocumentId
        }
        val vault = requireVault()
        vault.move(nodeId(sourceDocumentId, vault), nodeId(targetParentDocumentId, vault), drive = vault.workspaceId)
        // The moved document's id (unchanged: ids are node ids): DocumentsContract.moveDocument reads null as a failure.
        sourceDocumentId
    }

    override fun deleteDocument(documentId: String) = guarded {
        FamilyDoc.of(documentId)?.let { doc ->
            requireFamilies().delete(doc as? FamilyDoc.Node ?: throw FileNotFoundException(com.hushos.app.data.families.FamilyWords.UNAVAILABLE))
            return@guarded
        }
        val vault = requireVault()
        vault.trash(nodeId(documentId, vault), drive = vault.workspaceId)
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
        /* How long the server has for a file that would open without it. The iPhone waits as long (`Offline.wait`). */
        private const val ANSWER_WAIT_MS = 10_000L
        private const val LISTED_KEPT = 1_000
        private const val FRESH_MS = 30_000L
        private const val LOOK_AGAIN_MS = 5_000L
        private const val MAX_TREE_DEPTH = 256
    }
}

package com.hushos.app.data

import com.hushos.app.data.account.Auth
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.ENVELOPE_SUITE
import com.hushos.app.data.drive.LINK_TOKEN_HEADER
import com.hushos.app.data.drive.ROOT_NAME
import com.hushos.app.data.trust.ContactPin
import com.hushos.app.data.trust.Settings
import com.hushos.app.data.trust.openSettingsText
import com.hushos.core.Content
import com.hushos.core.IdentityEnvelope
import com.hushos.core.IdentityKeys
import com.hushos.core.LinkContext
import com.hushos.core.MetadataContext
import com.hushos.core.MetadataStatement
import com.hushos.core.NodeKeyContext
import com.hushos.core.NodeKind
import com.hushos.core.NodeMetadata
import com.hushos.core.ShareContext
import com.hushos.core.VersionContext
import com.hushos.core.VersionStatement
import com.hushos.core.base64urlDecode
import com.hushos.core.base64urlEncode
import com.hushos.core.chunkEncrypt
import com.hushos.core.chunkLength
import com.hushos.core.contentSuite
import com.hushos.core.identityCreate
import com.hushos.core.identityOpen
import com.hushos.core.identityUpgrade
import com.hushos.core.linkCreate
import com.hushos.core.linkKdfVersion
import com.hushos.core.linkUrl
import com.hushos.core.metadataOpen
import com.hushos.core.metadataSeal
import com.hushos.core.metadataSign
import com.hushos.core.nodeOpen
import com.hushos.core.nodeWrap
import com.hushos.core.randomBytes
import com.hushos.core.SettingsEnvelope
import com.hushos.core.SettingsKeyEnvelope
import com.hushos.core.settingsKeyCreate
import com.hushos.core.settingsKeyOpen
import com.hushos.core.settingsSeal
import com.hushos.core.shareSeal
import com.hushos.core.thumbnailEncrypt
import com.hushos.core.versionRekey
import com.hushos.core.versionSeal
import com.hushos.core.versionSign
import com.sun.net.httpserver.HttpExchange
import com.sun.net.httpserver.HttpServer
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.net.InetSocketAddress
import java.net.URLDecoder
import java.util.UUID

/*
 * A Drive server on loopback, for driving Vault through its real DriveApi, Auth and PublicApi over HTTP: the routes the
 * re-save paths call (listings, epochs, folders, metadata, copies, uploads and parts, the object store, rotation,
 * shares, links, the identity and the settings), each storing exactly what the client sent. Records are sealed here by
 * the core under keys only this server and the account hold, and `record` opens what the server holds now as a reader
 * on another device would: every key unwrapped from the stored envelopes, from the workspace key down. It checks what
 * a server checks that a re-save could get wrong (the metadata version a write names, the version a replacement
 * expects); it never checks signatures, which the core proves.
 *
 * The account is the web fixture's (its grant is the only way to make one: grants are sealed by the web). Grace is a
 * second account with a drive of her own, who shares a folder with the account or links to one.
 */
class FakeDrive : AutoCloseable {
    private val account = WebFixture.json.getJSONObject("workspace")
    val userId: String = account.getString("userId")
    val accountKey: ByteArray = base64urlDecode(account.getString("accountKey"))
    private val grant: JSONObject = account.getJSONObject("grant")
    val workspace: String = grant.getString("workspaceId")
    val token = "session-" + UUID.randomUUID()
    /* Later sessions of the same account (signed in again after one ended): their tokens are answered too. */
    val renewed: MutableSet<String> = java.util.concurrent.ConcurrentHashMap.newKeySet()

    /* An account whose identity the server serves: its own (opened under the fixture's account key) and Grace's. */
    class Person(val id: String, val envelope: IdentityEnvelope, val keys: IdentityKeys) {
        val served get() = WebFixture.served(envelope)
    }

    private fun person(id: String, root: ByteArray): Person {
        var envelope = identityCreate(id, root, 1uL)
        if (identityOpen(id, root, envelope).identityVersion == 1u) envelope = identityUpgrade(id, root, envelope)
        return Person(id, envelope, identityOpen(id, root, envelope))
    }

    var me = person(userId, accountKey)
        private set
    /* The account's identities before the one it has now (replaceMyKeys), as the history route serves them. */
    private val myEarlier = ArrayList<IdentityEnvelope>()
    /* Succession links by user id, as every route that serves a member's links gives them. */
    val memberLinks = java.util.concurrent.ConcurrentHashMap<String, JSONArray>()
    /* Grace's identity as the server serves it now: `startOverGrace` replaces it with no signed chain. */
    private var graceKey = randomBytes(32u)
    var grace = person(UUID.randomUUID().toString(), graceKey)
        private set

    /* "Replace keys", on Grace's device or the account's own: new keys the old ones signed for, and the link between them. */
    fun replaceGraceKeys(): Person = synchronized(lock) { replaced(grace, graceKey).also { grace = it; owners[graceWorkspace] = it } }
    fun replaceMyKeys(): Person = synchronized(lock) { myEarlier.add(me.envelope); replaced(me, accountKey).also { me = it } }
    private fun replaced(from: Person, root: ByteArray): Person {
        val next = com.hushos.core.identitySucceed(from.id, root, from.envelope)
        val (old, new) = from.keys to identityOpen(from.id, root, next.identity)
        memberLinks.getOrPut(from.id.lowercase()) { JSONArray() }.put(JSONObject().put("oldKeyVersion", old.keyVersion.toLong()).put("newKeyVersion", new.keyVersion.toLong())
            .put("oldEncryptionPublicKey", old.encryptionPublicKey).put("oldSigningPublicKey", old.signingPublicKey).put("oldMlDsaPublicKey", old.mlDsaPublicKey)
            .put("newEncryptionPublicKey", new.encryptionPublicKey).put("newSigningPublicKey", new.signingPublicKey).put("newMlDsaPublicKey", new.mlDsaPublicKey)
            .put("newKemPublicKey", new.kemPublicKey).put("signature", next.signature).put("consent", next.consent))
        return Person(from.id, next.identity, new)
    }

    /* An upgrade to version 3 keys, on Grace's device or the account's own, with the link both identities signed. */
    fun upgradeGraceKeys(): Person = synchronized(lock) { upgraded(grace, graceKey).also { grace = it; owners[graceWorkspace] = it } }
    fun upgradeMyKeys(): Person = synchronized(lock) { myEarlier.add(me.envelope); upgraded(me, accountKey).also { me = it } }
    private fun upgraded(from: Person, root: ByteArray): Person {
        val next = com.hushos.core.identityUpgradeV3(from.id, root, from.envelope)
        val link = next.link
        memberLinks.getOrPut(from.id.lowercase()) { JSONArray() }.put(JSONObject().put("kind", "upgrade").put("oldKeyVersion", link.oldKeyVersion.toLong())
            .put("newKeyVersion", link.newKeyVersion.toLong()).put("signingPublicKey", link.signingPublicKey).put("oldEncryptionPublicKey", link.oldEncryptionPublicKey)
            .put("oldMlDsaPublicKey", link.oldMlDsaPublicKey).put("newEncryptionPublicKey", link.newEncryptionPublicKey)
            .put("newMlDsaPublicKey", link.newMlDsaPublicKey).put("newKemPublicKey", link.newKemPublicKey).put("signature", link.signature)
            .put("replaced", JSONObject().put("kemPublicKey", from.keys.kemPublicKey).put("keysSignature", from.envelope.keysSignature)))
        return Person(from.id, next.identity, com.hushos.core.identityOpenV3(from.id, root, next.identity))
    }

    /* Grace starts her account over (docs/devices-design.md 3): new keys the old ones never signed. */
    fun startOverGrace() = synchronized(lock) { graceKey = randomBytes(32u); grace = person(grace.id, graceKey); owners[graceWorkspace] = grace }

    /* `lookup` answers for Grace's address; `lookups` counts them, `failLookups` makes each one a 500. */
    var lookups = 0
    var failLookups = false
    /* The next settings save lands and its answer is lost (a 500), as a dropped connection would leave it. */
    var loseNextSettingsAnswer = false
    /* Runs as each settings save lands (another process acting meanwhile, say). */
    var onSettingsPut: (() -> Unit)? = null
    /* Shares the account made (createShare), and the shares a rotation's work lists per node. */
    val sharesMade = java.util.concurrent.CopyOnWriteArrayList<JSONObject>()
    /* Each share request as it was sent, envelope and all. */
    val sharesSent = java.util.concurrent.CopyOnWriteArrayList<JSONObject>()
    /* Each share's and link's envelope as the server holds it now, with its key epoch: as made, then as a key change sealed it again. */
    val sharesNow = HashMap<String, Pair<String, Long>>()
    val linksNow = HashMap<String, Pair<String, Long>>()
    /* Nodes a test wrapped under a key their label doesn't name. */
    val planted = HashSet<String>()
    /* The shares live now, by node: what GET .../shares lists (each with the record it was made with), DELETE ends. */
    val liveShares = java.util.concurrent.CopyOnWriteArrayList<Pair<String, JSONObject>>()
    val rotationShares = HashMap<String, MutableList<JSONObject>>()
    /* The links rotation work serves beside a node, likewise. */
    val rotationLinks = HashMap<String, MutableList<JSONObject>>()
    /* Settings reads fail (a 500) once a rotation's work has been listed: a check mid-batch that can't run. */
    var failSettingsOnceWorkListed = false
    /* Each request with the `HushOS-Client` it named, in order. */
    val clients = java.util.concurrent.CopyOnWriteArrayList<Pair<String, String?>>()
    /* Each request with the `HushOS-Group-Write` it named, in order. */
    val groupWrites = java.util.concurrent.CopyOnWriteArrayList<Pair<String, String?>>()
    /* Every settings read fails with a 503 while set (the server or the connection down for that route). */
    @Volatile var failSettingsReads = false
    /* Every settings read answered with this while set (a refusal, not a server down). */
    @Volatile var settingsReadAnswer: Pair<Int, JSONObject>? = null
    /* People besides Grace that `lookup` answers for, by address (lowercase): their keys and name. */
    val others = java.util.concurrent.ConcurrentHashMap<String, Pair<Person, String>>()
    fun another(email: String, name: String): Person {
        val key = randomBytes(32u)
        return person(UUID.randomUUID().toString(), key).also { others[email.lowercase()] = it to name; otherKeys[it.id] = key }
    }
    private val otherKeys = HashMap<String, ByteArray>()
    /* `another`'s account started over: new keys the old ones never signed. */
    fun startOver(email: String): Person = synchronized(lock) {
        val (before, name) = others.getValue(email.lowercase())
        val key = randomBytes(32u)
        person(before.id, key).also { others[email.lowercase()] = it to name; otherKeys[it.id] = key }
    }
    /* `another`'s, on their own device. */
    fun replaceKeysOf(email: String): Person = synchronized(lock) {
        val (before, name) = others.getValue(email.lowercase())
        replaced(before, otherKeys.getValue(before.id)).also { others[email.lowercase()] = it to name }
    }
    /* Runs once, as the next settings read is answered (another process acting right after it). */
    var onNextSettingsGet: (() -> Unit)? = null
    /*
     * Runs once, between the next settings read being answered and that answer leaving: what it reads and saves here
     * overtakes it.
     */
    @Volatile var settingsOvertaken: (() -> Unit)? = null
    /* Rotation batches are refused with a 500, as a dropped send would leave them (nothing applied). */
    var failRotationSend = false
    /* At most this many nodes per batch of rotation work (null: all at once), as the server sizes them. */
    var rotationBatch: Int? = null
    /* The rotation sends (counted from 1) refused with a 500, as a dropped connection leaves them. */
    var failRotationSends: Set<Int> = emptySet()
    /* The rotation sends (counted from 1) applied whose answer is lost (a 500), as a process killed mid-send leaves them. */
    var loseRotationAnswers: Set<Int> = emptySet()
    /* The ids each rotation send carried, in order. */
    val rotationBatches = java.util.concurrent.CopyOnWriteArrayList<List<String>>()
    private var rotationSends = 0
    /* The feed as the server pages it: at most this many changes a page (null: all at once). */
    var changesPage: Int? = null
    /* Cursors from 1 below this predate a dropped tombstone: the feed answers `resync`, as the server does. */
    var tombstonesDroppedThrough = 0
    /* Feed pages still answered before each one fails with a 500 (null: all are answered). */
    var changePagesLeft: Int? = null
    private var changesServed = 0
    /* Nodes the feed leaves out, as a page this device missed would: a sync then holds rows under a folder it never saw. */
    val missedByFeed = HashSet<String>()
    /* The node changes again (a write elsewhere): the feed has it after any cursor up to now. */
    fun touch(id: String) = synchronized(lock) { bump(node(id)) }

    /*
     * A move's source gets a new version on another device right after its begin is taken: its completion is then `stale`,
     * as packages/db `moveStillHolds` answers it, and the source stays.
     */
    @Volatile var moveSourceChangesAfterBegin = false
    /* Every upload begin's body, in order. */
    val begins = java.util.concurrent.CopyOnWriteArrayList<JSONObject>()
    /* Every amend a begin names is refused for the amend alone (409 `stale` with `amendRefused`), as past the hour. */
    @Volatile var refuseAmends = false

    /* `id` goes to the Trash, as the server keeps it: its parent's listing leaves it out, the trash listing has it. */
    /* The node changed at `at` (an ISO time), as the feed then serves it. */
    fun changedAt(id: String, at: String) = synchronized(lock) { node(id).updatedAt = at; bump(node(id)) }

    /* Restores answered 409 `rotating` before one is taken: the top folder a key change hasn't reached. */
    @Volatile var rotatingRestores = 0
    /* Another workspace whose trashed nodes every Trash listing names too: a server that mixes them up, or lies. */
    @Volatile var trashAlsoLists: String? = null
    /* A folder the Trash listing puts nearest above a node, whatever workspace it is in: a node's id to the folder's. */
    @Volatile var trashAlsoAbove: Map<String, String> = emptyMap()
    /* What the Trash and versions listings say of rows as `mayDelete`, by id; nothing of the others, as a server from before it. */
    @Volatile var mayDelete: Map<String, Boolean> = emptyMap()
    fun trash(id: String) = synchronized(lock) { node(id).trashedAt = "2026-10-30T00:00:00Z"; bump(node(id)) }
    /* `id` put back from the Trash by another device. */
    fun putBack(id: String) = synchronized(lock) { node(id).trashedAt = null; bump(node(id)) }
    /* `id` purged by another device: gone from the server, its feed included. */
    fun purgeAs(id: String) = synchronized(lock) { nodes.remove(id); Unit }
    /*
     * A purge-batch saying what was made of each item, as packages/db answers it: one in the Trash and still as made goes,
     * with everything inside it; one that isn't is `changed` and stays. Plain ids from a clean-up would be a delete
     * without looking: never what one sends. One said to be set aside goes only while it is, at the change number named.
     */
    fun purgeMade(body: JSONObject): Pair<Int, JSONObject> = synchronized(lock) {
        body.optJSONArray("frozen")?.let { frozen ->
            val results = (0 until frozen.length()).map { frozen.getJSONObject(it) }.map { said ->
                val (id, node) = said.getString("id") to nodes[said.getString("id")]
                // In packages/db's order.
                val refusal = if (node == null) "not-found" else if (node.trashedAt == null) "not-trashed"
                    else if (!node.frozen || node.changeSeq != said.getInt("changeSeq")) "changed" else null
                if (refusal != null) JSONObject().put("id", id).put("status", "refused").put("reason", refusal).put("message", "It stays.")
                else { bury(id); JSONObject().put("id", id).put("status", "purged").put("changeSeq", changeSeq) }
            }
            return 200 to JSONObject().put("results", JSONArray(results))
        }
        val made = body.optJSONArray("made") ?: return 422 to JSONObject().put("message", "Expected what was made.")
        val items = nodes.values.map { com.hushos.core.MadeItem(it.id, it.parentId.orEmpty(), it.metadataVersion.toUInt(), it.version?.id) }
        val results = (0 until made.length()).map { made.getJSONObject(it) }.map { said ->
            val id = said.getString("id")
            val node = nodes[id]
            val what = com.hushos.app.data.transfers.MadeAndTrashed(com.hushos.core.Made(said.getString("key"), said.getInt("count").toUInt(), said.getString("digest")), said.getString("trashedAt"))
            val refusal = if (node == null) "not-found" else if (node.trashedAt == null) "not-trashed"
                else if (!com.hushos.app.data.transfers.stillMade(id, what, node.trashedAt, items)) "changed" else null
            val answer = JSONObject().put("id", id)
            if (refusal != null) return@map answer.put("status", "refused").put("reason", refusal).put("message", "It stays.")
            fun purge(at: String) { children(at).forEach { purge(it.id) }; nodes.remove(at) }
            purge(id)
            answer.put("status", "purged").put("changeSeq", 1)
        }
        200 to JSONObject().put("results", JSONArray(results))
    }
    /* Deleted for good, by node: where its tombstone stands in the feed, and the workspace it was in. */
    private val tombstones = LinkedHashMap<String, Pair<Int, String>>()
    /* `id` deleted for good, its tombstone in the feed; what was inside is still served, as until the server's purge reaches it. */
    fun bury(id: String) = synchronized(lock) { nodes.remove(id)?.let { tombstones[id] = changeSeq++ to it.workspaceId }; Unit }
    private var workListed = false

    class Version(
        val id: String, val objectId: String, var contentKeyEnvelope: String, val suite: UInt, val chunkCount: Long, val contentNonce: String,
        var signer: String, var signature: String,
        /* What a family folder's walk kept of the version's writer (RekeyView): served as `rekey`, the signature then none. */
        var rekey: JSONObject? = null,
        /* A key change took it along as it was: nothing opened it. */
        var unopened: Boolean = false,
    ) {
        /* How many bytes the store has of it; not served where nobody said. */
        var stored: Int? = null
        fun json(): JSONObject = JSONObject().put("id", id).put("objectId", objectId).put("contentKeyEnvelope", contentKeyEnvelope).put("status", "ready")
            .put("contentSuite", suite.toInt()).put("chunkCount", chunkCount).put("contentNonce", contentNonce).put("plaintextSize", JSONObject.NULL)
            .put("signer", JSONObject().put("id", signer)).put("signature", signature.ifEmpty { null } ?: JSONObject.NULL).put("rekey", rekey ?: JSONObject.NULL)
            .apply { stored?.let { put("ciphertextSize", "$it") } }
    }

    class Node(
        val id: String, val workspaceId: String, var parentId: String?, val kind: String, var keyEpoch: Long, var parentKeyEpoch: Long,
        var keyEnvelope: String, var metadataVersion: Long, var metadataEnvelope: String, var signer: String, var signature: String,
        version: Version? = null, var changeSeq: Int = 1, var trashedAt: String? = null,
    ) {
        /* Every version, newest first, as the server lists them: a restore makes an earlier one current and leaves the order. */
        val versions = ArrayList<Version>()
        /* One more each time another version is the file's, as the server counts them. */
        var versionChanges = 0
            private set
        var version: Version? = null
            set(value) {
                if (field?.id != value?.id) versionChanges++
                field = value
                if (value != null && versions.none { it.id == value.id }) versions.add(0, value)
            }

        init {
            this.version = version
        }

        /* When the server says the node last changed (Recent's order). */
        var updatedAt: String = "2026-10-01T00:00:00Z"
        /* The envelope, key epoch and parent epoch before the node's first re-key in a run (the server's prevKeyEnvelope). */
        var previous: Triple<String, Long, Long>? = null
        /* What a family folder's walk kept of the metadata's writer, served as `metadataRekey`. */
        var metadataRekey: JSONObject? = null
        /* The envelope suite served: a later one is a row this app can't open (NewerFormat). */
        var envelopeSuite: Int = ENVELOPE_SUITE
        /* What a key change that went by it set: its name taken along unopened, or the whole item left as it was. */
        var metadataUnopened = false
        var frozen = false
        /* The name a member's batch replaced in the change that runs, as the server had it (metadataVersion, metadataEnvelope, …). */
        var nameBefore: JSONObject? = null

        fun json(): JSONObject = JSONObject().put("id", id).put("workspaceId", workspaceId).put("parentId", parentId ?: JSONObject.NULL).put("kind", kind)
            .put("keyEpoch", keyEpoch).put("parentKeyEpoch", parentKeyEpoch).put("keyEnvelope", keyEnvelope)
            .put("metadataVersion", metadataVersion).put("metadataEnvelope", metadataEnvelope).put("currentVersion", version?.json() ?: JSONObject.NULL)
            .put("trashedAt", trashedAt ?: JSONObject.NULL).put("createdAt", "2026-10-01T00:00:00Z").put("updatedAt", updatedAt)
            .put("changeSeq", changeSeq).put("envelopeSuite", envelopeSuite)
            .put("metadataSigner", JSONObject().put("id", signer)).put("metadataSignature", signature.ifEmpty { null } ?: JSONObject.NULL)
            .put("metadataRekey", metadataRekey ?: JSONObject.NULL)
            .apply {
                if (metadataUnopened) put("metadataUnopened", true)
                if (frozen) put("frozen", true)
                previous?.let { (envelope, epoch, parentEpoch) -> put("prevKeyEnvelope", envelope).put("prevKeyEpoch", epoch).put("prevParentKeyEpoch", parentEpoch) }
            }
    }

    private val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
    /* Runs before a request is answered, outside the server's lock: a test holds one request there while others go on. */
    @Volatile var beforeAnswer: ((method: String, path: String) -> Unit)? = null

    /* The object store's answer to a request, when this gives one (a status with no body): a download refused for good. */
    @Volatile var storeStatus: ((method: String, path: String) -> Int?)? = null
    /* What the store sends of the bytes it was asked for, when set: an answer something on the way cut short. */
    @Volatile var storeSends: ((ByteArray) -> ByteArray)? = null
    /* Runs after a request was handled, before its reply: true drops the reply (the work is done, the answer lost). */
    @Volatile var dropReply: ((method: String, path: String) -> Boolean)? = null
    /* As `dropReply`, but the app gets this answer in place of the server's. */
    @Volatile var falseReply: ((method: String, path: String) -> Pair<Int, JSONObject>?)? = null
    /* As `falseReply`, with a web page: something in front of the server (a proxy, a hotel's sign-in). */
    @Volatile var pageReply: ((method: String, path: String) -> Int?)? = null
    private val workers = java.util.concurrent.Executors.newCachedThreadPool()

    val origin: String get() = "http://127.0.0.1:${server.address.port}"

    private val lock = Any()
    private val nodes = LinkedHashMap<String, Node>()
    private val objects = HashMap<String, ByteArray>()
    private val workspaceKeys = HashMap<String, ByteArray>()
    /* What the account's own documents are sealed under. */
    val workspaceKey: ByteArray get() = synchronized(lock) { workspaceKeys.getValue(workspace) }
    private val owners = HashMap<String, Person>()
    private var nextEpoch = 10L
    /* Epochs are drawn past `epoch` from now, as they are once a change ran to it. */
    fun epochsPast(epoch: Long) = synchronized(lock) { nextEpoch = maxOf(nextEpoch, epoch + 1) }
    private var changeSeq = 1
    /* Every request as "METHOD /path", in order. As the other lists a test reads while the server still answers: a copy at each write. */
    val requests = java.util.concurrent.CopyOnWriteArrayList<String>()
    /* Requests no route answered: a test that ends with one here drove a path the fake does not know. */
    val unknown = java.util.concurrent.CopyOnWriteArrayList<String>()

    /*
     * Everything thrown off the test's thread while this fake runs: by a handler (a route, a hook a test set such as
     * `beforeAnswer`, `dropReply` or `extraRoutes`, an assertion in one) and by any other thread that dies of it (the
     * default handler, set while the fake runs). `close` (every test's @After) throws them on the test's thread, so an
     * assertion that failed on a handler thread never lets the test pass. A client that hung up (an I/O error answering
     * it, or a hook dropping the connection with one, as tests do to lose an answer) is not one.
     */
    private val failures = java.util.Collections.synchronizedList(ArrayList<Throwable>())
    private val uncaught: Thread.UncaughtExceptionHandler? = Thread.getDefaultUncaughtExceptionHandler()

    private fun failed(error: Throwable) {
        if (error !is java.io.IOException) failures.add(error)
    }

    val root: String
    val graceWorkspace = UUID.randomUUID().toString()
    val graceRoot: String

    init {
        workspaceKeys[workspace] = base64urlDecode(account.getString("workspaceKey"))
        owners[workspace] = me
        root = seedNode(workspace, null, "folder", NodeMetadata(ROOT_NAME, null, null, null, emptyMap()), parentEpoch = grant.getLong("workspaceKeyVersion"))
        workspaceKeys[graceWorkspace] = randomBytes(32u)
        owners[graceWorkspace] = grace
        graceRoot = seedNode(graceWorkspace, null, "folder", NodeMetadata(ROOT_NAME, null, null, null, emptyMap()), parentEpoch = 1L)
        // A request may be held before it is answered (`beforeAnswer`) while others are answered meanwhile, one at a time.
        server.executor = workers
        server.createContext("/") { exchange ->
            try {
                beforeAnswer?.invoke(exchange.requestMethod, exchange.requestURI.path.removePrefix("/api/"))
                val overtake = settingsOvertaken?.takeIf { exchange.requestMethod == "GET" && exchange.requestURI.path == "/api/auth/settings" }
                if (overtake == null) synchronized(lock) { answer(exchange) } else {
                    settingsOvertaken = null
                    val late = synchronized(lock) { settingsGets.incrementAndGet(); settingsJson() }
                    overtake()
                    send(exchange, 200, late)
                }
            } catch (error: Throwable) {
                // The connection dropped unanswered, as a hook throwing has always done (a test's way to lose an answer:
                // an IOException, which is no failure); anything else thrown is one.
                failed(error)
                exchange.close()
            }
        }
        Thread.setDefaultUncaughtExceptionHandler { _, error -> failed(error) }
        server.start()
    }

    override fun close() {
        val thrown = synchronized(failures) { failures.toList() }
        server.stop(0)
        workers.shutdownNow()
        Thread.setDefaultUncaughtExceptionHandler(uncaught)
        if (thrown.isNotEmpty()) throw AssertionError("${thrown.size} thrown off the test's thread, first: ${thrown.first()}", thrown.first())
            .apply { thrown.drop(1).forEach(::addSuppressed) }
    }

    /* The account's own items a link opens, as another of its devices made one: `shares/given` lists them. */
    val linked: MutableSet<String> = java.util.concurrent.ConcurrentHashMap.newKeySet()

    // Seeding: records another client wrote, signed by the workspace's owner.

    fun folder(parentId: String, name: String, attributes: Map<String, String> = emptyMap()): String = synchronized(lock) {
        seedNode(node(parentId).workspaceId, parentId, "folder", NodeMetadata(name, null, null, null, attributes))
    }

    /* One of this account's own at its top, in the place of `id`. */
    fun ownFolder(id: String, name: String) = synchronized(lock) { seedNode(workspace, root, "folder", NodeMetadata(name, null, null, null, emptyMap()), chosenId = id) }

    fun file(parentId: String, name: String, bytes: ByteArray, attributes: Map<String, String> = emptyMap(), mime: String = "text/plain",
             thumbnail: ByteArray? = null): String = synchronized(lock) {
        val ws = node(parentId).workspaceId
        val id = seedNode(ws, parentId, "file", NodeMetadata(name, mime, bytes.size.toULong(), "2026-09-30T12:00:00Z", attributes))
        newVersion(id, bytes, thumbnail = thumbnail)
        id
    }

    /* Its workspace's owner renames `id`, as another member's device would: the name sealed one metadata version up and signed. */
    fun renameAs(id: String, name: String, attributes: Map<String, String> = emptyMap(), mime: String? = "text/plain",
                 modified: String? = "2026-10-31T12:00:00Z") = synchronized(lock) {
        val node = node(id)
        val ws = node.workspaceId
        val version = node.metadataVersion + 1
        val sealed = metadataSeal(MetadataContext(ws, id, version.toULong()), keyOf(id), NodeMetadata(name, mime, null, modified, attributes))
        node.metadataEnvelope = base64urlEncode(sealed)
        node.signature = base64urlEncode(metadataSign(owners.getValue(ws).keys.signingSeed, MetadataStatement(ws, id, NodeKind.FILE, version.toULong()), sealed))
        node.signer = owners.getValue(ws).id
        node.metadataVersion = version
        bump(node)
    }

    /*
     * The owner re-keys folder `id` (a revoke-and-rotate): a new key and key epoch, its name sealed and signed again under
     * it, and each child's key wrapped again under the new key. The children's own keys are unchanged.
     */
    fun rekeyFolderAs(id: String) = synchronized(lock) {
        val node = node(id)
        val ws = node.workspaceId
        val oldKey = keyOf(id)
        val childKeys = children(id).associate { it.id to keyOf(it.id) }
        val metadata = metadataOpen(MetadataContext(ws, id, node.metadataVersion.toULong()), oldKey, base64urlDecode(node.metadataEnvelope))
        val newKey = randomBytes(32u)
        val epoch = nextEpoch++
        val parentKey = node.parentId?.let { keyOf(it) } ?: workspaceKeys.getValue(ws)
        node.keyEnvelope = base64urlEncode(nodeWrap(NodeKeyContext(ws, id, node.parentId ?: ws, node.parentKeyEpoch.toULong(), epoch.toULong()), parentKey, newKey))
        node.keyEpoch = epoch
        val sealed = metadataSeal(MetadataContext(ws, id, node.metadataVersion.toULong()), newKey, metadata)
        node.metadataEnvelope = base64urlEncode(sealed)
        node.signature = base64urlEncode(metadataSign(owners.getValue(ws).keys.signingSeed,
            MetadataStatement(ws, id, if (node.kind == "folder") NodeKind.FOLDER else NodeKind.FILE, node.metadataVersion.toULong()), sealed))
        node.signer = owners.getValue(ws).id
        bump(node)
        for (child in children(id)) {
            child.parentKeyEpoch = epoch
            child.keyEnvelope = base64urlEncode(nodeWrap(NodeKeyContext(ws, child.id, id, epoch.toULong(), child.keyEpoch.toULong()), newKey, childKeys.getValue(child.id)))
            bump(child)
        }
    }

    /* `id` moved under `parentId` by another device: its key wrapped again under the new parent's, as a move is. */
    fun moveAs(id: String, parentId: String) = synchronized(lock) {
        val node = node(id)
        val parent = node(parentId)
        val wrapped = nodeWrap(NodeKeyContext(node.workspaceId, id, parentId, parent.keyEpoch.toULong(), node.keyEpoch.toULong()), keyOf(parentId), keyOf(id))
        val moved = Node(id, node.workspaceId, parentId, node.kind, node.keyEpoch, parent.keyEpoch, base64urlEncode(wrapped), node.metadataVersion,
            node.metadataEnvelope, node.signer, node.signature, node.version, node.changeSeq, node.trashedAt)
        nodes[id] = moved
        bump(moved)
    }

    /* A file in `parentId` signed by `signer` instead of its workspace's owner: someone outside the family wrote it. */
    fun fileAs(signer: Person, parentId: String, name: String, bytes: ByteArray): String = synchronized(lock) {
        val ws = node(parentId).workspaceId
        val owner = owners.getValue(ws)
        owners[ws] = signer
        try { file(parentId, name, bytes) } finally { owners[ws] = owner }
    }

    /* Its workspace's owner uploads new content for `id`: a new current version, sealed and signed as an upload is. */
    fun newVersion(id: String, bytes: ByteArray, bumped: Boolean = true, thumbnail: ByteArray? = null) = synchronized(lock) {
        val ws = node(id).workspaceId
        val node = node(id)
        val versionId = UUID.randomUUID().toString()
        val objectId = UUID.randomUUID().toString()
        val contentKey = randomBytes(32u)
        val nonce = randomBytes(16u)
        val suite = contentSuite()
        val thumbnailBytes = (thumbnail?.size ?: 0).toUInt()
        val sealed = versionSeal(VersionContext(ws, id, versionId, objectId), keyOf(id), contentKey, bytes.size.toULong(), thumbnailBytes)
        val content = Content(ws, objectId, suite, contentKey, nonce, bytes.size.toULong(), thumbnailBytes)
        val out = ByteArrayOutputStream()
        for (index in 0uL until sealed.layout.chunkCount) {
            val start = (index * sealed.layout.chunkBytes).toInt()
            out.write(chunkEncrypt(content, index, bytes.copyOfRange(start, start + chunkLength(bytes.size.toULong(), index).toInt())))
        }
        // As an upload seals it: the trailer after the last chunk.
        if (thumbnail != null) out.write(thumbnailEncrypt(content, thumbnail))
        objects[objectId] = out.toByteArray()
        val signature = versionSign(owners.getValue(ws).keys.signingSeed, VersionStatement(ws, id, versionId, objectId, suite), sealed.envelope)
        node.version = Version(versionId, objectId, base64urlEncode(sealed.envelope), suite, sealed.layout.chunkCount.toLong(), base64urlEncode(nonce),
            owners.getValue(ws).id, base64urlEncode(signature)).also { it.stored = out.size() }
        past?.let { it.names[versionId] = base64urlEncode(com.hushos.core.historyKeyId(keyOf(id))) to node.keyEpoch }
        if (bumped) bump(node)
    }

    /* The version `back` from the newest made current again by another device, as Versions restores one: the newer stay in the history. */
    fun restore(id: String, back: Int) = synchronized(lock) { node(id).let { it.version = it.versions[back]; bump(it) } }

    /* Another workspace this server holds (a family folder): its key and whose records it holds. */
    fun seedWorkspace(ws: String, key: ByteArray, owner: Person) = synchronized(lock) { workspaceKeys[ws] = key; owners[ws] = owner }

    /* A node with an id and key the caller chose (a family folder's top folder, whose key the member list commits to). */
    fun seedNodeWith(ws: String, parentId: String?, kind: String, metadata: NodeMetadata, id: String, key: ByteArray, parentEpoch: Long, epoch: Long): String =
        synchronized(lock) { seedNode(ws, parentId, kind, metadata, parentEpoch, id, key, epoch) }

    /* The server serves this version of the app no more. */
    @Volatile var tooOld = false

    /* Routes another fake answers first (the group routes, FamilyServer): null lets these answer. */
    var extraRoutes: ((method: String, segments: List<String>, query: Map<String, String>, body: JSONObject) -> Pair<Int, JSONObject>?)? = null

    private fun seedNode(ws: String, parentId: String?, kind: String, metadata: NodeMetadata, parentEpoch: Long? = null, chosenId: String? = null,
                         chosenKey: ByteArray? = null, chosenEpoch: Long? = null): String {
        val id = chosenId ?: UUID.randomUUID().toString()
        val key = chosenKey ?: randomBytes(32u)
        val epoch = chosenEpoch ?: nextEpoch++
        val parentKeyEpoch = parentEpoch ?: node(parentId!!).keyEpoch
        val parentKey = parentId?.let { keyOf(it) } ?: workspaceKeys.getValue(ws)
        val wrapped = nodeWrap(NodeKeyContext(ws, id, parentId ?: ws, parentKeyEpoch.toULong(), epoch.toULong()), parentKey, key)
        val sealed = metadataSeal(MetadataContext(ws, id, 1uL), key, metadata)
        val signature = metadataSign(owners.getValue(ws).keys.signingSeed, MetadataStatement(ws, id, if (kind == "folder") NodeKind.FOLDER else NodeKind.FILE, 1uL), sealed)
        nodes[id] = Node(id, ws, parentId, kind, epoch, parentKeyEpoch, base64urlEncode(wrapped), 1L, base64urlEncode(sealed), owners.getValue(ws).id,
            base64urlEncode(signature), changeSeq = changeSeq++)
        return id
    }

    // Reading what the server holds, as another device would.

    fun node(id: String): Node = synchronized(lock) { nodes[id] ?: throw AssertionError("The server holds no node $id") }

    fun children(parentId: String): List<Node> = synchronized(lock) { nodes.values.filter { it.parentId == parentId } }

    /* Gone from the server's listings, as a trash or a purge on another device leaves it (the children route omits trashed rows). */
    fun drop(id: String) = synchronized(lock) { nodes.remove(id); bump(nodes.values.first()) }

    fun child(parentId: String, name: String): Node = children(parentId).singleOrNull { record(it.id).name == name }
        ?: throw AssertionError("No single “$name” in $parentId: ${children(parentId).map { record(it.id).name }}")

    /* Keys a node had before a re-key in a run, by node and key epoch: what its children not reached yet are wrapped under. */
    private val previousKeys = HashMap<Pair<String, Long>, ByteArray>()

    /* `id`'s key as it is now, kept as its previous one before something re-keys it (a manager's roster rotation of a top folder). */
    fun keepPreviousKey(id: String) = synchronized(lock) { previousKeys[id to node(id).keyEpoch] = keyOf(id) }

    /* A node's key at `epoch`: its key now, or the one it had before a re-key. */
    private fun keyAt(id: String, epoch: Long): ByteArray = if (node(id).keyEpoch == epoch) keyOf(id) else previousKeys[id to epoch] ?: keyOf(id)

    /* A node's key, unwrapped from the envelopes the server holds, from its workspace key down. */
    fun keyOf(id: String): ByteArray = synchronized(lock) {
        val node = node(id)
        val parentKey = node.parentId?.let { keyAt(it, node.parentKeyEpoch) } ?: workspaceKeys.getValue(node.workspaceId)
        nodeOpen(NodeKeyContext(node.workspaceId, id, node.parentId ?: node.workspaceId, node.parentKeyEpoch.toULong(), node.keyEpoch.toULong()), parentKey,
            base64urlDecode(node.keyEnvelope))
    }

    /* The record the server holds for `id`, opened under that key at the version it is stored at. */
    fun record(id: String): NodeMetadata = synchronized(lock) {
        val node = node(id)
        metadataOpen(MetadataContext(node.workspaceId, id, node.metadataVersion.toULong()), keyOf(id), base64urlDecode(node.metadataEnvelope))
    }

    // Shares, links and settings.

    private data class Share(val id: String, val node: String, val envelope: String, val keyEpoch: Long, val granter: Person? = null,
        val before: Pair<String, Long>? = null)
    private val shares = ArrayList<Share>()
    /* The lists of what is shared name each person once beside the rows; false: a server from before those, with the old lists alone. */
    @Volatile var listsPeople = true
    /* Runs before a share is made, with what was sent: an answer of its own in place of the server's. */
    @Volatile var beforeShare: ((JSONObject) -> Pair<Int, JSONObject>?)? = null
    /* The role every share with the account is listed with. */
    @Volatile var shareRole = "editor"
    /* Grace shares `nodeId` (in her drive) with the account, sealed to its identity in suite 4. */
    fun shareWithMe(nodeId: String, servedAs: Person? = null) = synchronized(lock) {
        val node = node(nodeId)
        val kem = base64urlDecode(me.keys.kemPublicKey!!)
        val envelope = shareSeal(ShareContext(node.workspaceId, nodeId, node.keyEpoch.toULong(), userId, grace.id), keyOf(nodeId), grace.keys,
            base64urlDecode(me.keys.encryptionPublicKey), kem)
        // `servedAs`: the granter's identity this one row is listed with (a server serving other keys mid-list).
        shares.add(Share(UUID.randomUUID().toString(), nodeId, base64urlEncode(envelope), node.keyEpoch, servedAs))
    }

    /* Grace stops sharing `nodeId`; a share further up, or of anything else, goes on. */
    fun stopSharingWithMe(nodeId: String) = synchronized(lock) { shares.removeAll { it.node == nodeId } }

    /*
     * Grace's share of `nodeId` as her walk leaves it once it re-keyed the node: sealed again at its new key, and, while the
     * walk runs (`from`: the epoch it had), its key from before sealed beside it, or `bad` in its place. Null: the walk is over.
     */
    fun shareRekeyed(nodeId: String, from: Long?, bad: ByteArray? = null) = synchronized(lock) {
        val ws = node(nodeId).workspaceId
        fun sealed(epoch: Long, key: ByteArray) = base64urlEncode(shareSeal(ShareContext(ws, nodeId, epoch.toULong(), userId, grace.id), key, grace.keys,
            base64urlDecode(me.keys.encryptionPublicKey), base64urlDecode(me.keys.kemPublicKey!!)))
        val at = shares.indexOfFirst { it.node == nodeId }
        shares[at] = shares[at].copy(envelope = sealed(node(nodeId).keyEpoch, keyOf(nodeId)), keyEpoch = node(nodeId).keyEpoch,
            before = from?.let { (bad?.let(::base64urlEncode) ?: sealed(it, keyAt(nodeId, it))) to it })
    }

    private fun received(): List<JSONObject> = shares.map { share ->
        JSONObject().put("id", share.id).put("workspaceId", node(share.node).workspaceId).put("role", shareRole).put("createdAt", "2026-10-01T00:00:00Z")
            .put("keyEpoch", share.keyEpoch).put("shareEnvelope", share.envelope)
            .put("prevShareEnvelope", share.before?.first ?: JSONObject.NULL).put("prevKeyEpoch", share.before?.second ?: JSONObject.NULL)
            .put("granter", (share.granter ?: grace).served.toJson().put("id", grace.id).put("name", "Grace").put("email", "grace@example.org"))
            .put("node", node(share.node).json())
    }

    /* Another account the server can name: an identity of its own under Grace's id, as a server swapping her keys would serve. */
    fun impostorOfGrace(): Person = person(grace.id, randomBytes(32u))

    /*
     * The settings as another device (or a server replaying a copy) leaves them: opened, changed by `change`, and sealed one
     * version up under the account's settings key, as any save is.
     */
    fun editSettings(change: (Settings) -> Unit) = synchronized(lock) {
        val key = settingsKey?.let { settingsKeyOpen(userId, accountKey, SettingsKeyEnvelope(it.getString("nonce"), it.getString("ciphertext"))) }
            ?: settingsKeyCreate(userId, accountKey).also { settingsKey = JSONObject().put("nonce", it.envelope.nonce).put("ciphertext", it.envelope.ciphertext) }.key
        val current = settingsDocument?.let {
            openSettingsText(userId, key, SettingsEnvelope(it.getInt("version").toUInt(), it.getLong("settingsVersion").toULong(), it.getString("nonce"), it.getString("ciphertext")))
        } ?: Settings.empty(settingsVersion.toULong())
        change(current)
        val sealed = settingsSeal(userId, key, (settingsVersion + 1).toULong(), current.text())
        settingsDocument = JSONObject().put("version", sealed.version.toInt()).put("settingsVersion", sealed.settingsVersion.toLong())
            .put("nonce", sealed.nonce).put("ciphertext", sealed.ciphertext)
        settingsVersion = sealed.settingsVersion.toLong()
    }

    /* What the server holds now, served again when the returned call runs: a server replaying an older copy (a rollback). */
    fun settingsSnapshot(): () -> Unit = synchronized(lock) {
        val document = settingsDocument
        val version = settingsVersion
        return@synchronized { synchronized(lock) { settingsDocument = document; settingsVersion = version } }
    }

    /* The settings as the server holds them now, opened as another device would. */
    fun settings(): Settings = synchronized(lock) {
        val key = settingsKeyOpen(userId, accountKey, SettingsKeyEnvelope(settingsKey!!.getString("nonce"), settingsKey!!.getString("ciphertext")))
        val doc = settingsDocument!!
        openSettingsText(userId, key, SettingsEnvelope(doc.getInt("version").toUInt(), doc.getLong("settingsVersion").toULong(), doc.getString("nonce"), doc.getString("ciphertext")))
    }

    /* Settings read (GET) and saves tried (PUT, refused ones too), answered so far. */
    val settingsGets = java.util.concurrent.atomic.AtomicInteger()
    val settingsPuts = java.util.concurrent.atomic.AtomicInteger()

    /* The settings document and its key, as the server keeps them: the key stored once, the document compare-and-set. */
    private var settingsKey: JSONObject? = null
    private var settingsDocument: JSONObject? = null
    private var settingsVersion = 0L

    /* The chain of links served for whoever is asked about. */
    var succession = JSONArray()

    private fun settingsJson() = JSONObject().put("settings", settingsDocument ?: JSONObject.NULL).put("settingsKey", settingsKey ?: JSONObject.NULL)
        .put("settingsVersion", settingsVersion)

    /*
     * The account has compared words with Grace: her version 3 pin in its settings, sealed one version up under the
     * settings key the server holds (the one a device stored, opened under the account key), or a first one stored here.
     */
    fun pinGrace() = synchronized(lock) {
        val pin = ContactPin.ofServed(grace.id, "grace@example.org", "Grace", grace.served, "2026-10-01T00:00:00Z")!!
        val key = settingsKey?.let { settingsKeyOpen(userId, accountKey, SettingsKeyEnvelope(it.getString("nonce"), it.getString("ciphertext"))) }
            ?: settingsKeyCreate(userId, accountKey).also { settingsKey = JSONObject().put("nonce", it.envelope.nonce).put("ciphertext", it.envelope.ciphertext) }.key
        val current = settingsDocument?.let {
            openSettingsText(userId, key, SettingsEnvelope(it.getInt("version").toUInt(), it.getLong("settingsVersion").toULong(), it.getString("nonce"), it.getString("ciphertext")))
        } ?: Settings.empty(settingsVersion.toULong())
        current.pin(pin)
        val sealed = settingsSeal(userId, key, (settingsVersion + 1).toULong(), current.text())
        settingsDocument = JSONObject().put("version", sealed.version.toInt()).put("settingsVersion", sealed.settingsVersion.toLong())
            .put("nonce", sealed.nonce).put("ciphertext", sealed.ciphertext)
        settingsVersion = sealed.settingsVersion.toLong()
    }

    private data class Link(val id: String, val node: String, val token: String, val created: com.hushos.core.CreatedLink, val keyEpoch: Long, val hasPassword: Boolean)
    private val links = ArrayList<Link>()

    /* A link to `nodeId`, with a password when one is given; the URL a visitor opens. */
    fun link(nodeId: String, password: String? = null): String = synchronized(lock) {
        val node = node(nodeId)
        val id = UUID.randomUUID().toString()
        val created = linkCreate(LinkContext(node.workspaceId, nodeId, node.keyEpoch.toULong(), id), keyOf(nodeId), password)
        links.add(Link(id, nodeId, created.token, created, node.keyEpoch, password != null))
        linkUrl(origin, created.token, created.secret)
    }

    // The routes.

    private class Upload(val ws: String, val body: JSONObject, val parts: HashMap<Int, ByteArray> = HashMap()) {
        /* In content suite 4: the hash of each part as it was told, and the signature over them all. */
        val hashes = HashMap<Int, String>()
        var signature: String? = null
    }

    /* Each signature has its other half, in the order the core gives them (a name before its version), and there is none over nothing. */
    private fun halved(signatures: List<String>, halves: JSONObject?): Boolean {
        val own = signatures.map { base64urlDecode(it) }.map { base64urlEncode(java.security.MessageDigest.getInstance("SHA-256").digest(it.copyOfRange(it.size - 64, it.size))) }
        // Version 3 keys sign in version 2 alone, which has its head in front of the 64 bytes.
        if (signatures.any { base64urlDecode(it).size == 64 }) return false
        val records = halves?.getJSONArray("records")?.let { all -> (0 until all.length()).map(all::getJSONObject) }.orEmpty()
        val batches = halves?.getJSONArray("batches")?.let { all -> (0 until all.length()).map(all::getJSONObject) }.orEmpty()
        return records.map { it.getString("id") } == own && batches.sumOf { it.getInt("count") } == own.size &&
            records.all { it.getInt("index") < batches[it.getInt("batch")].getInt("count") }
    }

    /* A hash as a store writes it. */
    private fun storeHash(hash: String) = java.util.Base64.getEncoder().encodeToString(base64urlDecode(hash))

    /* The content suites this server says it takes. */
    @Volatile var contentSuites: List<Int>? = null

    /*
     * The parts an upload in suite 4 is told of, as packages/drive/src/server.ts `takeParts` holds them: a part has one hash for good,
     * the last comes with the signature, and each address has its length and the headers the store asks for.
     */
    private fun takeParts(id: String, upload: Upload, body: JSONObject): Pair<Int, JSONObject> {
        fun no(code: String) = 409 to JSONObject().put("code", code).put("message", "No.").put("data", JSONObject().put("status", "open"))
        val name = body.optJSONObject("node")?.optString("metadataSignature").orEmpty()
        if (!halved(listOf(name, body.optString("versionSignature")).filter { it.isNotEmpty() }, body.optJSONObject("halves"))) return no("bad-signature")
        val count = upload.body.getInt("chunkCount")
        val told = body.getJSONArray("parts").let { all -> (0 until all.length()).map(all::getJSONObject) }.associate { it.getInt("partNumber") to it.getString("sha256") }
        if (told.any { (part, hash) -> upload.hashes[part].let { it != null && it != hash } }) return no("hash-changed")
        val whole = (upload.hashes.keys + told.keys).size == count
        val signature = body.optString("versionSignature").ifEmpty { null }
        if (!whole && signature != null) return no("parts-due")
        if (whole && upload.signature == null && signature == null) return no("signature-due")
        upload.hashes += told
        upload.signature = upload.signature ?: signature
        val size = upload.body.getString("ciphertextSize").toLong()
        val part = (8L shl 20) + 16
        return ok(JSONObject().put("upload", JSONObject().put("id", id).put("expiresAt", uploadExpiresAt().toString())).put("urlExpiresAt", uploadExpiresAt().toString())
            .put("uploadExpiresAt", uploadExpiresAt().toString()).put("signed", upload.signature != null).put("parts", JSONArray(told.map { (number, hash) ->
                JSONObject().put("partNumber", number).put("length", if (number == count) size - (count - 1) * part else part).put("url", "$origin/store/parts/$id/$number")
                    .put("headers", JSONArray().put(JSONObject().put("name", "x-amz-checksum-sha256").put("value", storeHash(hash))))
            })))
    }
    private val uploads = HashMap<String, Upload>()
    /* Uploads that completed (to their node) or were aborted: the server keeps their rows, and answers by them. */
    private val completedUploads = HashMap<String, String>()
    private val abortedUploads = HashSet<String>()
    /* The records completions brought along, taken or not; and whether the server leaves the one there (someone else's file). */
    val completedNames = java.util.concurrent.CopyOnWriteArrayList<JSONObject>()
    @Volatile var keepsNames = false
    /* What every rename is refused with, when set. */
    @Volatile var refusesRenames: Pair<Int, JSONObject>? = null
    /* What the server's worker does by itself: every upload that is signed and whole becomes a file. Returns how many did. */
    fun finishSigned(): Int = synchronized(lock) {
        uploads.filter { (_, upload) -> upload.signature != null && upload.parts.size == upload.body.getInt("chunkCount") }.keys.toList()
            .onEach { route("POST", "drive/uploads/$it/complete", emptyMap(), JSONObject(), null) }.size
    }
    /* Every upload is forgotten, finished ones too, as the server does in time, and `node` is deleted for good. */
    fun forgetUploads(node: String? = null) = synchronized(lock) {
        uploads.clear(); completedUploads.clear(); abortedUploads.clear()
        node?.let(nodes::remove)
        Unit
    }
    /* When begin says an upload expires (packages/drive/src/protocol.ts UPLOAD_TTL_HOURS). */
    @Volatile var uploadExpiresAt: () -> java.time.Instant = { java.time.Instant.now().plusSeconds(24 * 3600) }
    private class Rotation(val ws: String, val target: Long, val applied: HashSet<String> = HashSet(), var finished: Boolean = false, var frozen: Boolean = false)
    private val rotations = HashMap<String, Rotation>()

    /*
     * A key change running from `nodeId` to `target`, as a manager's member list change leaves one in a family folder: its
     * top folder already re-keyed (applied), the rest for any member to walk.
     */
    fun startRun(nodeId: String, target: Long) = synchronized(lock) {
        rotations[nodeId] = Rotation(node(nodeId).workspaceId, target, hashSetOf(nodeId))
    }

    /*
     * Another device of the owner, walking the run from `runRoot`, re-keys `id` first, as its own batch would: a fresh key
     * wrapped under its parent's key (at the target below the run's top, as it is for the top), its name sealed again
     * under it and signed by the owner, as its version is. Its children stay where they were, under its key before. By a `member` who doesn't
     * manage the family, the name it replaced is kept beside the key before.
     */
    fun rekeyedElsewhere(runRoot: String, id: String, member: Boolean = false) = synchronized(lock) {
        val rotation = rotations.getValue(runRoot)
        val node = node(id)
        val ws = node.workspaceId
        val old = keyOf(id)
        previousKeys[id to node.keyEpoch] = old
        if (node.previous == null) node.previous = Triple(node.keyEnvelope, node.keyEpoch, node.parentKeyEpoch)
        if (member) node.json().let { now ->
            node.nameBefore = JSONObject().also { for (key in listOf("metadataVersion", "metadataEnvelope", "metadataSigner", "metadataSignature", "metadataRekey")) it.put(key, now.opt(key) ?: JSONObject.NULL) }
        }
        val fresh = randomBytes(32u)
        val parentEpoch = if (id == runRoot) node.parentKeyEpoch else rotation.target
        val metadata = metadataOpen(MetadataContext(ws, id, node.metadataVersion.toULong()), old, base64urlDecode(node.metadataEnvelope))
        val sealed = metadataSeal(MetadataContext(ws, id, node.metadataVersion.toULong()), fresh, metadata)
        node.version?.let {
            val content = versionRekey(VersionContext(ws, id, it.id, it.objectId), it.suite, old, fresh, base64urlDecode(it.contentKeyEnvelope))
            it.contentKeyEnvelope = base64urlEncode(content)
            it.signature = base64urlEncode(versionSign(owners.getValue(ws).keys.signingSeed, VersionStatement(ws, id, it.id, it.objectId, it.suite), content))
            it.signer = owners.getValue(ws).id
            it.rekey = null
        }
        node.keyEnvelope = base64urlEncode(nodeWrap(NodeKeyContext(ws, id, node.parentId ?: ws, parentEpoch.toULong(), rotation.target.toULong()),
            node.parentId?.let { keyAt(it, parentEpoch) } ?: workspaceKeys.getValue(ws), fresh))
        node.parentKeyEpoch = parentEpoch
        node.keyEpoch = rotation.target
        node.metadataEnvelope = base64urlEncode(sealed)
        node.signature = base64urlEncode(metadataSign(owners.getValue(ws).keys.signingSeed,
            MetadataStatement(ws, id, if (node.kind == "folder") NodeKind.FOLDER else NodeKind.FILE, node.metadataVersion.toULong()), sealed))
        node.signer = owners.getValue(ws).id
        node.metadataRekey = null
        bump(node)
        rotation.applied.add(id)
    }

    /* Another device walks the run from `runRoot` to its end: what isn't at its target yet, parents first, then the run is over. */
    fun finishedElsewhere(runRoot: String) = synchronized(lock) {
        val rotation = rotations.getValue(runRoot)
        val queue = ArrayDeque(listOf(node(runRoot)))
        while (queue.isNotEmpty()) {
            val next = queue.removeFirst()
            if (next.keyEpoch < rotation.target) rekeyedElsewhere(runRoot, next.id)
            queue.addAll(children(next.id))
        }
        rotation.finished = true
    }

    /* The item's change number each share and link named, in order: null for one that named none; and the links made, as sent. */
    val grantsNamed: MutableList<Int?> = java.util.concurrent.CopyOnWriteArrayList()
    val linksMade = java.util.concurrent.CopyOnWriteArrayList<JSONObject>()

    /*
     * Whether a share or link is of the item as it is now, as packages/db's createShare and createLink ask; one taken moves
     * the item's change number itself. A number left out is taken, as from the apps up to 1.15.0.
     */
    private fun seen(node: Node, sent: JSONObject): Boolean {
        val named = if (sent.has("changeSeq")) sent.getInt("changeSeq") else null
        grantsNamed.add(named)
        if ((named != null && named != node.changeSeq) || sent.getLong("keyEpoch") != node.keyEpoch) return false
        bump(node)
        return true
    }

    /* The item's epoch each move and restore to the top folder named, in order: null for one that named none. */
    val wrapsNamed: MutableList<Long?> = java.util.concurrent.CopyOnWriteArrayList()

    /*
     * `node` under `parent` by the envelope sent, as packages/db's moveNode and restoreNode write it; false (`stale`) when an
     * epoch named isn't the current one. An item's epoch left out is taken, as from the apps up to 1.15.0.
     */
    private fun rewrap(node: Node, parent: Node, sent: JSONObject): Boolean {
        val named = if (sent.has("keyEpoch")) sent.getLong("keyEpoch") else null
        wrapsNamed.add(named)
        if ((named != null && named != node.keyEpoch) || sent.getLong("parentKeyEpoch") != parent.keyEpoch) return false
        val seen = asSeen(node, sent) ?: return false
        shelf?.keepKey(node, userId, owner = true, seen = seen, sameKey = sent.optBoolean("sameKey"), above = above(node))
        node.parentId = parent.id
        node.parentKeyEpoch = parent.keyEpoch
        node.keyEnvelope = sent.getString("keyEnvelope")
        return true
    }

    /* Runs as a rotation send arrives, before anything of it is applied (another device's batch landing first). */
    @Volatile var beforeRotationSend: ((ids: List<String>) -> Unit)? = null

    /* Answered `stale` in every batch, with nothing about it changed. */
    @Volatile var refuses: Set<String> = emptySet()
    /* Taken only from a newer version of the app (`unsupported`), and for how many more sends. */
    val untaken = java.util.concurrent.ConcurrentHashMap<String, Int>()

    /* Whether the run from `nodeId` is still running (route 25 names it). */
    fun running(nodeId: String): Boolean = synchronized(lock) { rotations[nodeId]?.finished == false }

    /* The target of the run from `nodeId`, started by a client (POST .../rotation), or null. */
    fun rotationTarget(nodeId: String): Long? = synchronized(lock) { rotations[nodeId]?.target }

    /* The nodes a run re-keyed so far. */
    fun appliedIn(nodeId: String): Set<String> = synchronized(lock) { rotations[nodeId]?.applied?.toSet().orEmpty() }

    private fun answer(exchange: HttpExchange) {
        val method = exchange.requestMethod
        val path = exchange.requestURI.rawPath
        val query = (exchange.requestURI.rawQuery ?: "").split("&").filter { it.contains("=") }
            .associate { it.substringBefore("=") to URLDecoder.decode(it.substringAfter("="), "UTF-8") }
        val raw = exchange.requestBody.readBytes()
        synchronized(requests) { requests.add("$method $path") }
        clients.add("$method $path" to exchange.requestHeaders.getFirst("HushOS-Client"))
        groupWrites.add("$method $path" to exchange.requestHeaders.getFirst("HushOS-Group-Write"))
        try {
            if (path.startsWith("/store/")) return store(exchange, method, path, raw)
            val body = if (raw.isEmpty()) JSONObject() else runCatching { JSONObject(String(raw)) }.getOrDefault(JSONObject())
            val public = path.startsWith("/api/drive/links/")
            val cookie = exchange.requestHeaders.getFirst("Cookie")
            // The version is looked at before the session, as the server does (`client` in shared.server.ts).
            val drive = path.startsWith("/api/drive/")
            if (drive && tooOld) return send(exchange, 426, JSONObject().put("message", "Update HushOS to keep using it. On Android 10, use HushOS in your browser instead.").put("code", "unsupported"))
            if (!public && cookie != "hushos-session=$token" && renewed.none { cookie == "hushos-session=$it" }) return send(exchange, 401, if (drive) JSONObject().put("message", "Sign in to open Drive.").put("code", "forbidden") else JSONObject().put("message", "Sign in"))
            val reply = route(method, path.removePrefix("/api"), query, body, exchange.requestHeaders.getFirst(LINK_TOKEN_HEADER))
            if (dropReply?.invoke(method, path.removePrefix("/api/")) == true) { exchange.close(); return }
            falseReply?.invoke(method, path.removePrefix("/api/"))?.let { return send(exchange, it.first, it.second) }
            pageReply?.invoke(method, path.removePrefix("/api/"))?.let { return sendBytes(exchange, it, "text/html", "<html>Sign in to the Wi-Fi</html>".toByteArray()) }
            if (reply == null) {
                unknown.add("$method $path")
                send(exchange, 404, JSONObject().put("message", "No such route here: $method $path"))
            } else send(exchange, reply.first, reply.second)
        } catch (error: Throwable) {
            // Not an I/O error: the connection went while this answered. A test can end once the app has read the status, and
            // stop the server before the body is written. Nor an interrupt: the server was stopped while a test held the answer back.
            if (error !is java.io.IOException && error !is InterruptedException) unknown.add("$method $path threw $error")
            failed(error)
            send(exchange, 500, JSONObject().put("message", error.toString()))
        }
    }

    private fun send(exchange: HttpExchange, status: Int, body: JSONObject, headers: Map<String, String> = emptyMap()) {
        for ((k, v) in headers) exchange.responseHeaders.add(k, v)
        sendBytes(exchange, status, "application/json", body.toString().toByteArray())
    }

    private fun sendBytes(exchange: HttpExchange, status: Int, type: String, bytes: ByteArray) {
        exchange.responseHeaders.add("Content-Type", type)
        exchange.sendResponseHeaders(status, bytes.size.toLong())
        exchange.responseBody.use { it.write(bytes) }
    }

    private fun store(exchange: HttpExchange, method: String, path: String, raw: ByteArray) {
        storeStatus?.invoke(method, path)?.let { status -> exchange.sendResponseHeaders(status, -1); exchange.close(); return }
        val parts = path.removePrefix("/store/").split("/")
        when {
            method == "PUT" && parts[0] == "parts" -> {
                // A part on its way as its upload was given up comes to a store that no longer has it.
                val upload = uploads[parts[1]] ?: run { exchange.sendResponseHeaders(404, -1); exchange.close(); return }
                // In suite 4 the store takes the very bytes the server was told of, by the header it was given.
                upload.hashes[parts[2].toInt()]?.let { hash ->
                    val own = base64urlEncode(java.security.MessageDigest.getInstance("SHA-256").digest(raw))
                    if (own != hash || exchange.requestHeaders.getFirst("x-amz-checksum-sha256") != storeHash(hash)) { exchange.sendResponseHeaders(400, -1); exchange.close(); return }
                }
                upload.parts[parts[2].toInt()] = raw
                exchange.responseHeaders.add("ETag", "\"part-${parts[2]}\"")
                exchange.sendResponseHeaders(200, -1)
                exchange.close()
            }
            method == "GET" && parts[0] == "objects" -> {
                val bytes = objects.getValue(parts[1])
                val (start, end) = exchange.requestHeaders.getFirst("Range")!!.removePrefix("bytes=").split("-").map { it.toInt() }
                val slice = bytes.copyOfRange(start, minOf(end + 1, bytes.size)).let { storeSends?.invoke(it) ?: it }
                exchange.sendResponseHeaders(206, slice.size.toLong())
                exchange.responseBody.use { it.write(slice) }
            }
            else -> { unknown.add("$method $path"); exchange.sendResponseHeaders(404, -1); exchange.close() }
        }
    }

    private fun ok(json: JSONObject) = 200 to json
    private fun conflict(message: String) = 409 to JSONObject().put("message", message).put("code", "conflict")
    /* At most this many children a page of a listing (null: all at once); the cursor is where the next page starts. */
    @Volatile var childrenPage: Int? = null
    /* The folders above are the server's to say to the account that owns them; a share's reader sees none above its root. */
    private fun listing(folder: Node, after: String?): JSONObject {
        val all = children(folder.id).filter { it.trashedAt == null }
        val from = after?.toInt() ?: 0
        val page = childrenPage?.let { all.drop(from).take(it) } ?: all
        val above = if (folder.workspaceId == workspace) above(folder).reversed().map { it.json() } else emptyList<JSONObject>()
        return JSONObject().put("folder", folder.json()).put("ancestors", JSONArray(above)).put("children", JSONArray(page.map { it.json() }))
            .put("nextCursor", if (from + page.size < all.size) (from + page.size).toString() else JSONObject.NULL)
    }

    /* `id`'s metadata envelope replaced by bytes no key opens, as an editor who may write it there can leave it. */
    fun damage(id: String) = synchronized(lock) { node(id).metadataEnvelope = base64urlEncode(randomBytes(96u)); bump(node(id)) }
    private fun objectUrl(objectId: String) = "$origin/store/objects/$objectId"
    /* Any of a file's versions still here, the earlier ones too. */
    private fun versionById(id: String): Pair<Node, Version>? = nodes.values.firstNotNullOfOrNull { n -> n.versions.find { it.id == id }?.let { n to it } }
    private fun bump(node: Node) { node.changeSeq = changeSeq++ }

    /* Keeps what others' moves and renames replace, as the server does (KeptShelf.kt), from when it is set. */
    @Volatile var shelf: KeptShelf? = null
    /* What other members' batches of key changes replaced: kept, served and dropped as the server does, once a test sets it. */
    @Volatile var replaced: ReplacedShelf? = null
    /* Files' past keys: carried by key changes and served as the server does, once a test sets it; without it the server has none. */
    @Volatile var past: PastShelf? = null
    private val unserved get() = 501 to JSONObject().put("code", "unsupported").put("message", "Not supported.")
    /* Whether the server has the route that makes an earlier version a new one, what it was sent, and the answer of its first uses. */
    @Volatile var restoresAsNew = true
    val restores = java.util.concurrent.CopyOnWriteArrayList<JSONObject>()
    val restoreRefusals = java.util.concurrent.ConcurrentLinkedQueue<Pair<String, String>>()
    /* A version's row in a file's list. */
    private fun listed(node: Node, version: Version) = version.json().put("status", "ready").put("current", version.id == node.version?.id).put("createdAt", "2026-10-01T00:00:00Z")
        .apply { if (version.unopened) put("unopened", true) }
        .also { row -> mayDelete[version.id]?.let { may -> row.put("mayDelete", may) } }
    /* The items of the key changes started to put something of it back, in order. */
    val repairs = java.util.concurrent.CopyOnWriteArrayList<String>()
    /* The answer to any batch that puts something of it back, instead of taking it, and how often it was given. */
    @Volatile var refusesBack: String? = null
    val refusedBack = java.util.concurrent.atomic.AtomicInteger()
    /* Whether the account may look at and set aside items (the drive's owner, or a manager of the family). */
    @Volatile var holds: (ws: String) -> Boolean = { true }
    private fun notHolder() = 403 to JSONObject().put("code", "forbidden").put("message", "Only the owner can do this.")
    /* The items each look asked for, and what each request to set aside named, in order. */
    val looks = java.util.concurrent.CopyOnWriteArrayList<List<String>>()
    val freezes = java.util.concurrent.CopyOnWriteArrayList<List<String>>()
    /* What every item to be set aside is answered, with nothing set aside. */
    @Volatile var freezeAnswer: String? = null
    /* Whether each key change was started for an item set aside, by item, in order. */
    val starts = java.util.concurrent.CopyOnWriteArrayList<Pair<String, Boolean>>()
    private fun inFrozen(node: Node, but: String? = null) = (listOf(node) + above(node)).any { it.frozen && it.id != but }
    /* An item as a key change's work has it. */
    private fun work(node: Node, past: JSONObject? = this.past?.history(node)) = node.json().put("versions", JSONArray((listOfNotNull(node.version) +
        node.versions.filter { v -> past?.getJSONArray("unnamed")?.let { ids -> (0 until ids.length()).any { ids.getString(it) == v.id } } == true }).map { v ->
        JSONObject().put("id", v.id).put("objectId", v.objectId).put("contentSuite", v.suite.toInt()).put("contentKeyEnvelope", v.contentKeyEnvelope)
            .put("plaintextSize", JSONObject.NULL).put("signer", JSONObject().put("id", v.signer)).put("signature", v.signature)
            .apply { if (v.unopened) put("unopened", true) }
    })).put("shares", JSONArray(rotationShares[node.id].orEmpty())).put("links", JSONArray(rotationLinks[node.id].orEmpty()))
        .apply { node.nameBefore?.let { put("nameBefore", it) }; past?.let { put("history", it) } }

    /* Sets an item of a running change aside, as packages/db's freezeNodeIn: what it had before a batch gave it a key goes back. */
    private fun freeze(root: String, rotation: Rotation, id: String, seen: Int): Pair<String, Int?> {
        val node = nodes[id]?.takeIf { each -> each.id == root || above(each).any { it.id == root } } ?: return "not-found" to null
        if (node.parentId == null) return "forbidden" to null
        if (node.changeSeq != seen) return "stale" to null
        if (id != root && node(node.parentId!!).keyEpoch < rotation.target) return "parent-not-ready" to null
        if (above(node).any { it.frozen }) return "stale" to null
        if (id == root) rotation.frozen = false
        if (node.frozen) return "ok" to seen
        node.previous?.let { (envelope, epoch, under) ->
            shelf!!.keepSteps(above(node) + node)
            node.keyEnvelope = envelope; node.keyEpoch = epoch; node.parentKeyEpoch = under
            node.previous = null
            // With the name it had, where the batch replaced that too.
            node.nameBefore?.takeIf { it.getLong("metadataVersion") == node.metadataVersion }?.let {
                node.metadataEnvelope = it.getString("metadataEnvelope")
                node.signature = it.optString("metadataSignature"); node.signer = it.getJSONObject("metadataSigner").getString("id")
                node.metadataRekey = it.optJSONObject("metadataRekey")
            }
            node.nameBefore = null
        }
        shelf!!.keepFrozen(node, above(node))
        node.frozen = true
        bump(node)
        return "ok" to node.changeSeq
    }
    /* The last change number given out, as the feed says it. */
    val head: Int get() = synchronized(lock) { changeSeq - 1 }
    /* A change by someone else's device, numbered as any. */
    fun write(change: () -> Node) = synchronized(lock) { bump(change()) }
    fun put(node: Node) = synchronized(lock) { nodes[node.id] = node; bump(node) }
    fun foldersAbove(node: Node): List<Node> = synchronized(lock) { above(node) }
    /* Whether a move, restore or rename names the item's change number: null (`stale`) for another, false for none. */
    private fun asSeen(node: Node, sent: JSONObject): Boolean? = if (!sent.has("changeSeq")) false else true.takeIf { sent.getInt("changeSeq") == node.changeSeq }
    /* The folders above `node`, its parent first. */
    private fun above(node: Node): List<Node> = generateSequence(node.parentId?.let { nodes[it] }) { it.parentId?.let { id -> nodes[id] } }.toList()

    /* The folders a create-folders body names, made as the route makes them. */
    private fun makeFolders(body: JSONObject): List<Node> = (0 until body.getJSONArray("folders").length()).map { i ->
        val f = body.getJSONArray("folders").getJSONObject(i)
        Node(f.getString("id"), body.getString("workspaceId"), f.getString("parentId"), "folder", f.getLong("keyEpoch"), f.getLong("parentKeyEpoch"),
            f.getString("keyEnvelope"), 1L, f.getString("metadataEnvelope"), userId, f.getString("metadataSignature"), changeSeq = changeSeq++)
            .also { nodes[it.id] = it }
    }

    /* A create-folders request the server takes up later (its answer already lost): the folders appear now. */
    fun createFoldersLate(body: JSONObject) { synchronized(lock) { makeFolders(body) } }

    /* Who may open a folder, as this server has it, for uploads in batches; a server from before them answers 501. */
    val audiences = java.util.concurrent.ConcurrentHashMap<String, List<String>>()
    @Volatile var batches = true
    /* What it says of one file of a batch instead, by its version's id as it begins and its upload's as it is completed. */
    @Volatile var refusesInBatch: (id: String) -> String? = { null }
    /* The uploads begun in a batch: only a batch completes them. */
    private val batched = HashSet<String>()
    /* Those it still has, begun and not finished or let go of. */
    /* What the files hold: a few large videos would not fit in the tests' memory. */
    fun forgetBytes() = synchronized(lock) { objects.clear() }
    val uploadsHeld: Set<String> get() = synchronized(lock) { uploads.keys.toSet() }

    /* As packages/drive/src/server.ts (beginUploads, completeUploads): each file as if it came alone, held to who it names. */
    private fun uploadBatch(step: String, body: JSONObject, linkToken: String?): Pair<Int, JSONObject> {
        if (!batches) return 501 to JSONObject().put("code", "unsupported").put("message", "This server can’t do that yet.")
        val begins = step == "begin-batch"
        val asked = body.getJSONArray(if (begins) "files" else "uploads").let { all -> (0 until all.length()).map { all.getJSONObject(it) } }
        if (asked.isEmpty() || asked.size > 50) return 400 to JSONObject().put("code", "invalid").put("message", "Send between 1 and 50 files at a time.")
        fun opens(folder: String, audience: String) = com.hushos.core.uploadAudienceDigest(audiences[folder].orEmpty()) == audience
        val results = asked.map { file ->
            val id = file.getString(if (begins) "versionId" else "id")
            fun refused(code: String, data: JSONObject = JSONObject()) = JSONObject().put("id", id).put("status", "refused").put("code", code).put("message", "No.").put("data", data)
            refusesInBatch(id)?.let { return@map refused(it) }
            val folder = nodes[if (begins) body.getString("parentId") else uploads[id]?.body?.getJSONObject("node")?.getString("parentId").orEmpty()]
            val trashed = folder?.let { listOf(it) + above(it) }.orEmpty().any { it.trashedAt != null }
            var again = false
            val (status, answer) = if (begins) {
                if (folder == null) return 404 to JSONObject().put("code", "not-found").put("message", "This item no longer exists.")
                if (trashed) return@map refused("trashed")
                // Whoever asks by now: one that was begun before is named all the same.
                val before = uploads.entries.firstOrNull { it.value.body.getString("versionId") == id }?.key
                if (before != null) ok(JSONObject().put("upload", JSONObject().put("id", before)).put("parts", JSONArray()))
                else if (!opens(folder.id, body.getString("audience"))) return@map refused("audience-changed", JSONObject().put("audience", JSONArray(audiences[folder.id].orEmpty())))
                else route("POST", "drive/uploads", emptyMap(), JSONObject(file.toString()).put("workspaceId", body.getString("workspaceId"))
                    .put("node", JSONObject(file.getJSONObject("node").toString()).put("parentId", folder.id)), linkToken)!!
                    .also { (status, begun) -> if (status == 200) batched += begun.getJSONObject("upload").getString("id") }
            } else {
                val upload = uploads[id]
                if (upload != null) {
                    val kept = JSONObject().put("keptUntil", "2099-01-01T00:00:00Z")
                    if (folder == null) { uploads.remove(id); return@map refused("not-found") }
                    if (upload.parts.size != file.getJSONArray("parts").length()) return@map refused("invalid")
                    if (trashed) return@map refused("parent-trashed", kept)
                    if (folder.keyEpoch != upload.body.getJSONObject("node").getLong("parentKeyEpoch")) {
                        forNewKeys += id
                        return@map refused("conflict", kept.put("conflicted", true))
                    }
                    if (!opens(folder.id, file.getString("audience"))) return@map refused("audience-changed", kept.put("audience", JSONArray(audiences[folder.id].orEmpty())))
                }
                batched -= id
                again = id in completedUploads
                route("POST", "drive/uploads/$id/complete", emptyMap(), file, linkToken)!!
            }
            if (status != 200) return@map refused(answer.optString("code").ifEmpty { "not-found" })
            if (begins) answer.getJSONObject("upload").put("status", "open").put("versionId", id).put("nodeId", file.getJSONObject("node").getString("id")).put("chunkCount", file.getLong("chunkCount"))
            answer.put("id", id).put("status", if (begins) "begun" else "completed").also { if (!begins) it.put("published", !again) }
        }
        return ok(JSONObject().put("results", JSONArray(results)))
    }

    /* The uploads whose folder changed its keys since they were begun: they take new ones, and nothing else. */
    private val forNewKeys = HashSet<String>()

    /* As packages/db attachUpload has it for a new file: the same version and object under a node of a new id, signed over that. */
    private fun attachBatch(body: JSONObject): Pair<Int, JSONObject> {
        val asked = body.getJSONArray("uploads").let { all -> (0 until all.length()).map(all::getJSONObject) }
        if (asked.isEmpty() || asked.size > 50) return 400 to JSONObject().put("code", "invalid").put("message", "Send between 1 and 50 files at a time.")
        return ok(JSONObject().put("results", JSONArray(asked.map { one ->
            val id = one.getString("id")
            fun refused(code: String) = JSONObject().put("id", id).put("status", "refused").put("code", code).put("message", "No.").put("data", JSONObject())
            val again = id in completedUploads
            fun completed(node: Node) = JSONObject().put("id", id).put("status", "completed").put("published", !again).put("node", node.json())
            refusesInBatch(id)?.let { return@map refused(it) }
            completedUploads[id]?.let { return@map completed(node(it)) }
            val upload = uploads[id] ?: return@map refused("not-found")
            if (id !in forNewKeys) return@map refused("conflict")
            val attach = one.getJSONObject("attach")
            val wire = attach.getJSONObject("node")
            val folder = nodes[wire.getString("parentId")] ?: return@map refused("not-found")
            if ((listOf(folder) + above(folder)).any { it.trashedAt != null }) return@map refused("parent-trashed")
            if (folder.keyEpoch != wire.getLong("parentKeyEpoch")) return@map refused("stale")
            if (com.hushos.core.uploadAudienceDigest(audiences[folder.id].orEmpty()) != one.getString("audience")) return@map refused("audience-changed")
            val nodeId = wire.getString("id")
            if (attach.getString("mode") != "sibling" || nodeId in nodes || nodeId == upload.body.getJSONObject("node").getString("id")) return@map refused("conflict")
            val signer = com.hushos.core.signingPublicKey(me.keys.signingSeed)
            val version = com.hushos.core.VersionStatement(upload.ws, nodeId, upload.body.getString("versionId"), upload.body.getString("objectId"), upload.body.getInt("contentSuite").toUInt())
            if (!com.hushos.core.versionVerify(signer, version, base64urlDecode(attach.getString("contentKeyEnvelope")), base64urlDecode(attach.getString("versionSignature"))) ||
                !com.hushos.core.metadataVerify(signer, MetadataStatement(upload.ws, nodeId, NodeKind.FILE, 1uL), base64urlDecode(wire.getString("metadataEnvelope")), base64urlDecode(wire.getString("metadataSignature"))))
                return@map refused("bad-signature")
            for (field in listOf("contentKeyEnvelope", "versionSignature")) upload.body.put(field, attach.getString(field))
            // One that names no key leaves none on the version, whatever its begin said.
            upload.body.remove("keyId")
            if (attach.has("keyId")) upload.body.put("keyId", attach.getString("keyId"))
            upload.body.put("node", JSONObject(wire.toString()).put("existing", false))
            batched -= id
            val parts = JSONArray((1..upload.parts.size).map { JSONObject().put("partNumber", it) })
            val (status, answer) = route("POST", "drive/uploads/$id/complete", emptyMap(), JSONObject().put("parts", parts), null)!!
            if (status == 200) completed(node(completedUploads.getValue(id))) else refused(answer.optString("code").ifEmpty { "not-found" })
        })))
    }

    private fun route(method: String, path: String, query: Map<String, String>, body: JSONObject, linkToken: String?): Pair<Int, JSONObject>? {
        val segments = path.trim('/').split("/")
        extraRoutes?.invoke(method, segments, query, body)?.let { return it }
        fun at(vararg pattern: String) = segments.size == pattern.size && pattern.indices.all { pattern[it] == "*" || pattern[it] == segments[it] }
        val get = method == "GET"
        val post = method == "POST"
        return when {
            // An account in no family (route 2), as the Files app's provider asks on every poll; FamilyFixture serves its own.
            get && at("groups") -> ok(JSONObject().put("groups", JSONArray()))
            // A server with Photos switched off.
            get && at("drive", "capabilities") -> ok(JSONObject().apply { contentSuites?.let { put("contentSuites", JSONArray(it)) } })
            get && at("capabilities") -> ok(JSONObject())
            // The account's own routes (Auth.call).
            get && at("auth", "identity") -> ok(JSONObject().put("identity", Auth.json(me.envelope)))
            get && at("auth", "identity", "history") -> ok(JSONObject().put("identities", JSONArray(myEarlier.map { Auth.json(it) })))
            get && at("auth", "settings") -> {
                if (failSettingsOnceWorkListed && workListed) return 500 to JSONObject().put("message", "Settings are unavailable")
                if (failSettingsReads) return 503 to JSONObject().put("message", "Drive is temporarily unavailable. Please try again.")
                settingsReadAnswer?.let { return it }
                settingsGets.incrementAndGet()
                val answer = settingsJson()
                onNextSettingsGet?.let { hook -> onNextSettingsGet = null; hook() }
                ok(answer)
            }
            method == "PUT" && at("auth", "settings-key") -> {
                if (settingsKey != null) return conflict("A settings key is already stored")
                settingsKey = JSONObject().put("nonce", body.getString("nonce")).put("ciphertext", body.getString("ciphertext"))
                ok(JSONObject())
            }
            method == "PUT" && at("auth", "settings") -> {
                settingsPuts.incrementAndGet()
                if (body.getLong("expectedVersion") != settingsVersion) return conflict("Settings changed since you read them")
                settingsVersion++
                settingsDocument = JSONObject().put("version", body.getInt("version")).put("settingsVersion", settingsVersion)
                    .put("nonce", body.getString("nonce")).put("ciphertext", body.getString("ciphertext"))
                onSettingsPut?.invoke()
                if (loseNextSettingsAnswer) { loseNextSettingsAnswer = false; return 500 to JSONObject().put("message", "The answer was lost") }
                ok(JSONObject().put("settingsVersion", settingsVersion))
            }
            post && at("auth", "contacts", "lookup") -> {
                lookups++
                if (failLookups) return 500 to JSONObject().put("message", "Lookups are down")
                others[body.getString("email").lowercase()]?.let { (person, name) ->
                    return ok(JSONObject().put("contact", person.served.toJson().put("userId", person.id).put("name", name).put("email", body.getString("email"))))
                }
                if (!body.getString("email").equals("grace@example.org", ignoreCase = true)) return 404 to JSONObject().put("message", "No HushOS account uses that email.")
                ok(JSONObject().put("contact", grace.served.toJson().put("userId", grace.id).put("name", "Grace Hopper").put("email", "grace@example.org")))
            }
            get && at("auth", "contacts", "*", "succession") -> ok(JSONObject().put("links", succession))
            // The plain route, or a cleaned photo's, held to the version in its path: refused once another is current.
            post && (at("drive", "nodes", "*", "shares") || at("drive", "nodes", "*", "versions", "*", "shares")) -> {
                beforeShare?.invoke(body)?.let { return it }
                if (segments.size == 6 && node(segments[2]).version?.id != segments[4])
                    return 409 to JSONObject().put("code", "stale").put("message", "This file changed.").put("data", JSONObject().put("versionMoved", true))
                if (!seen(node(segments[2]), body)) return 409 to JSONObject().put("code", "stale").put("message", "This item changed since you last saw it.")
                // One live share per person and item, as the server keeps them: a new role replaces it under the same id.
                val before = liveShares.firstOrNull { it.first == segments[2] && it.second.getJSONObject("grantee").getString("id").equals(body.getString("granteeUserId"), ignoreCase = true) }
                val share = JSONObject().put("id", before?.second?.getString("id") ?: UUID.randomUUID().toString()).put("role", body.getString("role")).put("keyEpoch", body.getLong("keyEpoch"))
                    .put("createdAt", "2026-10-30T00:00:00Z").put("suite", 4)
                    .put("grantee", JSONObject().put("id", body.getString("granteeUserId")).put("name", "Grace Hopper").put("email", "grace@example.org"))
                sharesMade.add(share)
                sharesSent.add(body)
                sharesNow[share.getString("id")] = body.getString("shareEnvelope") to body.getLong("keyEpoch")
                before?.let { liveShares.remove(it) }
                liveShares.add(segments[2] to JSONObject(share.toString()).put("record", body.optJSONObject("record") ?: JSONObject.NULL))
                ok(JSONObject().put("share", share).put("changeSeq", node(segments[2]).changeSeq))
            }
            post && at("drive", "nodes", "*", "links") -> {
                if (!seen(node(segments[2]), body)) return 409 to JSONObject().put("code", "stale").put("message", "This item changed since you last saw it.")
                linksMade.add(body)
                linksNow[body.getString("linkId")] = body.getString("secretEnvelope") to body.getLong("keyEpoch")
                ok(JSONObject().put("link", JSONObject().put("id", body.getString("linkId")).put("keyEpoch", body.getLong("keyEpoch")).put("secretEnvelope", body.getString("secretEnvelope"))
                    .put("hasPassword", body.getBoolean("hasPassword")).put("expiresAt", JSONObject.NULL).put("useCount", 0).put("createdAt", "2026-12-01T10:00:00Z").put("kdfVersion", 1)).put("changeSeq", node(segments[2]).changeSeq))
            }
            get && at("drive", "nodes", "*", "shares") -> ok(JSONObject().put("shares", JSONArray(liveShares.filter { it.first == segments[2] }.map { it.second })))
            // A cleaned copy nobody was given (docs/editing-design.md): only while that version is its one version, it is where and as it was made, and nobody has it.
            method == "DELETE" && at("drive", "nodes", "*", "while-only", "*") -> {
                val node = nodes[segments[2]] ?: return 404 to JSONObject().put("code", "not-found").put("message", "This item no longer exists.")
                if (!body.has("parentId") || !body.has("metadataVersion")) 400 to JSONObject().put("code", "invalid").put("message", "Name the folder and the metadata version it was made with.")
                else if (node.version?.id != segments[4] || liveShares.any { it.first == node.id } || node.parentId != body.getString("parentId") || node.metadataVersion != body.getLong("metadataVersion")) 409 to JSONObject().put("code", "stale").put("message", "This file changed.")
                else { purgeAs(node.id); ok(JSONObject().put("removed", "deleted")) }
            }
            method == "DELETE" && at("drive", "shares", "*") -> {
                // Ended already by someone who may end it: said so; an id never made is not found.
                if (liveShares.removeIf { it.second.getString("id") == segments[2] }) ok(JSONObject())
                else 404 to JSONObject().put("code", if (sharesMade.any { it.getString("id") == segments[2] }) "ended" else "not-found").put("message", "Not found")
            }
            get && at("drive", "workspaces", "*", "trash") -> ok(JSONObject().put("items", JSONArray(nodes.values.filter { it.trashedAt != null && (it.workspaceId == segments[2] || it.workspaceId == trashAlsoLists) }.map { node ->
                JSONObject().put("node", node.json()).put("ancestors", JSONArray((above(node).reversed() + listOfNotNull(trashAlsoAbove[node.id]?.let(::node))).map { it.json() }))
                    .put("parentTrashed", above(node).any { it.trashedAt != null }).also { row -> mayDelete[node.id]?.let { row.put("mayDelete", it) } }
            })).put("nextCursor", JSONObject.NULL))

            get && at("drive", "workspace") -> ok(JSONObject().put("workspaceId", workspace).put("changeSeq", changeSeq).put("grant", grant).put("root", node(root).json())
                .put("rotation", rotations.entries.firstOrNull { it.value.ws == workspace && !it.value.finished }
                    ?.let { JSONObject().put("id", it.key).put("nodeId", it.key).put("targetEpoch", it.value.target) } ?: JSONObject.NULL))
            // The feed is state, not a log: each node changed since the cursor once, as it is now.
            get && at("drive", "workspaces", "*", "changes") -> {
                // A client paging the feed in a loop fails here rather than hanging the test.
                if (++changesServed > 500) return 500 to JSONObject().put("message", "Too many feed requests")
                if (changePagesLeft == 0) return 500 to JSONObject().put("message", "The connection dropped")
                changePagesLeft?.let { changePagesLeft = it - 1 }
                val since = query.getValue("since").toInt()
                val limit = minOf(query.getValue("limit").toInt(), changesPage ?: Int.MAX_VALUE)
                val changed = (nodes.values.filter { it.workspaceId == segments[2] && it.id !in missedByFeed }
                    .map { it.changeSeq to JSONObject().put("kind", "node").put("changeSeq", it.changeSeq).put("node", it.json()) } +
                    tombstones.filterValues { it.second == segments[2] }
                        .map { (id, at) -> at.first to JSONObject().put("kind", "tombstone").put("changeSeq", at.first).put("nodeId", id).put("parentId", JSONObject.NULL) })
                    .filter { it.first > since }.sortedBy { it.first }
                val page = changed.take(limit)
                val more = changed.size > page.size
                // Where the workspace stands: its last page ends there, one with more to come before it.
                val stands = maxOf(since, changed.lastOrNull()?.first ?: 0, if (shelf != null || replaced != null) head else 0)
                ok(JSONObject().put("changes", JSONArray(page.map { it.second }))
                    .put("nextCursor", if (more) page.last().first else stands).put("hasMore", more)
                    .put("head", stands).put("droppedThrough", minOf(tombstonesDroppedThrough, stands))
                    // As the server answers a cursor older than the newest tombstone it dropped; zero is starting over already.
                    .put("resync", since in 1 until tombstonesDroppedThrough)
                    .apply { shelf?.let { put("kept", !it.isEmpty) }; replaced?.let { put("replaced", !it.isEmpty) } })
            }
            // A server that keeps nothing has no such route (packages/drive answers 501 for a Drive route it doesn't define).
            get && at("drive", "workspaces", "*", "replaced") -> replaced?.let { ok(it.page(nodes::get, ::above)) }
                ?: (501 to JSONObject().put("code", "unsupported").put("message", "Not supported."))
            post && at("drive", "workspaces", "*", "replaced", "look") -> replaced?.let { kept ->
                ok(kept.page(nodes::get, ::above, body.getJSONArray("items").let { all -> (0 until all.length()).map(all::getString) }))
            } ?: (501 to JSONObject().put("code", "unsupported").put("message", "Not supported."))
            post && at("drive", "workspaces", "*", "replaced", "confirm") -> replaced?.let { ok(it.confirm(body, nodes::get)) }
            get && at("drive", "workspaces", "*", "kept") -> shelf?.let { ok(it.page(::node, ::above, query["after"], query["item"])) }
                ?: (501 to JSONObject().put("code", "unsupported").put("message", "Not supported."))
            post && at("drive", "workspaces", "*", "kept", "look") -> shelf?.let { kept ->
                val items = body.getJSONArray("items").let { all -> (0 until all.length()).map(all::getString) }
                looks.add(items)
                if (!holds(segments[2])) notHolder() else ok(kept.look(items.mapNotNull { nodes[it] }, ::node, ::above))
            } ?: (501 to JSONObject().put("code", "unsupported").put("message", "Not supported."))
            post && at("drive", "workspaces", "*", "kept", "confirm") -> shelf?.let { ok(it.confirm(body) { id -> nodes[id] }) }
            post && at("drive", "nodes", "*", "parent") -> {
                val node = node(segments[2])
                if (!rewrap(node, node(body.getString("parentId")), body)) return 409 to JSONObject().put("code", "stale").put("message", "This item changed.")
                bump(node)
                // As packages/db moveNode answers: the node's own columns, no current version joined.
                ok(JSONObject().put("node", node.json().put("currentVersion", JSONObject.NULL)))
            }
            // Asked in another workspace than the node's, there is no such node (packages/db trashNode).
            post && at("drive", "nodes", "*", "trash") ->
                if (nodes[segments[2]]?.workspaceId != body.getString("workspaceId")) 404 to JSONObject().put("code", "not-found").put("message", "This item no longer exists.")
                else if (node(segments[2]).trashedAt != null) 409 to JSONObject().put("code", "trashed").put("message", "This item is already in the trash.")
                else { trash(segments[2]); ok(JSONObject().put("node", node(segments[2]).json())) }
            method == "DELETE" && at("drive", "nodes", "*") -> {
                // Asked in another workspace than the node's, there is no such node (packages/db purgeNode).
                if (nodes[segments[2]]?.workspaceId != body.getString("workspaceId")) return 404 to JSONObject().put("code", "not-found").put("message", "This item no longer exists.")
                bury(segments[2])
                ok(JSONObject().put("purged", true))
            }
            post && at("drive", "workspaces", "*", "purge-batch") -> purgeMade(body)
            // The batch Undo: each id back where it was.
            post && at("drive", "workspaces", "*", "restore-batch") -> {
                val ids = body.getJSONArray("nodeIds")
                val results = JSONArray()
                for (i in 0 until ids.length()) {
                    val node = node(ids.getString(i))
                    node.trashedAt = null
                    bump(node)
                    results.put(JSONObject().put("id", node.id).put("status", "restored").put("changeSeq", node.changeSeq))
                }
                ok(JSONObject().put("results", results))
            }
            // Back where it was, or under the top folder re-wrapped while a folder above it is in the trash (packages/db restoreNode).
            post && at("drive", "nodes", "*", "restore") -> {
                val node = node(segments[2])
                if (rotatingRestores > 0) {
                    rotatingRestores--
                    return 409 to JSONObject().put("code", "rotating").put("message", "Keys are being rotated for this folder. Try again in a moment.")
                }
                if (above(node).any { it.trashedAt != null }) {
                    val to = body.optJSONObject("toRoot") ?: return 409 to JSONObject().put("code", "parent-trashed").put("message", "Its folder is in the trash.")
                    if (!rewrap(node, above(node).last(), to)) return 409 to JSONObject().put("code", "stale").put("message", "This item changed.")
                }
                node.trashedAt = null
                bump(node)
                // As packages/db restoreNode answers: the node's own columns, no current version joined.
                ok(JSONObject().put("node", node.json().put("currentVersion", JSONObject.NULL)))
            }
            get && at("drive", "nodes", "*", "children") -> {
                val folder = nodes[segments[2]]?.takeIf { it.workspaceId == query["workspaceId"] } ?: return 404 to JSONObject().put("code", "not-found").put("message", "This item no longer exists.")
                // Nothing under a trashed folder is listed (packages/db listChildren): 409 `trashed`.
                if (above(folder).any { it.trashedAt != null } || folder.trashedAt != null)
                    return 409 to JSONObject().put("code", "trashed").put("message", "This item is in the trash. Restore it first.")
                // A file has no listing: as one that isn't there.
                if (folder.kind != "folder") return 404 to JSONObject().put("code", "not-found").put("message", "This item no longer exists.")
                ok(listing(folder, query["after"]))
            }
            // As packages/db listVersions: 404 for a file that isn't there.
            get && at("drive", "nodes", "*", "versions") -> nodes[segments[2]]?.takeIf { it.kind == "file" && it.workspaceId == query["workspaceId"] }?.let { node ->
                ok(JSONObject().put("versions", JSONArray(node.versions.map { listed(node, it) })))
            } ?: (404 to JSONObject().put("code", "not-found").put("message", "This item no longer exists."))
            get && at("drive", "nodes", "*", "history") -> past?.let { past ->
                nodes[segments[2]]?.takeIf { it.kind == "file" && it.workspaceId == query["workspaceId"] }?.let { node ->
                    // As the page's versions are read, whatever comes right after it.
                    val changes = node.versionChanges
                    ok(past.page(node, query["after"], query["lists"] == "once") { listed(node, it) }
                        .apply { if (past.counts) put("versionChanges", if (past.whole) changes else JSONObject.NULL) })
                }
                    ?: (404 to JSONObject().put("code", "not-found").put("message", "This item no longer exists."))
            } ?: unserved
            // As packages/db discardHistory: all of them or none.
            method == "DELETE" && at("drive", "nodes", "*", "history", "beneath", "*") -> past?.let {
                val node = nodes[segments[2]] ?: return 404 to JSONObject().put("code", "not-found").put("message", "This item no longer exists.")
                val earlier = node.versions.filter { it.id != node.version?.id }
                if (node.version?.id != segments[5] || node.versionChanges != body.getInt("versionChanges") || body.has("versions") && body.getInt("versions") != earlier.size)
                    return 409 to JSONObject().put("code", "stale").put("message", "This file changed. Try again.")
                if (!holds(node.workspaceId) && earlier.any { it.signer != userId })
                    return 403 to JSONObject().put("code", "forbidden").put("message", "Only a family manager can delete versions other people saved.")
                node.versions.removeAll(earlier.toSet())
                ok(JSONObject().put("discarded", earlier.size))
            } ?: unserved
            // As packages/db restoreAsNew: the same stored bytes, under the record sent.
            post && at("drive", "workspaces", "*", "versions", "restore") -> past?.takeIf { restoresAsNew }?.let { past ->
                val file = body.getJSONArray("files").getJSONObject(0)
                restores.add(file)
                val node = node(file.getString("nodeId"))
                fun refused(reason: String, message: String) = ok(JSONObject().put("results", JSONArray().put(JSONObject().put("id", node.id).put("status", "refused").put("reason", reason)
                    .put("code", reason).put("message", message))))
                restoreRefusals.poll()?.let { (reason, message) -> return refused(reason, message) }
                if (file.getString("keyEnvelope") != node.keyEnvelope || file.getString("expectedVersionId") != node.version?.id) return refused("stale", "This file changed. Try again.")
                val from = node.versions.firstOrNull { it.id == file.getString("fromVersionId") } ?: return refused("gone", "This version no longer exists.")
                node.version = Version(file.getString("versionId"), from.objectId, file.getString("contentKeyEnvelope"), from.suite, from.chunkCount, from.contentNonce, userId,
                    file.getString("versionSignature")).also { it.stored = from.stored }
                past.names[file.getString("versionId")] = file.getString("keyId") to node.keyEpoch
                // The row it was made of goes, the one whose place it takes stays (packages/db supersede).
                node.versions.remove(from)
                bump(node)
                ok(JSONObject().put("results", JSONArray().put(JSONObject().put("id", node.id).put("status", "restored").put("node", node.json()))))
            } ?: unserved
            // The restore from before that: the version itself takes the present one's place.
            post && at("drive", "versions", "*", "restore") -> versionById(segments[2])?.let { (node, version) ->
                node.version = version
                bump(node)
                ok(JSONObject().put("node", node.json()))
            }
            // As packages/drive downloadUrl: with the file's own row, one in the Trash too; 404 for a version that isn't there.
            get && at("drive", "versions", "*", "url") -> versionById(segments[2])?.let { (node, version) ->
                ok(JSONObject().put("url", objectUrl(version.objectId)).put("node", node.json()).put("version", version.json()))
            } ?: (404 to JSONObject().put("code", "not-found").put("message", "This item no longer exists."))
            get && at("drive", "thumbnails") -> ok(JSONObject().put("urls", JSONArray(query["versions"].orEmpty().split(",").mapNotNull { id ->
                versionById(id)?.let { JSONObject().put("versionId", id).put("url", objectUrl(it.second.objectId)) }
            })))
            post && at("drive", "workspaces", "*", "epochs") -> ok(JSONObject().put("from", nextEpoch.also { nextEpoch += body.optLong("count", 1) }))
            post && at("drive", "folders") -> {
                // As packages/db's createFolders: an id already there (an earlier send of the same request made it).
                val taken = (0 until body.getJSONArray("folders").length()).map { body.getJSONArray("folders").getJSONObject(it).getString("id") }
                    .firstOrNull { nodes.containsKey(it) }
                if (taken != null) 409 to JSONObject().put("code", "conflict").put("message", "An item with this id already exists.").put("data", JSONObject().put("id", taken))
                else ok(JSONObject().put("nodes", JSONArray(makeFolders(body).map { it.json() })))
            }
            post && at("drive", "nodes", "*", "metadata") -> {
                val node = node(segments[2])
                refusesRenames?.let { return it }
                if (body.getLong("metadataVersion") != node.metadataVersion) return conflict("Changed since you read it")
                if (body.getLong("keyEpoch") != node.keyEpoch) return conflict("Wrong key epoch")
                if (me.keys.identityVersion >= 3u && !halved(listOf(body.getString("metadataSignature")), body.optJSONObject("halves"))) return conflict("Wrong signature")
                val seen = asSeen(node, body) ?: return 409 to JSONObject().put("code", "stale").put("message", "This item changed.")
                shelf?.keepName(node, userId, owner = true, seen = seen)
                node.metadataEnvelope = body.getString("metadataEnvelope")
                node.signature = body.getString("metadataSignature")
                node.signer = userId
                node.metadataVersion++
                // Signed whole by whoever sent it: nothing is kept of who wrote it before a key change.
                node.metadataRekey = null
                bump(node)
                // As packages/db renameNode answers: the node's own columns, no current version joined.
                ok(JSONObject().put("node", node.json().put("currentVersion", JSONObject.NULL)))
            }
            post && at("drive", "nodes", "*", "copy") -> {
                val source = node(segments[2])
                val from = source.version!!.takeIf { it.id == body.getString("sourceVersionId") } ?: return conflict("Not the current version")
                val n = body.getJSONObject("node")
                val copy = Node(n.getString("id"), body.getString("workspaceId"), n.getString("parentId"), "file", n.getLong("keyEpoch"), n.getLong("parentKeyEpoch"),
                    n.getString("keyEnvelope"), 1L, n.getString("metadataEnvelope"), userId, n.getString("metadataSignature"), changeSeq = changeSeq++)
                copy.version = Version(body.getString("versionId"), from.objectId, body.getString("contentKeyEnvelope"), from.suite, from.chunkCount, from.contentNonce,
                    userId, body.getString("versionSignature")).also { it.stored = from.stored }
                past?.let { if (body.has("keyId")) it.names[body.getString("versionId")] = body.getString("keyId") to copy.keyEpoch }
                nodes[copy.id] = copy
                ok(JSONObject().put("node", copy.json()))
            }
            post && at("drive", "uploads") -> {
                // A new version of a file at a key epoch it no longer has (a key change re-keyed it since): `stale`, as
                // packages/db/src/drive.ts beginUpload answers.
                body.optJSONObject("node")?.takeIf { it.optBoolean("existing") }?.let { n ->
                    // Every `stale` names the version current now (`currentVersionId`), null for a file gone from its folder.
                    val current = nodes[n.getString("id")]?.version?.id
                    fun stale(named: String?) = 409 to JSONObject().put("code", "stale").put("message", "This item changed since you last saw it.")
                        .put("data", JSONObject().put("currentVersionId", named ?: JSONObject.NULL))
                    if (nodes[n.getString("id")]?.keyEpoch != n.getLong("keyEpoch")) return stale(current)
                    // A version held to the folder its save checked (`expectedParentId`), as beginUpload answers: `stale` once moved
                    // or in the trash.
                    if (n.has("expectedParentId") && !n.isNull("expectedParentId") && nodes[n.getString("id")]?.let { held ->
                            held.parentId != n.getString("expectedParentId") || held.trashedAt != null || above(held).any { it.trashedAt != null } } != false)
                        return stale(null)
                    // The version the save started from, still current, as beginUpload checks it.
                    if ((if (n.isNull("expectedVersionId")) null else n.getString("expectedVersionId")) != current) return stale(current)
                    if (refuseAmends && n.has("amends") && !n.isNull("amends"))
                        return 409 to JSONObject().put("code", "stale").put("message", "This item changed since you last saw it.")
                            .put("data", JSONObject().put("currentVersionId", current ?: JSONObject.NULL).put("amendRefused", true))
                }
                // A new file sealed under its folder's key as it is now, or `stale`.
                body.optJSONObject("node")?.takeIf { !it.optBoolean("existing") && it.has("parentKeyEpoch") }?.let { n ->
                    val folder = nodes[n.getString("parentId")]
                    if (folder != null && folder.keyEpoch != n.getLong("parentKeyEpoch"))
                        return 409 to JSONObject().put("code", "stale").put("message", "This item changed since you last saw it.")
                }
                // A move's source as packages/db `moveSourceAtBegin` holds it: another workspace's file, live, at the version read.
                body.optJSONObject("moveOf")?.let { move ->
                    val source = nodes[move.getString("nodeId")]
                    if (source == null || source.workspaceId != move.getString("workspaceId") || source.workspaceId == body.getString("workspaceId") || source.kind != "file")
                        return 404 to JSONObject().put("code", "not-found").put("message", "This item no longer exists.")
                    if (source.trashedAt != null || above(source).any { it.trashedAt != null } || source.version?.id != move.getString("versionId"))
                        return 409 to JSONObject().put("code", "stale").put("message", "This file changed while it was being moved, so it stayed where it was. Nothing was copied.")
                            .put("data", JSONObject().put("move", true))
                    // Listed at another change than the file is at now (moveStale; absent: not asked).
                    if (move.has("changeSeq") && move.getInt("changeSeq") != source.changeSeq)
                        return 409 to JSONObject().put("code", "stale").put("message", "This file changed while it was being moved, so it stayed where it was. Nothing was copied.")
                            .put("data", JSONObject().put("move", true))
                    if (moveSourceChangesAfterBegin) source.version = source.version!!.let { v ->
                        Version(UUID.randomUUID().toString(), v.objectId, v.contentKeyEnvelope, v.suite, v.chunkCount, v.contentNonce, v.signer, v.signature).also { it.stored = v.stored }
                    }
                }
                begins.add(JSONObject(body.toString()))
                val id = UUID.randomUUID().toString()
                uploads[id] = Upload(body.getString("workspaceId"), body)
                if (body.optInt("contentSuite") == 4) return takeParts(id, uploads.getValue(id), body)
                val count = minOf(body.getLong("chunkCount"), 64L).toInt()
                ok(JSONObject().put("upload", JSONObject().put("id", id).put("expiresAt", uploadExpiresAt().toString()))
                    .put("parts", JSONArray((1..count).map { JSONObject().put("partNumber", it).put("url", "$origin/store/parts/$id/$it") })))
            }
            post && (at("drive", "uploads", "begin-batch") || at("drive", "uploads", "complete-batch")) -> uploadBatch(segments.last(), body, linkToken)
            post && at("drive", "uploads", "attach-batch") -> attachBatch(body)
            get && at("drive", "uploads", "*", "parts") -> {
                val from = query.getValue("from").toInt()
                val upload = uploads[segments[2]] ?: return 404 to JSONObject().put("code", "not-found").put("message", "This upload no longer exists.")
                val last = minOf(upload.body.getLong("chunkCount").toInt(), from + 63)
                ok(JSONObject().put("parts", JSONArray((from..last).map { JSONObject().put("partNumber", it).put("url", "$origin/store/parts/${segments[2]}/$it") })))
            }
            post && at("drive", "uploads", "*", "parts") -> uploads[segments[2]]?.let { takeParts(segments[2], it, body) }
                ?: (404 to JSONObject().put("code", "not-found").put("message", "This upload no longer exists."))
            get && at("drive", "uploads", "*") -> uploads[segments[2]]?.let { upload ->
                ok(JSONObject().put("upload", JSONObject().put("id", segments[2]).put("status", "open").put("expiresAt", uploadExpiresAt().toString())).put("signed", upload.signature != null)
                    .put("hashes", JSONArray(upload.hashes.map { (part, hash) -> JSONObject().put("from", part).put("hashes", hash) }))
                    .put("parts", JSONArray(upload.parts.keys.map { JSONObject().put("partNumber", it) })))
            } ?: (404 to JSONObject().put("code", "not-found").put("message", "This upload no longer exists."))
            // As packages/db/src/drive.ts abortUpload answers: open or aborted → 200, completed → 409, no row → 404.
            post && at("drive", "uploads", "*", "abort") -> when {
                uploads.remove(segments[2]) != null || segments[2] in abortedUploads -> { abortedUploads.add(segments[2]); ok(JSONObject().put("aborted", true)) }
                segments[2] in completedUploads -> 409 to JSONObject().put("message", DriveApi.ALREADY_FINISHED).put("code", "conflict")
                    .put("data", JSONObject().put("upload", "completed"))
                else -> 404 to JSONObject().put("code", "not-found").put("message", "This upload no longer exists.")
            }
            post && at("drive", "uploads", "*", "complete") -> {
                if (segments[2] in batched) return 409 to JSONObject().put("code", "invalid").put("message", "This upload can’t be finished this way.")
                // A repeated complete is answered with the finished node, as the server does.
                completedUploads[segments[2]]?.let { return ok(JSONObject().put("status", "completed").put("published", false).put("node", node(it).json())) }
                val upload = uploads.remove(segments[2]) ?: return 404 to JSONObject().put("code", "not-found").put("message", "This upload no longer exists.")
                val b = upload.body
                val n = b.getJSONObject("node")
                // A move deletes its source in the completion's transaction, or keeps it and releases the copy (packages/db finishCompleting).
                val move = b.optJSONObject("moveOf")
                if (move != null) {
                    val source = nodes[move.getString("nodeId")]
                    if (source == null || source.version?.id != move.getString("versionId") || source.trashedAt != null || above(source).any { it.trashedAt != null })
                        return 409 to JSONObject().put("code", "stale").put("message", "This file changed while it was being moved, so it stayed where it was. Nothing was copied.")
                            .put("data", JSONObject().put("move", true))
                }
                // In suite 4 no part is named, and nothing unsigned or missing is published.
                if (b.optInt("contentSuite") == 4 && (upload.signature == null || upload.parts.size != b.getInt("chunkCount"))) {
                    uploads[segments[2]] = upload
                    return 409 to JSONObject().put("code", "parts-due").put("message", "Parts are missing.").put("data", JSONObject().put("status", "open"))
                }
                // One that is refused below is still there, for its app to let go of.
                if (b.optInt("contentSuite") == 4) uploads[segments[2]] = upload
                val listed = body.optJSONArray("parts") ?: JSONArray(upload.parts.keys.sorted().map { JSONObject().put("partNumber", it) })
                val parts = (0 until listed.length()).map { upload.parts.getValue(listed.getJSONObject(it).getInt("partNumber")) }
                // In one piece at once: a large video's would not fit in the tests' memory twice.
                val bytes = ByteArray(parts.sumOf { it.size })
                parts.fold(0) { at, part -> part.copyInto(bytes, at); at + part.size }
                val objectId = b.getString("objectId")
                objects[objectId] = bytes
                val version = Version(b.getString("versionId"), objectId, b.getString("contentKeyEnvelope"), b.getInt("contentSuite").toUInt(), b.getLong("chunkCount"),
                    b.getString("contentNonce"), userId, upload.signature ?: b.getString("versionSignature")).also { it.stored = bytes.size }
                past?.let { if (b.has("keyId")) it.names[version.id] = b.getString("keyId") to n.getLong("keyEpoch") }
                val node = if (n.getBoolean("existing")) {
                    val existing = node(n.getString("id"))
                    val expected = if (n.isNull("expectedVersionId")) null else n.getString("expectedVersionId")
                    // As packages/db finishCompleting answers: `conflicted`, naming the version current now.
                    // The version moved on, or the file's key did (a key change since begin): `conflicted` either way.
                    if (existing.version?.id != expected || existing.keyEpoch != n.getLong("keyEpoch")) return 409 to JSONObject().put("code", "conflict").put("message", "A newer version is there")
                        .put("data", JSONObject().put("conflicted", true).put("currentVersionId", existing.version?.id ?: JSONObject.NULL))
                    // Moved out of the folder the save checked since begin: `conflicted` naming no version, as finishCompleting answers.
                    if (n.has("expectedParentId") && !n.isNull("expectedParentId") &&
                        (existing.parentId != n.getString("expectedParentId") || existing.trashedAt != null || above(existing).any { it.trashedAt != null }))
                        return 409 to JSONObject().put("code", "conflict").put("message", "This file changed while it was uploading.")
                            .put("data", JSONObject().put("conflicted", true).put("currentVersionId", JSONObject.NULL))
                    // Under the record it brought, if the one there is still the one that replaces and it is this person's to
                    // replace (packages/db nameToPublish); else under the record as it was.
                    body.optJSONObject("name")?.let { name ->
                        completedNames.add(name)
                        if (!keepsNames && name.getLong("metadataVersion") == existing.metadataVersion && name.getLong("keyEpoch") == existing.keyEpoch && asSeen(existing, name) != null) {
                            existing.metadataEnvelope = name.getString("metadataEnvelope")
                            existing.signature = name.getString("metadataSignature")
                            existing.signer = userId
                            existing.metadataVersion++
                        }
                    }
                    existing.also { bump(it) }
                } else if (nodes[n.getString("parentId")]?.keyEpoch?.let { it != n.getLong("parentKeyEpoch") } == true) {
                    // A new file whose folder was re-keyed since begin: `conflicted`, as packages/db finishCompleting answers.
                    return 409 to JSONObject().put("code", "conflict").put("message", "This file changed while it was uploading.")
                        .put("data", JSONObject().put("conflicted", true))
                } else Node(n.getString("id"), upload.ws, n.getString("parentId"), "file", n.getLong("keyEpoch"), n.getLong("parentKeyEpoch"),
                    n.getString("keyEnvelope"), 1L, n.getString("metadataEnvelope"), userId, n.getString("metadataSignature"), changeSeq = changeSeq++)
                node.version = version
                nodes[node.id] = node
                move?.let { nodes.remove(it.getString("nodeId")) }
                uploads.remove(segments[2])
                completedUploads[segments[2]] = node.id
                ok(JSONObject().put("status", "completed").put("published", true).put("node", node.json()))
            }
            post && at("drive", "nodes", "*", "rotation") -> {
                // A rotation still running is resumed, as the server keeps its target and what it applied.
                val rotation = rotations[segments[2]]?.takeIf { !it.finished } ?: Rotation(body.getString("workspaceId"), nextEpoch++, frozen = body.optBoolean("frozen"))
                starts.add(segments[2] to body.optBoolean("frozen"))
                if (body.optBoolean("repair")) repairs.add(segments[2])
                rotations[segments[2]] = rotation
                ok(JSONObject().put("rotation", JSONObject().put("targetEpoch", rotation.target)))
            }
            get && at("drive", "nodes", "*", "rotation", "work") -> {
                val rotation = rotations.getValue(segments[2])
                workListed = true
                // Parents first: the subtree breadth first, less what was applied.
                val order = ArrayList<Node>()
                val queue = ArrayDeque(listOf(node(segments[2])))
                while (queue.isNotEmpty()) queue.removeFirst().also { order.add(it); queue.addAll(children(it.id)) }
                // What was set aside, and what is in it, is no work of a change that wasn't started for it.
                val thawed = segments[2].takeIf { rotation.frozen }
                // One wrapped under a key its folder has no more (given another again) is work once more.
                val todo = order.filter { node ->
                    (node.id !in rotation.applied || (node.id != segments[2] && node.parentKeyEpoch < node(node.parentId!!).keyEpoch)) && !inFrozen(node, thawed)
                }
                // Asked for as a page after one, the change stays open with none left.
                val ends = todo.isEmpty() && query["after"] == null
                if (ends) {
                    rotation.finished = true
                    // Finished: the keys before go, and what was kept of those, as finishRotation drops them. Not of what is set aside.
                    if (shelf != null || past != null) for (node in order) if (!inFrozen(node)) { node.previous = null; node.nameBefore = null; shelf?.rekeyed(node) }
                }
                // Past the cursor, the last node of the page before, as the server's (depth, id) goes on.
                val rest = query["after"]?.let { last -> order.drop(order.indexOfFirst { it.id == last } + 1).filter { it in todo } } ?: todo
                val batch = rotationBatch?.let { rest.take(it) } ?: rest
                val work = batch.map(::work)
                ok(JSONObject().put("rotation", JSONObject().put("targetEpoch", rotation.target)).put("nodes", JSONArray(work))
                    .put("nextCursor", if (batch.size < rest.size) batch.last().id else JSONObject.NULL).put("done", ends))
            }
            post && at("drive", "nodes", "*", "rotation", "items") -> {
                val items = body.getJSONArray("items").let { all -> (0 until all.length()).map(all::getString) }
                ok(JSONObject().put("nodes", JSONArray(items.mapNotNull { nodes[it] }.filterNot(::inFrozen).map(::work))))
            }
            post && at("drive", "nodes", "*", "rotation", "freeze") -> {
                val rotation = rotations.getValue(segments[2])
                val sent = body.getJSONArray("nodes").let { all -> (0 until all.length()).map(all::getJSONObject) }
                freezes.add(sent.map { it.getString("id") })
                if (!holds(rotation.ws)) return notHolder()
                ok(JSONObject().put("results", JSONArray(sent.map { item ->
                    val (status, changeSeq) = freezeAnswer?.let { it to null } ?: freeze(segments[2], rotation, item.getString("id"), item.getInt("changeSeq"))
                    JSONObject().put("id", item.getString("id")).put("status", status).apply { if (changeSeq != null) put("changeSeq", changeSeq) }
                })))
            }
            post && at("drive", "nodes", "*", "rotation", "nodes") -> {
                val send = ++rotationSends
                val wires = body.getJSONArray("nodes")
                rotationBatches.add((0 until wires.length()).map { wires.getJSONObject(it).getString("id") })
                if (failRotationSend || send in failRotationSends) return 500 to JSONObject().put("message", "The connection dropped")
                beforeRotationSend?.invoke(rotationBatches.last())
                val rotation = rotations.getValue(segments[2])
                val results = JSONArray()
                for (i in 0 until wires.length()) {
                    val wire = wires.getJSONObject(i)
                    val node = node(wire.getString("id"))
                    // A node sent at a change order the server has moved past (another device's walk applied it): stale.
                    if (node.id in refuses || (!wire.isNull("changeSeq") && wire.optInt("changeSeq") != node.changeSeq)) { results.put(JSONObject().put("id", node.id).put("status", "stale")); continue }
                    // Below the run's top: the parent must be re-keyed already, and at the epoch the node was wrapped under
                    // (packages/db rotateNodeIn). Each node is judged on its own, so a batch can land in part.
                    if (node.id != segments[2] && node.parentId != null) {
                        val parent = node(node.parentId!!)
                        if (parent.keyEpoch < rotation.target) { results.put(JSONObject().put("id", node.id).put("status", "parent-not-ready")); continue }
                        if (parent.keyEpoch != wire.getLong("parentKeyEpoch")) { results.put(JSONObject().put("id", node.id).put("status", "stale")); continue }
                    }
                    fun answer(status: String) = results.put(JSONObject().put("id", node.id).put("status", status))
                    if (inFrozen(node, segments[2].takeIf { rotation.frozen })) { answer("stale"); continue }
                    val more = untaken[node.id] ?: 0
                    if (more > 0) { untaken[node.id] = more - 1; answer("unsupported"); continue }
                    val rotated = wire.optJSONObject("rotated")
                    val sentVersions = rotated?.getJSONArray("versions")?.let { all -> (0 until all.length()).map(all::getJSONObject) }.orEmpty()
                    val putsBack = rotated != null && (!rotated.isNull("metadataFromReplaced") || sentVersions.any { it.optBoolean("fromReplaced") } || past?.putsBack(node, rotated.optJSONObject("ring")) == true)
                    val refusal = refusesBack
                    if (putsBack && refusal != null) { refusedBack.incrementAndGet(); answer(refusal); continue }
                    val again = rotated?.takeUnless { it.isNull("againAt") }?.getLong("againAt")
                    val fromKept = rotated?.takeUnless { it.isNull("metadataFromKept") }?.getLong("metadataFromKept")
                    // Only a holder says that something new doesn't open, or puts an earlier name back; and only a key that is dead is given again.
                    if (rotated != null && !holds(rotation.ws) && (again != null || fromKept != null || rotated.optBoolean("hold") || (rotated.isNull("metadataEnvelope") && !node.metadataUnopened) ||
                            sentVersions.any { it.isNull("contentKeyEnvelope") && node.version?.unopened != true })) { answer("unsupported"); continue }
                    if (again != null && (rotation.ws == workspace || node.keyEpoch < rotation.target || (node.previous == null && shelf?.keys?.get(node.id).orEmpty().none { it.epoch == node.keyEpoch }))) { answer("unsupported"); continue }
                    if (again != null && (again <= node.keyEpoch || again >= nextEpoch)) { answer("stale"); continue }
                    if (fromKept != null && shelf?.names?.get(node.id).orEmpty().none { it.getLong("metadataVersion") == fromKept && it.getLong("keyEpoch") == node.keyEpoch && !it.optBoolean("metadataUnopened") }) { answer("stale"); continue }
                    val epoch = again ?: rotation.target
                    // A file with past keys only from an app that says it knows them, and its past goes with its key.
                    val pastKeys = past
                    if (rotated != null && pastKeys != null) {
                        val refused = if (query["pastKeys"] == "1") pastKeys.take(node, rotated.optJSONObject("ring"), epoch, userId, holds(rotation.ws)) else "unsupported"
                        if (refused != null) { answer(refused); continue }
                    }
                    // Its key before, kept for the children the walk hasn't reached: they are still wrapped under it.
                    if (rotated != null) {
                        // A node a test planted under a key its label doesn't name, or one with kept keys, may have no key before that opens.
                        if (node.id in planted || shelf != null || replaced != null) runCatching { keyOf(node.id) }.getOrNull()?.let { previousKeys[node.id to node.keyEpoch] = it }
                        else previousKeys[node.id to node.keyEpoch] = keyOf(node.id)
                        if (!rotated.optBoolean("hold")) shelf?.names?.remove(node.id)
                        if (node.previous == null) node.previous = Triple(if (rotated.isNull("prevKeyEnvelope")) node.keyEnvelope else rotated.getString("prevKeyEnvelope"), node.keyEpoch, node.parentKeyEpoch)
                        node.frozen = false
                    }
                    node.parentKeyEpoch = wire.getLong("parentKeyEpoch")
                    node.keyEnvelope = wire.getString("keyEnvelope")
                    rotated?.let {
                        node.keyEpoch = epoch
                        rotated.optJSONArray("shares")?.let { all -> for (i in 0 until all.length()) all.getJSONObject(i).let { sharesNow[it.getString("id")] = it.getString("shareEnvelope") to epoch } }
                        rotated.optJSONArray("links")?.let { all -> for (i in 0 until all.length()) all.getJSONObject(i).let { linksNow[it.getString("id")] = it.getString("secretEnvelope") to epoch } }
                        // A re-keyed record keeps its writer's origin (carried from an earlier walk, or the record as it was).
                        fun origin(kept: JSONObject?, envelope: String, signer: String, signature: String, sent: JSONObject) =
                            JSONObject().put("origin", JSONObject(kept?.getJSONObject("origin")?.toString() ?: JSONObject().put("envelope", envelope)
                                .put("signer", JSONObject().put("id", signer)).put("signature", signature).toString()).put("keyEnvelope", sent.getString("originKeyEnvelope")))
                                .put("signature", sent.getString("signature"))
                        // No envelope: it goes along as it is, its writer's, and is marked.
                        if (rotated.isNull("metadataEnvelope")) node.metadataUnopened = true else {
                            // Given a key again: sealed from the name the member's batch replaced, so its origin is that one's.
                            if (again != null) node.nameBefore?.let {
                                node.metadataEnvelope = it.getString("metadataEnvelope")
                                node.signature = it.optString("metadataSignature"); node.signer = it.getJSONObject("metadataSigner").getString("id")
                                node.metadataRekey = it.optJSONObject("metadataRekey")
                            }
                            // The kept record in place of the present one: its origin is that one's.
                            if (!rotated.isNull("metadataFromReplaced")) replaced?.was(node.id)?.let {
                                node.metadataEnvelope = it.getString("metadataEnvelope")
                                node.signature = it.optString("metadataSignature"); node.signer = it.getJSONObject("metadataSigner").getString("id")
                                node.metadataRekey = it.optJSONObject("metadataRekey")
                            }
                            val metaRekey = rotated.optJSONObject("metadataRekey")
                            node.metadataRekey = if (metaRekey != null) origin(node.metadataRekey, node.metadataEnvelope, node.signer, node.signature, metaRekey) else null
                            if (fromKept != null) node.metadataVersion++
                            node.metadataUnopened = false
                            node.metadataEnvelope = rotated.getString("metadataEnvelope")
                            node.signature = if (rotated.isNull("metadataSignature")) "" else rotated.getString("metadataSignature")
                            node.signer = userId
                        }
                        for (v in sentVersions) {
                            node.version?.takeIf { it.id == v.getString("id") }?.let { version ->
                                if (v.isNull("contentKeyEnvelope")) { version.unopened = true; return@let }
                                version.unopened = false
                                if (v.optBoolean("fromReplaced")) replaced?.was(node.id)?.optJSONObject("currentVersion")?.let {
                                    version.contentKeyEnvelope = it.getString("contentKeyEnvelope")
                                    version.signature = it.optString("signature"); version.signer = it.getJSONObject("signer").getString("id")
                                    version.rekey = it.optJSONObject("rekey")
                                }
                                val rekey = v.optJSONObject("rekey")
                                version.rekey = rekey?.let { origin(version.rekey, version.contentKeyEnvelope, version.signer, version.signature, it) }
                                version.contentKeyEnvelope = v.getString("contentKeyEnvelope")
                                version.signature = if (v.isNull("signature")) "" else v.optString("signature")
                                version.signer = userId
                            }
                        }
                    }
                    bump(node)
                    rotation.applied.add(node.id)
                    results.put(JSONObject().put("id", node.id).put("status", "ok"))
                }
                if (send in loseRotationAnswers) return 500 to JSONObject().put("message", "The connection dropped")
                ok(JSONObject().put("results", results))
            }
            get && ((listsPeople && at("drive", "shares", "given")) || at("drive", "shares", "mine")) -> ok(JSONObject().put("people", JSONArray()).put("shares", JSONArray()).put("links", JSONArray(linked.map { id ->
                JSONObject().put("id", "link-$id").put("keyEpoch", 1).put("secretEnvelope", JSONObject.NULL).put("hasPassword", false).put("expiresAt", JSONObject.NULL)
                    .put("useCount", 0).put("lastUsedAt", JSONObject.NULL).put("createdAt", "2026-10-01T00:00:00Z").put("node", node(id).json())
            })))
            get && at("drive", "shares", "received") && listsPeople -> {
                val people = LinkedHashMap<String, JSONObject>()
                val rows = received().map { row ->
                    val granter = row.remove("granter") as JSONObject
                    people[granter.getString("id")] = granter
                    row.put("granterId", granter.getString("id"))
                }
                ok(JSONObject().put("people", JSONArray(people.values.toList())).put("shares", JSONArray(rows)))
            }
            // A server from before those lists, as v1.0 to v1.16 answer a Drive route they don't have.
            get && (at("drive", "shares", "given") || at("drive", "shares", "received")) ->
                501 to JSONObject().put("message", "This server needs an update first.").put("code", "unsupported")
            get && at("drive", "shares") -> ok(JSONObject().put("shares", JSONArray(received())))

            // A visitor's link routes (PublicApi): no session, the token in its header.
            get && at("drive", "links", "open") -> {
                val link = links.firstOrNull { it.token == linkToken } ?: return 404 to JSONObject().put("code", "not-found").put("message", "No link")
                ok(JSONObject().put("link", JSONObject().put("id", link.id).put("workspaceId", node(link.node).workspaceId).put("keyEpoch", link.keyEpoch)
                    .put("hasPassword", link.hasPassword).put("linkSalt", link.created.linkSalt).put("linkEnvelope", link.created.linkEnvelope)
                    .put("expiresAt", JSONObject.NULL).put("kdfVersion", linkKdfVersion().toInt())).put("node", node(link.node).json()))
            }
            get && at("drive", "links", "nodes", "*", "children") -> {
                if (links.none { it.token == linkToken }) return 404 to JSONObject().put("code", "not-found").put("message", "No link")
                ok(listing(node(segments[3]), query["after"]))
            }
            get && at("drive", "links", "versions", "*", "url") -> versionById(segments[3])?.let { ok(JSONObject().put("url", objectUrl(it.second.objectId))) }
            get && at("drive", "links", "thumbnails") -> ok(JSONObject().put("urls", JSONArray()))
            else -> null
        }
    }
}

/*
 * A mirror of this test's own: the one process-wide helper (Mirror.shared) let go and its file deleted. Robolectric keeps
 * statics between tests and every FakeDrive serves the web fixture's one workspace, so a helper an earlier test left
 * open still holds that test's rows at the head of its feed; deleting the file under it changes nothing it reads, and
 * this test's catalogue would pull from past its own changes and show the earlier test's rows by the same names.
 */
fun freshMirror() {
    com.hushos.app.data.drive.Mirror::class.java.getDeclaredField("instance").apply { isAccessible = true }.set(null, null)
    val app = org.robolectric.RuntimeEnvironment.getApplication()
    app.deleteDatabase("mirror.db")
    com.hushos.app.data.drive.ThumbnailStore.reopen(app)
    app.deleteDatabase(com.hushos.app.data.drive.ThumbnailStore.NAME)
}

/*
 * Whether a sign-out is over. The model shows it at once and clears the phone behind it: the session, the device's keys, then
 * the account's files, their owner last. A test that signs in again, or ends, before that has the rest of it land on the next
 * session or the next test.
 */
fun signOutEnded(): Boolean {
    val app = org.robolectric.RuntimeEnvironment.getApplication()
    return com.hushos.app.data.drive.Shared.session(app) == null && com.hushos.app.data.account.AccountStore.of(app).owner() == null
}

/*
 * JSON rows a stand-in server keeps and a test changes while it runs. The server writes an answer out on its own thread, so an
 * object a test still held and edited could change half-written (a ConcurrentModificationException in whichever test it hit).
 * A row is copied as it goes in and as it is read: editing one that was read changes nothing the server serves, `edit` does.
 */
class ServedRows : AbstractMutableList<JSONObject>() {
    private val rows = ArrayList<String>()
    private fun read() = synchronized(rows) { rows.toList() }.map(::JSONObject)

    override val size: Int get() = synchronized(rows) { rows.size }
    override fun get(index: Int): JSONObject = JSONObject(synchronized(rows) { rows[index] })
    override fun add(index: Int, element: JSONObject) = synchronized(rows) { rows.add(index, element.toString()) }
    override fun add(element: JSONObject): Boolean = synchronized(rows) { rows.add(element.toString()) }
    override fun set(index: Int, element: JSONObject): JSONObject = JSONObject(synchronized(rows) { rows.set(index, element.toString()) })
    override fun removeAt(index: Int): JSONObject = JSONObject(synchronized(rows) { rows.removeAt(index) })
    override fun clear() = synchronized(rows) { rows.clear() }
    override fun removeIf(filter: java.util.function.Predicate<in JSONObject>): Boolean = synchronized(rows) { rows.removeIf { filter.test(JSONObject(it)) } }
    /* Over the rows as they are now: one added or taken away meanwhile ends no loop. Rows go by `removeIf`. */
    override fun iterator(): MutableIterator<JSONObject> = java.util.Collections.unmodifiableList(read()).iterator()

    /* The one row `which` names, changed in one step. */
    fun edit(which: (JSONObject) -> Boolean, change: (JSONObject) -> Unit) = synchronized(rows) {
        val index = rows.indices.single { which(JSONObject(rows[it])) }
        rows[index] = JSONObject(rows[index]).also(change).toString()
    }
}

/*
 * The folders the app's FileProvider serves, under the names they have in its own shared_paths.xml, a resource these tests run
 * without: a copy that is closed is looked for by the address it was given (DecryptedCopies.use).
 */
fun servesFiles() {
    val app = org.robolectric.RuntimeEnvironment.getApplication()
    val provider = androidx.core.content.FileProvider::class.java
    val authority = "${app.packageName}.shared"
    val strategy = provider.declaredClasses.single { it.simpleName == "SimplePathStrategy" }
    val served = strategy.getDeclaredConstructor(String::class.java).apply { isAccessible = true }.newInstance(authority)
    val addRoot = strategy.getDeclaredMethod("addRoot", String::class.java, java.io.File::class.java).apply { isAccessible = true }
    val paths = javax.xml.parsers.DocumentBuilderFactory.newInstance().newDocumentBuilder().parse(java.io.File("src/main/res/xml/shared_paths.xml")).documentElement.childNodes
    for (path in (0 until paths.length).mapNotNull { paths.item(it) as? org.w3c.dom.Element }) {
        val root = when (path.tagName) { "cache-path" -> app.cacheDir; "files-path" -> app.filesDir; else -> error(path.tagName) }
        addRoot.invoke(served, path.getAttribute("name"), java.io.File(root, path.getAttribute("path")))
    }
    @Suppress("UNCHECKED_CAST")
    (provider.getDeclaredField("sCache").apply { isAccessible = true }.get(null) as MutableMap<String, Any>)[authority] = served
}

/* A file's changes as a list that said `number` showed them. */
internal fun shownChanges(number: Int): com.hushos.app.data.vault.ChangesShown =
    com.hushos.app.data.vault.ChangesShown.of(com.hushos.app.data.vault.FileVersions(emptyList(), whole = true, number))!!

/* Earlier versions as shown by a server that tells no time (null), or that the last was replaced at `upTo`. */
internal fun shownRemoval(upTo: String? = null): com.hushos.app.data.drive.RemovalShown = com.hushos.app.data.drive.RemovalShown.of(
    com.hushos.app.data.drive.StorageBreakdown(0, 0, 0, 0, null, upTo?.let { com.hushos.app.data.drive.StorageBreakdown.UpTo.Said(it) } ?: com.hushos.app.data.drive.StorageBreakdown.UpTo.Unsaid), 0, false)!!

package com.hushos.app.data.drive

import com.hushos.app.data.transfers.Resumable
import com.hushos.app.data.trust.Prior
import com.hushos.app.data.trust.ServedIdentity
import com.hushos.app.data.vault.CopiedInPart
import com.hushos.app.data.vault.Listed
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.OpenedVersion
import com.hushos.app.data.vault.PasteBegun
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.openedRow
import com.hushos.core.ByteRange
import com.hushos.core.Content
import com.hushos.core.LinkContext
import com.hushos.core.MetadataContext
import com.hushos.core.NodeKeyContext
import com.hushos.core.OperatorKeys
import com.hushos.core.ReportContext
import com.hushos.core.VersionContext
import com.hushos.core.base64urlDecode
import com.hushos.core.base64urlEncode
import com.hushos.core.chunkDecrypt
import com.hushos.core.chunkRange
import com.hushos.core.linkKdfVersion
import com.hushos.core.linkOpen
import com.hushos.core.linkParse
import com.hushos.core.metadataOpen
import com.hushos.core.nodeOpen
import com.hushos.core.reportSealKey
import com.hushos.core.thumbnailDecrypt
import com.hushos.core.thumbnailRange
import com.hushos.core.versionOpen
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.text.Normalizer

/* A link as the owner sees it: what `GET /api/drive/nodes/:id/links` lists. */
data class LinkView(
    val id: String, val keyEpoch: ULong, val secretEnvelope: String?, val hasPassword: Boolean,
    val expiresAt: String?, val useCount: Int, val lastUsedAt: String?, val createdAt: String,
    /* How the link's key is derived; null when the server didn't say, which counts as older than any this app reads. */
    val kdfVersion: Int? = null,
    /* In a family folder: who made it (the server says so to the family only). */
    val sharedById: String? = null,
    /* In a family folder: the record its maker signed, as served (its digest is worked out on this phone). */
    val record: com.hushos.core.SignedShareRecord? = null,
    /* A family link just made whose digest the folder's list didn't take (never served). */
    val unlisted: Boolean = false,
    /* Past its end by the server's clock: it opens nothing any more. */
    val ended: Boolean = false,
) {
    /* Whether this app can show, open or reseal it: only a link made with the derivation the core speaks now. */
    val current: Boolean get() = LinkKdf.current(kdfVersion)

    companion object {
        fun from(json: JSONObject) = LinkView(
            json.getString("id"), json.getLong("keyEpoch").toULong(),
            if (json.isNull("secretEnvelope")) null else json.getString("secretEnvelope"), json.getBoolean("hasPassword"),
            if (json.isNull("expiresAt")) null else json.getString("expiresAt"), json.optInt("useCount"),
            if (json.isNull("lastUsedAt")) null else json.getString("lastUsedAt"), json.getString("createdAt"),
            if (json.isNull("kdfVersion")) null else json.getInt("kdfVersion"),
            json.optString("sharedById").takeIf { json.has("sharedById") && !json.isNull("sharedById") && it.isNotEmpty() },
            com.hushos.app.data.families.shareRecordOf(json.optJSONObject("record")),
            ended = json.optBoolean("ended"),
        )
    }
}

class OldLink : Refused("Ask for a new link", "This link is too old. Ask for a new one.")

/*
 * A link's key derivation, as the server records it. A link made with an older one (argon2id
 * settings since raised, or a password shorter than links now take) is neither opened, shown
 * nor sealed again here: the owner turns it off and makes a new one.
 */
object LinkKdf {
    /* At least this many characters in a link password; the core refuses shorter ones too. */
    const val MIN_PASSWORD = 8

    /* Counted as the core counts: code points in Unicode NFC, so an accent typed as its own mark adds nothing. */
    fun tooShort(password: String): Boolean {
        val composed = Normalizer.normalize(password, Normalizer.Form.NFC)
        return composed.codePointCount(0, composed.length) < MIN_PASSWORD
    }

    fun current(kdfVersion: Int?, supported: Int = linkKdfVersion().toInt()) = kdfVersion == supported

    fun check(kdfVersion: Int?, supported: Int = linkKdfVersion().toInt()) {
        if (!current(kdfVersion, supported)) throw OldLink()
    }
}

/* What the server hands a visitor for a token: enough to open the root with the fragment secret. */
data class OpenedLink(
    val id: String, val workspaceId: String, val keyEpoch: ULong, val hasPassword: Boolean,
    val linkSalt: String, val linkEnvelope: String, val expiresAt: String?, val node: NodeView,
    val kdfVersion: Int? = null,
)

/*
 * An operator as `GET /api/drive/reports/operators` lists them: their served identity. The core seals to a version 2
 * operator's ML-KEM key once its keys statement holds, to a version 1 operator's served one as served (nobody pins
 * operator keys), and refuses an operator with no ML-KEM key.
 */
data class ReportOperator(val userId: String, val identity: ServedIdentity) {
    fun keys() = OperatorKeys(userId, identity.keyVersion ?: 1uL, identity.encryptionPublicKey, identity.signingPublicKey,
        identity.mlDsaPublicKey, identity.kemPublicKey, identity.keysSignature)
}

object Reports {
    /* What can be reported, in the words the web uses. */
    val categories = listOf(
        "csam" to "Child sexual abuse material",
        "terrorism" to "Terrorist content",
        "ncii" to "Intimate images shared without consent",
        "malware" to "Malware",
        "copyright" to "Copyright infringement",
        "harassment" to "Harassment",
        "other" to "Something else",
    )

    /*
     * The report body: the node key sealed to every operator with the
     * report's context bound in, so the server, holding public keys only,
     * cannot open it, and an operator can open only this report. Its id is
     * minted in the reported item's workspace and sent with its seed.
     */
    fun body(operators: List<ReportOperator>, item: Opened, nodeKey: ByteArray, category: String, reason: String, email: String?, via: JSONObject): JSONObject {
        if (operators.isEmpty()) throw ApiError(503, "This HushOS has no operators to report to.")
        val made = IdField.REPORT.mint(item.node.workspaceId)
        val reportId = made.id
        val keys = JSONArray()
        for (operator in operators) {
            val ctx = ReportContext(item.node.workspaceId, item.id, item.node.keyEpoch, reportId, operator.userId)
            val sealed = reportSealKey(ctx, nodeKey, operator.keys())
            keys.put(JSONObject().put("operatorUserId", operator.userId).put("keyEnvelope", base64urlEncode(sealed)))
        }
        val trimmed = email?.trim().orEmpty()
        return JSONObject().putId(made).put("workspaceId", item.node.workspaceId).put("nodeId", item.id)
            .put("keyEpoch", item.node.keyEpoch.toLong()).put("category", category).put("reason", reason).put("via", via)
            .put("reporterEmail", if (trimmed.isEmpty()) JSONObject.NULL else trimmed).put("keys", keys)
    }
}

/* One request to a public route, as built before it is sent: what a test can hold the token's place to. */
data class PublicRequest(val method: String, val url: String, val headers: Map<String, String>, val body: String? = null)

/* Sends a public request; answers the status and the body text. An IOException is the network's. */
fun interface PublicTransport {
    fun send(request: PublicRequest): Pair<Int, String>
}

/* The header a link visitor's token travels in (docs/integrity-design.md, "Smaller fixes"): never the path, which proxies log. */
const val LINK_TOKEN_HEADER = "x-link-token"

private object HttpPublicTransport : PublicTransport {
    override fun send(request: PublicRequest): Pair<Int, String> {
        val connection = URL(request.url).openConnection() as HttpURLConnection
        connection.requestMethod = request.method
        for ((name, value) in request.headers) connection.setRequestProperty(name, value)
        connection.connectTimeout = 30_000
        connection.readTimeout = 60_000
        request.body?.let { body ->
            connection.doOutput = true
            connection.outputStream.use { it.write(body.toByteArray()) }
        }
        val status = connection.responseCode
        val stream = if (status in 200..299) connection.inputStream else connection.errorStream
        return status to (stream?.bufferedReader()?.use { it.readText() } ?: "")
    }
}

/*
 * The routes that need no session: what a visitor with a link, or anyone filing a report on a link,
 * talks to. No Cookie header is set here, and the app installs no CookieHandler, so nothing of a
 * signed-in session rides along: a visitor stays anonymous even on a phone that is signed in. A
 * link's token goes in the x-link-token header on every link route, never in the path or query.
 */
class PublicApi(val origin: String, private val transport: PublicTransport = HttpPublicTransport) {
    private fun request(method: String, path: String, token: String? = null, body: JSONObject? = null): JSONObject {
        val headers = LinkedHashMap<String, String>()
        headers["HushOS-Client"] = CLIENT_HEADER
        headers["Origin"] = origin
        if (body != null) headers["Content-Type"] = "application/json"
        if (token != null) headers[LINK_TOKEN_HEADER] = token
        val (status, text) = try {
            transport.send(PublicRequest(method, "$origin/api/drive$path", headers, body?.toString()))
        } catch (error: java.io.IOException) {
            throw Unreachable()
        }
        if (status !in 200..299) {
            val message = runCatching { JSONObject(text).optString("message") }.getOrNull()
            if (status == 404) throw NotFound(if (message.isNullOrEmpty()) "This link no longer works." else message)
            throw ApiError(status, if (message.isNullOrEmpty()) "Request failed" else message)
        }
        return if (text.isEmpty()) JSONObject() else JSONObject(text)
    }

    private fun get(path: String, token: String? = null): JSONObject = request("GET", path, token)

    fun post(path: String, body: JSONObject): JSONObject = request("POST", path, body = body)

    fun openLink(token: String): OpenedLink = get("/links/open", token).let {
        val link = it.getJSONObject("link")
        OpenedLink(link.getString("id"), link.getString("workspaceId"), link.getLong("keyEpoch").toULong(), link.getBoolean("hasPassword"),
            link.getString("linkSalt"), link.getString("linkEnvelope"), if (link.isNull("expiresAt")) null else link.getString("expiresAt"),
            NodeView.from(it.getJSONObject("node")), if (link.isNull("kdfVersion")) null else link.getInt("kdfVersion"))
    }

    fun linkChildren(token: String, nodeId: String, after: String?): Listing =
        get("/links/nodes/$nodeId/children" + (after?.let { "?after=" + java.net.URLEncoder.encode(it, "UTF-8") } ?: ""), token).let {
            Listing(NodeView.from(it.getJSONObject("folder")), it.getJSONArray("ancestors").objects().map(NodeView::from),
                it.getJSONArray("children").objects().map(NodeView::from), if (it.isNull("nextCursor")) null else it.getString("nextCursor"))
        }

    fun linkVersionUrl(token: String, versionId: String): String = get("/links/versions/$versionId/url", token).getString("url")

    fun linkThumbnailUrl(token: String, versionId: String): String? {
        val urls = get("/links/thumbnails?versions=$versionId", token).getJSONArray("urls")
        return if (urls.length() > 0) urls.getJSONObject(0).getString("url") else null
    }

    fun operators(): List<ReportOperator> = get("/reports/operators").getJSONArray("operators").objects().map {
        ReportOperator(it.getString("userId"), ServedIdentity.from(it))
    }

    fun range(url: String, range: ByteRange): ByteArray {
        val connection = URL(url).openConnection() as HttpURLConnection
        connection.setRequestProperty("Range", "bytes=${range.start}-${range.end}")
        connection.connectTimeout = 30_000
        connection.readTimeout = 120_000
        val status = try { connection.responseCode } catch (error: java.io.IOException) { throw Unreachable() }
        if (status != 206 && status != 200) throw ApiError(status, "Range request failed")
        return connection.inputStream.use { it.readBytes() }
    }
}

/*
 * A visitor's view through one link: the root opened with the fragment secret
 * (and the password when the link has one), every node below it under the
 * usual node keys, and content by the link's own download routes. Its keys stay
 * in its own maps, keyed by workspace and node like the Vault's, and never reach
 * the signed-in account's Vault.
 */
class LinkVault(origin: String, url: String, val api: PublicApi = PublicApi(origin)) {
    val token: String
    private val secret: String
    private var link: OpenedLink? = null
    private val nodes = NodeCache { link?.workspaceId }

    init {
        val parts = linkParse(url)
        token = parts.token
        secret = parts.secret
    }

    /* A link made with an older key derivation is refused before anything is derived from it. */
    private fun load(): OpenedLink = link ?: api.openLink(token).also {
        LinkKdf.check(it.kdfVersion)
        checkSuite(it.node.envelopeSuite)
        if (it.node.workspaceId != it.workspaceId) throw ApiError(502, "This link does not match its item.")
        link = it
    }

    fun needsPassword(): Boolean = load().hasPassword

    /* Opens the root: the node key from the secret and password, then its name. */
    fun open(password: String?): Opened {
        val fetched = load()
        val ctx = LinkContext(fetched.workspaceId, fetched.node.id, fetched.keyEpoch, fetched.id)
        val key = linkOpen(ctx, base64urlDecode(fetched.linkEnvelope), base64urlDecode(secret), password, base64urlDecode(fetched.linkSalt))
        val node = fetched.node
        // The link's own key opened, so the password (when it has one) was right: what doesn't open now is the item itself.
        val metadata = try {
            metadataOpen(MetadataContext(node.workspaceId, node.id, node.metadataVersion), key, base64urlDecode(node.metadataEnvelope))
        } catch (_: com.hushos.core.CoreException) {
            throw ItemUnreadable()
        }
        return openedRow(node, metadata, key).also { nodes.put(it, key) }
    }

    private fun open(node: NodeView): Opened {
        checkSuite(node.envelopeSuite)
        // Everything below the root is in the link's workspace; a row naming another is not this link's.
        val ws = load().workspaceId
        if (node.workspaceId != ws) throw ApiError(500, "This item is outside the link.")
        nodes.row(ws, node.id)?.let { return it }
        val parentId = node.parentId ?: throw ApiError(500, "This item is outside the link.")
        val parentKey = nodes.key(ws, parentId) ?: throw ApiError(500, "This item is outside the link.")
        val key = nodeOpen(NodeKeyContext(node.workspaceId, node.id, parentId, node.parentKeyEpoch, node.keyEpoch), parentKey, base64urlDecode(node.keyEnvelope))
        val metadata = metadataOpen(MetadataContext(node.workspaceId, node.id, node.metadataVersion), key, base64urlDecode(node.metadataEnvelope))
        return openedRow(node, metadata, key).also { nodes.put(it, key) }
    }

    /* Every page of a folder, each row opened by itself: one that doesn't open is that row's problem, said in `unread`. */
    fun list(folderId: String): Listed {
        var after: String? = null
        val all = ArrayList<Opened>()
        val unread = ArrayList<NodeView>()
        val ws = load().workspaceId
        // Reached only through a folder this link opened; without its key every row would fail alike.
        if (nodes.key(ws, folderId) == null) throw ApiError(500, "This item is outside the link.")
        do {
            val page = api.linkChildren(token, folderId, after)
            for (child in page.children) try {
                all.add(open(child))
            } catch (_: Exception) {
                if (child.workspaceId == ws) unread.add(child)
            }
            after = page.nextCursor
        } while (after != null)
        return Listed(all.sortedWith(NameOrder.rows), unread)
    }

    private fun openVersion(item: Opened): OpenedVersion {
        val key = nodes.key(item) ?: throw ApiError(500, "Node not opened")
        val current = item.node.currentVersion ?: throw NotFound("This file has no content yet.")
        val v = versionOpen(VersionContext(item.node.workspaceId, item.id, current.id, current.objectId), current.contentSuite, key,
            base64urlDecode(current.contentKeyEnvelope), current.plaintextSize?.toULongOrNull())
        return OpenedVersion(Content(item.node.workspaceId, current.objectId, current.contentSuite, v.key, base64urlDecode(current.contentNonce), v.plaintextSize, v.thumbnailBytes), current.id)
    }

    /* Whether a file's current version opens with its key: one whose name does and whose content doesn't can't be saved either. */
    fun contentOpens(item: Opened): Boolean = item.isFolder || item.node.currentVersion == null ||
        try { openVersion(item); true } catch (_: com.hushos.core.CoreException) { false }

    /* `within`: what everything is written under (ReadableCopy.write). */
    fun download(item: Opened, destination: File, within: (() -> Unit) -> Unit = { it() }, progress: (Float) -> Unit = {}) {
        val v = openVersion(item)
        var url = api.linkVersionUrl(token, v.versionId)
        // Resumable like the drive's own downloads: a dropped chunk is fetched again, a `.part` is continued.
        Resumable.download(destination, v.layout.chunkCount, v.layout.chunkBytes.toLong(), progress = progress, fileSize = v.content.plaintextSize.toLong(),
            onExpired = { url = api.linkVersionUrl(token, v.versionId) }, guard = { step -> var done: Any = Unit; within { done = step() }; done },
        ) { index -> chunkDecrypt(v.content, index, api.range(url, chunkRange(v.content.suite, v.content.plaintextSize, v.content.thumbnailBytes, index))) }
    }

    fun thumbnail(item: Opened): ByteArray? {
        if (!item.hasThumbnail) return null
        val v = openVersion(item)
        if (v.content.thumbnailBytes == 0u) return null
        val url = api.linkThumbnailUrl(token, v.versionId) ?: return null
        return thumbnailDecrypt(v.content, api.range(url, thumbnailRange(v.content.suite, v.content.plaintextSize, v.content.thumbnailBytes)))
    }

    /* Files a report on the linked item, sealing its key to every operator; anonymous. */
    fun report(item: Opened, category: String, reason: String, email: String?): Boolean {
        val nodeKey = nodes.key(item) ?: throw ApiError(500, "Node not opened")
        val body = Reports.body(api.operators(), item, nodeKey, category, reason, email, JSONObject().put("link", token))
        return api.post("/reports", body).optBoolean("duplicate")
    }
}

/*
 * Save to my Drive from a link (DriveViewModel.saveLinkCopy): the item read through the link and uploaded under this
 * account's keys, folders node by node, each record keeping its attributes. A visitor sees no signatures, so everything
 * saved from a link, every folder the save creates included, is signed with the saved statements: no mark, and Info
 * says who saved it and that the original can't be confirmed. What in a folder doesn't open is left out and said
 * (CopiedInPart), the rest saved. `begun`: what an earlier try saved of it, which this one goes on from and adds to.
 */
fun Vault.saveFromLink(link: LinkVault, item: Opened, parent: String, name: String, begun: PasteBegun = PasteBegun()) {
    val left = saveInside(link, item, parent, name, begun)
    if (left > 0) throw CopiedInPart(name, left)
}

/* How many items in it didn't open, so weren't saved. */
private fun Vault.saveInside(link: LinkVault, item: Opened, parent: String, name: String, begun: PasteBegun): Int {
    if (item.isFolder) {
        val made = standing(begun, item.id, parent) ?: createFolder(parent, name, Prior.FROM_LINK, item.metadata.attributes).also { begun.madeFolder(item.id, parent, it.id) }
        val listed = link.list(item.id)
        return listed.unread.size + listed.rows.sumOf {
            if (begun.hasFile(it.id, made.id)) 0 else if (link.contentOpens(it)) saveInside(link, it, made.id, it.name, begun) else 1
        }
    }
    val directory = File(context.cacheDir, "copy-" + java.util.UUID.randomUUID())
    try {
        val file = File(directory, name)
        link.download(item, file)
        upload(file, name, item.metadata.mime, parent, null, makeThumbnail(file, name, item.metadata.mime), Prior.FROM_LINK, item.metadata.attributes)
        begun.madeFile(item.id, parent)
        return 0
    } finally {
        directory.deleteRecursively()
    }
}

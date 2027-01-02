package com.hushos.app.data

import android.content.Context
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.families.FamilyRecords
import com.hushos.app.data.families.FamilySync
import com.hushos.app.data.families.GroupSummary
import com.hushos.app.data.families.GuardDebt
import com.hushos.app.data.families.GroupsApi
import com.hushos.app.data.families.setGroupPin
import com.hushos.app.data.trust.ContactPin
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.familyGuardLeft
import com.hushos.app.data.vault.oweFamilyGuard
import com.hushos.core.AcceptedRosters
import com.hushos.core.AreaGrantContext
import com.hushos.core.AreaKey
import com.hushos.core.GroupAnchor
import com.hushos.core.GroupKind
import com.hushos.core.GroupPin
import com.hushos.core.GroupRole
import com.hushos.core.IdKind
import com.hushos.core.MemberStatus
import com.hushos.core.NodeMetadata
import com.hushos.core.OwnIdentities
import com.hushos.core.Roster
import com.hushos.core.RosterChain
import com.hushos.core.RosterMember
import com.hushos.core.ServedKeys
import com.hushos.core.SignedGroupStatement
import com.hushos.core.acceptRosters
import com.hushos.core.areaGrantSeal
import com.hushos.core.base64urlDecode
import com.hushos.core.base64urlEncode
import com.hushos.core.deviceRemember
import com.hushos.core.groupPublicKey
import com.hushos.core.groupSeedCreate
import com.hushos.core.identityCreate
import com.hushos.core.identityOpen
import com.hushos.core.identityUpgrade
import com.hushos.core.newId
import com.hushos.core.NodeKeyContext
import com.hushos.core.MetadataContext
import com.hushos.core.MetadataStatement
import com.hushos.core.NodeKind
import com.hushos.core.metadataOpen
import com.hushos.core.metadataSeal
import com.hushos.core.metadataSign
import com.hushos.core.nodeWrap
import com.hushos.core.pinAfter
import com.hushos.core.previousRootKeyWrap
import com.hushos.core.rosterNext
import com.hushos.core.GroupKeySealContext
import com.hushos.core.GroupSignature
import com.hushos.core.groupKeySeal
import com.hushos.core.randomBytes
import com.hushos.core.rosterDigest
import com.hushos.core.rosterFirst
import com.hushos.core.rosterSign
import org.json.JSONArray
import org.json.JSONObject
import org.robolectric.RuntimeEnvironment
import java.io.File
import java.security.MessageDigest
import java.util.UUID

/* Base64url of SHA-256, as rosters name ML-DSA and ML-KEM keys. */
fun digest(value: String): String = base64urlEncode(MessageDigest.getInstance("SHA-256").digest(base64urlDecode(value)))

/* An account with an upgraded identity of its own, as the server would serve it. */
fun newPerson(): FakeDrive.Person {
    val id = UUID.randomUUID().toString()
    val root = randomBytes(32u)
    var envelope = identityCreate(id, root, 1uL)
    if (identityOpen(id, root, envelope).identityVersion == 1u) envelope = identityUpgrade(id, root, envelope)
    return FakeDrive.Person(id, envelope, identityOpen(id, root, envelope))
}

fun FakeDrive.Person.servedKeys() = ServedKeys(keys.keyVersion, keys.encryptionPublicKey, keys.signingPublicKey, keys.mlDsaPublicKey!!, keys.kemPublicKey!!)

fun FakeDrive.Person.entry(roles: List<GroupRole>, since: ULong) = RosterMember(id.lowercase(), keys.keyVersion, keys.encryptionPublicKey, keys.signingPublicKey,
    digest(keys.mlDsaPublicKey!!), digest(keys.kemPublicKey!!), MemberStatus.ACTIVE, roles, since)

/*
 * A family as the web makes one, served by FakeDrive (iOS's FamilyFixture): Sam (the creator) signs roster 1 with one
 * family folder, its key and its top folder's key committed, lets the account (Maya, the member) in at roster 2 with a
 * grant of the folder's key, and makes her the organizer at roster 3 (or, on a server's other branch, a guardian). Sam
 * wrote a file into the folder. The group routes (2, 3, 5, 6, 14, 15, 23, 25) are answered from here.
 */
class FamilyFixture(val server: FakeDrive) {
    val creator: FakeDrive.Person = newPerson()
    val member = server.me
    val groupId: String = newId(IdKind.GROUP, creator.id).id
    private val groupSeed = groupSeedCreate()
    private val area = newId(IdKind.WORKSPACE, groupId)
    val workspaceId: String = area.id
    val areaKey = randomBytes(32u)
    private val rootKey = randomBytes(32u)
    private val owner = creator.entry(listOf(GroupRole.BILLING, GroupRole.MEMBERS), 1uL)
    val r1: SignedGroupStatement = rosterSign(rosterFirst(groupId, GroupKind.FAMILY, owner, listOf(AreaKey(workspaceId, areaKey, rootKey)), 2u), groupSeed, creator.keys)
    private fun next(previous: SignedGroupStatement, version: ULong, entry: RosterMember): SignedGroupStatement =
        rosterSign(Roster(groupId, GroupKind.FAMILY, version, rosterDigest(previous.statement), 1uL, creator.id, listOf(owner, entry).sortedBy { it.userId }, emptyList(), 2u),
            groupSeed, creator.keys)
    val r2 = next(r1, 2uL, member.entry(emptyList(), 2uL))
    val r3 = next(r2, 3uL, member.entry(listOf(GroupRole.BILLING), 3uL))
    val r3Fork = next(r2, 3uL, member.entry(listOf(GroupRole.GUARDIAN), 3uL))
    /* Another roster 2 on the same roster 1: what a server shows instead of r2. */
    val r2Other = next(r1, 2uL, member.entry(listOf(GroupRole.GUARDIAN), 2uL))
    val r4Fork = next(r3Fork, 4uL, member.entry(emptyList(), 4uL))
    /* Every signer's ML-DSA key by digest, as route 5 serves them: Sam's, and Maya's once she signs as a manager. */
    val signerKeys get() = listOf(creator, member, server.me).associate { digest(it.keys.mlDsaPublicKey!!) to it.keys.mlDsaPublicKey!! }
    private val grant: ByteArray = run {
        val chain = (acceptRosters(groupId, groupPublicKey(groupSeed), GroupAnchor.CREATED, emptyList(), listOf(r1, r2), emptyList(), signerKeys,
            OwnIdentities(creator.id, listOf(creator.servedKeys())), null) as RosterChain.Accepted).chain
        areaGrantSeal(areaKey, AreaGrantContext(groupId, workspaceId, 1uL, member.id.lowercase(), member.keys.keyVersion, creator.id, 2uL, rosterDigest(r2.statement)),
            chain, area.seed, base64urlDecode(member.keys.kemPublicKey!!), creator.keys)
    }
    val rootId: String = newId(IdKind.NODE, workspaceId).id
    val fileId: String

    init {
        server.seedWorkspace(workspaceId, areaKey, creator)
        server.seedNodeWith(workspaceId, null, "folder", NodeMetadata("Photos", null, null, null, emptyMap()), rootId, rootKey, parentEpoch = 1L, epoch = 1L)
        fileId = server.file(rootId, "Recipes.txt", "marker-family".toByteArray())
        server.extraRoutes = ::route
    }

    // The server's side.
    @Volatile var chain: List<SignedGroupStatement> = listOf(r1, r2)
    /* The family folder's key version route 25 serves, and the grant of it to Maya. */
    @Volatile private var areaVersion = 1L
    @Volatile var grantRow: JSONObject = JSONObject().put("workspaceKeyVersion", 1).put("granteeKeyVersion", member.keys.keyVersion.toLong())
        .put("granterUserId", creator.id).put("rosterVersion", 2).put("rosterDigest", rosterDigest(r2.statement)).put("envelope", base64urlEncode(grant))
    /* The key change route 25 names in the folder: its run id, from the top folder, to this epoch. */
    @Volatile var run: Triple<String, String, Long>? = null
    /* Route 25's `changeSeq` for the folder: a test moves it as the server does for each item given new keys. */
    @Volatile var areaChangeSeq = 1
    /* GET /drive/workspaces/:id/grants of the family folder: its shares and links by item (none unless a test sets them). */
    @Volatile var grants: () -> JSONObject = { JSONObject().put("shares", JSONArray()).put("links", JSONArray()) }
    /* Route 29's top folder's shares, as rotation work serves them (whole, with their records): none unless a test sets them. */
    @Volatile var rootShares: () -> JSONArray = { JSONArray() }
    /* Route 8's seal of the group key to Maya (a manager), or none. */
    @Volatile var keySeal: JSONObject? = null
    /* Route 16: who waits to be let in, as JSON rows. */
    val pendingRows = ServedRows()
    /* Every body routes 17 and 18 were sent, in order, byte for byte. */
    val callBodies = java.util.concurrent.CopyOnWriteArrayList<String>()
    /* How route 17 answers each call, in turn (empty: apply it as the server would). Each sees the body. */
    val admitAnswers = java.util.concurrent.ConcurrentLinkedQueue<(JSONObject) -> Pair<Int, JSONObject>?>()
    /* Routes 11, 13 and 26 (invite, cancel an invitation, turn down): answered with this while set, else taken. */
    @Volatile var manageAnswer: Pair<Int, JSONObject>? = null
    /* Every route 11 body, in order (an invitation the server took keeps the id its statement was signed for). */
    val invites = java.util.concurrent.CopyOnWriteArrayList<JSONObject>()
    /* Route 12: the invitations still open, as JSON rows; route 13 takes one away. */
    val invitationRows = ServedRows()
    /* Route 12's answer instead of the rows (a failure, a lost session), while set. */
    @Volatile var invitationsAnswer: Pair<Int, JSONObject>? = null
    /*
     * Rows a request answered on this thread reads instead of the current ones: a read made before a change whose answer
     * arrives after it (set from FakeDrive.beforeAnswer, which runs on the request's own thread).
     */
    val readBefore = ThreadLocal<List<JSONObject>?>()
    /* Route 16's answer instead of the rows (a failure, a lost session), while set. */
    @Volatile var pendingAnswer: Pair<Int, JSONObject>? = null
    /* Route 22: each grants post (workspace, body), and how it is answered (null: taken). */
    val grantPosts = java.util.concurrent.CopyOnWriteArrayList<Pair<String, String>>()
    @Volatile var grantsAnswer: Pair<Int, JSONObject>? = null

    /* Route 18 (a role change): how each call is answered, in turn (empty: applied as the server would). */
    val memberAnswers = java.util.concurrent.ConcurrentLinkedQueue<(JSONObject) -> Pair<Int, JSONObject>?>()
    /* Every route 18 call, by whom it changes and its body, in order. */
    val memberCalls = java.util.concurrent.CopyOnWriteArrayList<Pair<String, String>>()
    /* A person's name and address as route 3 names them: Grace's, or what FakeDrive.another was given. */
    private fun nameOf(person: FakeDrive.Person) = if (person.id == server.grace.id) "Grace Hopper" else server.others.values.firstOrNull { it.first.id == person.id }?.second ?: "Someone"
    private fun emailOf(person: FakeDrive.Person) = if (person.id == server.grace.id) "grace@example.org" else server.others.entries.firstOrNull { it.value.first.id == person.id }?.key ?: ""

    /* People let in since (route 17): routes 3 and 6 name them and serve their identities beside Sam's and Maya's. */
    val joined = java.util.concurrent.CopyOnWriteArrayList<FakeDrive.Person>()
    /* The successions the chain carries (a manager role taken away replaces the family's key), served on route 5. */
    val successions = java.util.concurrent.CopyOnWriteArrayList<SignedGroupStatement>()

    /* The take-over routes 2 and 3 name, and route 31's answer while set (else it runs, and can be finished at once). */
    @Volatile var takeover: JSONObject? = null
    /* Her roles as route 3 has them, where those are others. */
    @Volatile var detailRoles: List<String>? = null
    @Volatile var askAnswer: Pair<Int, JSONObject>? = null

    /* Route 20's answer: null leaves (and the server then answers not-member), else this refusal. */
    @Volatile var leaveRefusal: Pair<Int, JSONObject>? = null
    /* What each leave asked to end (`endsLapsed`). */
    val leaves = java.util.concurrent.CopyOnWriteArrayList<List<String>>()
    val leaveBodies = java.util.concurrent.CopyOnWriteArrayList<JSONObject>()
    @Volatile var notMember = false
    /* Route 25 lists the family folder (false: deleted elsewhere, the family still listed). */
    @Volatile var areaListed = true
    /* Route 5 serves from version 1 whatever `after` asks (a server rolling back past what the phone holds). */
    @Volatile var ignoringAfter = false
    /* Route 2 lists the family (false: it stopped listing it); `groupsFail` and `rostersFail` answer with a 503. */
    @Volatile var listed = true
    @Volatile var groupsFail = false
    /* The next this many route 5 reads answer 503, then it serves again: a connection that drops for a moment. */
    @Volatile var rosterFailures = 0
    @Volatile var rostersFail = false
    /* Route 6 answers this many more reads, then fails every one with a 503 while it is 0; -1 never fails. */
    @Volatile var identityReadsLeft = -1
    /* The creator's row of route 6 comes without the key a family's key is sealed to. */
    @Volatile var samsRowUnread = false
    @Volatile var groupState = "active"
    /* Maya's roles as route 2 lists them (`members` once Sam makes her a manager). */
    @Volatile var listedRoles: List<String> = emptyList()
    /* The member's self-grant as route 23 stored it, served back on route 25. */
    @Volatile var selfGrant: JSONObject? = null
    /* The node route 25 names as the area's top folder (a server's choice): the family's own unless a test names another. */
    @Volatile var servedRootId: String? = null
    /* Runs as route 5 is answered: another process at work meanwhile. */
    @Volatile var onRosters: (() -> Unit)? = null
    val asked = java.util.concurrent.CopyOnWriteArrayList<String>()

    // Core 5b: removals, marking the departed left, key replacements and folder deletions.
    /* Who has left and isn't marked left yet: route 3 no longer lists them active, the member list still does. */
    @Volatile var leftUnmarked: Set<String> = emptySet()
    /* Route 3's due for a manager: the departed to mark left, folders owed new keys, and who holds whom. */
    @Volatile var dueMarkLeft: List<String> = emptyList()
    /* Route 3's `due.grants`: (workspace id, user id) of members owed a folder's current key. */
    @Volatile var dueGrants: List<Pair<String, String>> = emptyList()
    /* Whether a member list is refused while a folder's key is owed to somebody it has none for, as the server does. */
    @Volatile var asksGrants = false
    @Volatile var dueRotations: List<String> = emptyList()
    /* Route 3's `due.foldIn`: members whose keys aren't the ones the member list names. */
    @Volatile var dueFoldIn: List<String> = emptyList()
    /* Route 28's calls (the run each names), and its answer: null puts the key again. */
    val previousRoots = java.util.concurrent.CopyOnWriteArrayList<String>()
    @Volatile var previousRootRefusal: Pair<Int, JSONObject>? = null
    /* Route 10's calls. */
    val keySuccessions = java.util.Collections.synchronizedList(ArrayList<JSONObject>())
    val holdRows = ServedRows()
    /* Route 27: each hold asked, by whom it holds, and how it is answered while set (else placed). */
    val holdsAsked = java.util.concurrent.CopyOnWriteArrayList<String>()
    @Volatile var holdAnswer: Pair<Int, JSONObject>? = null
    /* The removal preview's plans (route 19, asked first). */
    @Volatile var previewPlans: JSONArray = JSONArray()
    /* The family folder's workspace documents by kind: (version, envelope). */
    val documents = java.util.concurrent.ConcurrentHashMap<String, Pair<Int, String>>()
    /* Document reads so far, and the first one (counted from 1) answered 503 from then on: a read that fails part way. */
    val documentReads = java.util.concurrent.atomic.AtomicInteger()
    @Volatile var documentsFailFrom = Int.MAX_VALUE
    /* Routes 19, 7, 24 and the deletion: each call (its route's last segment, its body) in order, and scripted answers in turn. */
    val rotatingCalls = java.util.concurrent.CopyOnWriteArrayList<Pair<String, String>>()
    val rotatingAnswers = java.util.concurrent.ConcurrentLinkedQueue<(String, JSONObject) -> Pair<Int, JSONObject>?>()

    val summary get() = GroupSummary(groupId, "family", "Lindqvist family", emptyList(), groupState, chain.size.toLong(), 1L)

    /* A tags document sealed under the family folder's first key at `version`, as a member's web wrote it (base64url). */
    fun sealedTags(version: Int, json: String): String = base64urlEncode(com.hushos.core.documentSeal(
        com.hushos.core.DocumentContext(workspaceId, "tags", version.toULong()), areaKey, json))

    /* The family folder's area key now: its first, or the one the last key change made (replaceKeys). */
    @Volatile private var currentAreaKey: ByteArray = areaKey

    /* A tags document as another member's client reads it: opened under the folder's area key now; throws if it isn't. */
    fun openTags(version: Int, envelope: String): String = com.hushos.core.documentOpen(
        com.hushos.core.DocumentContext(workspaceId, "tags", version.toULong()), currentAreaKey, base64urlDecode(envelope))

    /* The same under the family folder's first key, which a key change replaced. */
    fun openTagsUnderFirstKey(version: Int, envelope: String): String = com.hushos.core.documentOpen(
        com.hushos.core.DocumentContext(workspaceId, "tags", version.toULong()), areaKey, base64urlDecode(envelope))

    /* Every document write (PUT) the family folder was sent, as (kind, version it was based on). */
    val documentWrites = java.util.concurrent.CopyOnWriteArrayList<Pair<String, Int>>()

    /* A workspace document of `kind` sealed under the family folder's first key at `version`, as a member's web wrote it. */
    fun sealedDocument(kind: String, version: Int, json: String): String = base64urlEncode(com.hushos.core.documentSeal(
        com.hushos.core.DocumentContext(workspaceId, kind, version.toULong()), areaKey, json))

    /* Maya's pin over `rosters`, as joining on the web left it. */
    fun accepted(rosters: List<SignedGroupStatement>): AcceptedRosters =
        (acceptRosters(groupId, groupPublicKey(groupSeed), GroupAnchor.CREATED, emptyList(), rosters, emptyList(), signerKeys,
            OwnIdentities(member.id.lowercase(), listOf(member.servedKeys())), null) as RosterChain.Accepted).chain

    fun pin(rosters: List<SignedGroupStatement>, checkedAt: String = "2026-10-18T09:00:00.000Z"): GroupPin =
        pinAfter(emptyList(), accepted(rosters), checkedAt)

    /* A check of the family that ended without storing its guard (a newer list's, so nothing stored covers it): owed in `vault`'s session. */
    fun leaveGuardOwed(vault: Vault): GuardDebt = vault.oweFamilyGuard(groupId).also { vault.familyGuardLeft(it, pin(listOf(r1, r2, r3)), accepted(listOf(r1, r2, r3)).pinHistory()) }

    /* The family's pin in the stored settings, as another device saved it. */
    fun storePin(pin: GroupPin) = server.editSettings { it.setGroupPin(groupId, pin) }

    private fun wire(signed: SignedGroupStatement) = JSONObject().put("statement", base64urlEncode(signed.statement))
        .put("signature", JSONObject().put("ed25519", base64urlEncode(signed.signature.ed25519)).put("mlDsa", base64urlEncode(signed.signature.mlDsa)))
        .put("signerSignature", base64urlEncode(signed.signerSignature))

    private fun identity(person: FakeDrive.Person) = JSONObject().put("userId", person.id.lowercase()).put("links", server.memberLinks[person.id.lowercase()] ?: JSONArray())
        .put("identity", person.served.toJson())

    /* Grace or Maya replaced their keys on another device: route 6 serves them, and route 3 tells managers they are due. */
    fun graceReplacesHerKeys() = keysMoved(server.replaceGraceKeys())
    fun mayaReplacedHerKeys() = keysMoved(server.replaceMyKeys())
    fun replacesTheirKeys(email: String) = keysMoved(server.replaceKeysOf(email))
    /* They upgraded to version 3 keys. */
    fun graceUpgrades() = keysMoved(server.upgradeGraceKeys())
    fun mayaUpgraded() = keysMoved(server.upgradeMyKeys())
    /* Grace started her account over: keys no link leads to. */
    fun startsOver(email: String) = keysMoved(server.startOver(email))
    fun graceStartsOver() = run { server.startOverGrace(); keysMoved(server.grace) }
    private fun keysMoved(person: FakeDrive.Person) {
        if (joined.removeIf { it.id == person.id }) joined.add(person)
        dueFoldIn = dueFoldIn + person.id.lowercase()
    }

    private fun notMemberAnswer() = 404 to JSONObject().put("code", "not-member").put("message", "You are not in this group.")

    private fun route(method: String, segments: List<String>, query: Map<String, String>, body: JSONObject): Pair<Int, JSONObject>? {
        val path = segments.joinToString("/")
        if (segments.firstOrNull() == "groups" || path == "drive/spaces" || segments.firstOrNull() == "invitations") asked.add("$method /$path")
        return when {
            method == "GET" && path == "groups" -> when {
                groupsFail -> 503 to JSONObject().put("message", "Drive is temporarily unavailable. Please try again.")
                !listed -> 200 to JSONObject().put("groups", JSONArray())
                else -> 200 to JSONObject().put("groups", JSONArray().put(JSONObject().put("id", groupId).put("kind", "family").put("name", "Lindqvist family")
                    .put("roles", JSONArray(listedRoles)).put("state", groupState).put("rosterVersion", chain.size).put("groupKeyVersion", 1).putOpt("takeover", takeover)))
            }
            method == "GET" && path == "groups/$groupId" -> if (notMember) notMemberAnswer() else 200 to JSONObject()
                .put("due", JSONObject().put("grants", JSONArray(dueGrants.map { (workspace, user) -> JSONObject().put("workspaceId", workspace).put("userId", user) })).put("markLeft", JSONArray(dueMarkLeft)).put("rotations", JSONArray(dueRotations)).put("foldIn", JSONArray(dueFoldIn))
                    .put("holds", JSONArray(holdRows.toList())))
                .putOpt("takeover", takeover)
                .put("head", JSONObject().put("version", chain.size).put("revision", revision).put("groupKeyVersion", successions.size + 1)).put("members", JSONArray()
                .put(JSONObject().put("userId", creator.id).put("name", "Sam Lindqvist").put("email", "sam@example.org").put("state", if (creator.id.lowercase() in leftUnmarked) "left" else "active").put("roles", JSONArray().put("billing").put("members")))
                .put(JSONObject().put("userId", member.id.lowercase()).put("name", "Maya").put("email", "me@example.org").put("state", "active").put("roles", JSONArray(detailRoles ?: listedRoles)))
                .apply { joined.forEach { person -> put(JSONObject().put("userId", person.id.lowercase()).put("name", nameOf(person)).put("email", emailOf(person)).put("state", if (person.id.lowercase() in leftUnmarked) "left" else "active").put("roles", JSONArray())) } })
            method == "GET" && path == "groups/$groupId/rosters" -> {
                if (notMember) return notMemberAnswer()
                if (rostersFail) return 503 to JSONObject().put("message", "Drive is temporarily unavailable. Please try again.")
                if (rosterFailures > 0) { rosterFailures--; return 503 to JSONObject().put("message", "Drive is temporarily unavailable. Please try again.") }
                onRosters?.invoke()
                val after = if (ignoringAfter) 0 else query["after"]?.toInt() ?: 0
                val served = chain
                200 to JSONObject().put("rosters", JSONArray(served.drop(after).map(::wire))).put("successions", JSONArray(successions.toList().map(::wire)))
                    .put("firstKeys", groupPublicKey(groupSeed).let { JSONObject().put("ed25519PublicKey", it.ed25519PublicKey).put("mlDsaPublicKey", it.mlDsaPublicKey) })
                    .put("signerKeys", JSONObject(signerKeys)).put("head", JSONObject().put("version", served.size).put("digest", rosterDigest(served.last().statement)))
                    .put("next", JSONObject.NULL)
            }
            method == "GET" && path == "groups/$groupId/identities" && identityReadsLeft == 0 ->
                503 to JSONObject().put("message", "Drive is temporarily unavailable. Please try again.")
            method == "GET" && path == "groups/$groupId/identities" -> if (notMember) notMemberAnswer() else {
                if (identityReadsLeft > 0) identityReadsLeft--
                200 to JSONObject().put("identities", JSONArray().put(identity(creator).apply { if (samsRowUnread) getJSONObject("identity").remove("kemPublicKey") }).put(identity(server.me)).apply { joined.forEach { put(identity(it)) } }).put("next", JSONObject.NULL)
            }
            method == "PUT" && path == "groups/$groupId/areas/$workspaceId/self-grant" -> { selfGrant = body.getJSONObject("grant"); 200 to JSONObject() }
            method == "GET" && path == "groups/$groupId/key-seal" -> keySeal?.let { 200 to it }
                ?: (409 to JSONObject().put("code", "no-seal").put("message", "Nobody has sealed the current group key to you yet."))
            method == "POST" && path == "groups/$groupId/invitations" -> {
                invites.add(body)
                manageAnswer ?: (201 to JSONObject().put("id", body.optString("id").ifEmpty { UUID.randomUUID().toString() }).put("expiresAt", "2026-11-09T10:00:00.000Z"))
            }
            method == "DELETE" && segments.size == 4 && path.startsWith("groups/$groupId/invitations/") -> manageAnswer
                ?: (200 to JSONObject()).also { invitationRows.removeIf { it.optString("id") == segments[3] } }
            method == "POST" && segments.size == 5 && path.startsWith("groups/$groupId/members/") && segments[4] == "decline" -> manageAnswer ?: (200 to JSONObject())
            method == "GET" && path == "groups/$groupId/invitations" -> invitationsAnswer
                ?: (200 to JSONObject().put("invitations", JSONArray((readBefore.get()?.also { readBefore.remove() } ?: invitationRows).toList())))
            method == "GET" && path == "groups/$groupId/pending" -> pendingAnswer ?: (200 to JSONObject().put("pending", JSONArray(pendingRows.toList())))
            method == "POST" && segments.size == 5 && path.startsWith("groups/$groupId/areas/") && segments[4] == "grants" -> {
                grantPosts.add(segments[3] to body.toString())
                grantsAnswer ?: (200 to JSONObject())
            }
            method == "POST" && segments.size == 5 && path.startsWith("groups/$groupId/members/") && segments[4] == "admit" -> {
                callBodies.add(body.toString())
                // A scripted answer first (another manager's win, a lost answer), else applied as the server would.
                admitAnswers.poll()?.invoke(body)?.let { return it }
                if (notMember) return notMemberAnswer()
                apply(body, segments[3])
            }
            method == "PATCH" && segments.size == 4 && path.startsWith("groups/$groupId/members/") -> {
                if (notMember) return notMemberAnswer()
                memberCalls.add(segments[3] to body.toString())
                memberAnswers.poll()?.invoke(body)?.let { return it }
                apply(body, null)
            }
            method == "POST" && path == "groups/$groupId/leave" -> {
                if (notMember) return notMemberAnswer()
                val ends = body.optJSONArray("endsLapsed")
                leaveBodies.add(JSONObject(body.toString()))
                leaves.add((0 until (ends?.length() ?: 0)).map { ends!!.getString(it) })
                leaveRefusal?.let { return it }
                // Left: from now on the server answers not-member and lists the family nowhere.
                notMember = true
                listed = false
                200 to JSONObject().put("state", "left")
            }
            method == "POST" && segments.size == 5 && path.startsWith("groups/$groupId/members/") && segments[4] == "hold" -> {
                if (notMember) return notMemberAnswer()
                holdsAsked.add(segments[3].lowercase())
                holdAnswer ?: (200 to JSONObject())
            }
            method == "POST" && segments.size == 5 && path.startsWith("groups/$groupId/members/") && segments[4] == "remove-preview" ->
                if (notMember) notMemberAnswer() else 200 to JSONObject().put("plans", previewPlans)
            method == "POST" && segments.size == 5 && path.startsWith("groups/$groupId/members/") && segments[4] == "remove" -> applyRotating("remove", body)
            method == "POST" && path == "groups/$groupId/rosters" -> applyRotating("rosters", body)
            method == "POST" && path == "groups/$groupId/takeover" -> if (notMember) notMemberAnswer() else askAnswer ?: run {
                takeover = JSONObject().put("userId", member.id.lowercase()).put("readyAt", "2026-11-30T09:00:00.000Z")
                200 to takeover!!
            }
            method == "POST" && path == "groups/$groupId/takeover/stop" -> (200 to JSONObject().put("stopped", takeover != null)).also { takeover = null }
            method == "POST" && path == "groups/$groupId/takeover/finish" -> applyRotating("takeover", body).also { (status, _) ->
                if (status == 200) { takeover = null; listedRoles = listOf("members") }
            }
            // Route 10: a new family key on the list there is.
            method == "POST" && path == "groups/$groupId/key-successions" -> {
                keySuccessions.add(body)
                if (body.optLong("expectedRevision", -1) != revision.toLong())
                    return 409 to JSONObject().put("code", "stale").put("message", "Another change to the family landed first.")
                val succession = signedOf(body.getJSONObject("succession"))
                if (runCatching { creatorChain(chain, successions.toList() + succession) }.isFailure)
                    return 400 to JSONObject().put("code", "invalid").put("message", "The change was refused.")
                successions.add(succession)
                standaloneSuccessions++
                keepSeal(body)
                200 to JSONObject().put("head", JSONObject().put("version", chain.size).put("revision", revision))
            }
            // Route 28: a previous top-folder key put again, by the run it names; refused while `previousRootRefusal` says so.
            method == "PUT" && path == "groups/$groupId/areas/$workspaceId/previous-root" -> {
                previousRoots.add(body.getString("rotationId"))
                previousRootRefusal ?: run {
                    val root = server.node(servedRootId ?: rootId)
                    root.previous = root.previous?.copy(first = body.getString("previousRootKeyEnvelope"))
                    200 to JSONObject().put("changeSeq", root.changeSeq)
                }
            }
            method == "POST" && path == "groups/$groupId/areas/$workspaceId/rotations" -> applyRotating("rotations", body)
            method == "POST" && path == "groups/$groupId/areas/$workspaceId/delete" -> applyRotating("delete", body)
            method == "GET" && path == "groups/$groupId/areas/$workspaceId/root" -> if (notMember) notMemberAnswer() else
                200 to server.node(servedRootId ?: rootId).json().put("depth", 0).put("versions", JSONArray()).put("shares", rootShares()).put("links", JSONArray())
            method == "GET" && path == "drive/workspaces/$workspaceId/grants" -> 200 to grants()
            method == "GET" && segments.size == 5 && path.startsWith("drive/workspaces/$workspaceId/documents/") ->
                if (documentReads.incrementAndGet() >= documentsFailFrom) 503 to JSONObject().put("message", "Unavailable.") else 200 to JSONObject().put("document", documents[segments[4]]?.let { (version, envelope) ->
                    JSONObject().put("kind", segments[4]).put("version", version).put("envelope", envelope).put("envelopeSuite", 1)
                } ?: JSONObject.NULL)
            // packages/db putWorkspaceDocument: written one version up only from the version stored, else `stale` (409); a
            // family folder's only when sealed under the area's current key version, else `key-changed` (409).
            method == "PUT" && segments.size == 5 && path.startsWith("drive/workspaces/$workspaceId/documents/") -> {
                val kind = segments[4]
                val based = body.getInt("version")
                documentWrites.add(kind to based)
                val stored = documents[kind]
                if (notMember) notMemberAnswer()
                else if (body.optLong("keyVersion", -1L) != areaVersion) 409 to JSONObject().put("code", "key-changed").put("message", "This folder’s keys changed. Reload to continue.")
                else if ((stored?.first ?: 0) != based) 409 to JSONObject().put("code", "stale").put("message", "Someone saved first.")
                else {
                    documents[kind] = (based + 1) to body.getString("envelope")
                    200 to JSONObject().put("document", JSONObject().put("kind", kind).put("version", based + 1).put("envelope", body.getString("envelope")).put("envelopeSuite", 1))
                }
            }
            method == "GET" && path == "drive/spaces" -> 200 to JSONObject().put("spaces", JSONArray()
                .put(JSONObject().put("space", JSONObject().put("kind", "personal")).put("areas", JSONArray()))
                .apply {
                    if (!notMember) put(JSONObject().put("space", JSONObject().put("kind", "group").put("groupId", groupId).put("name", "Lindqvist family"))
                        .put("areas", JSONArray().apply {
                            if (areaListed) put(JSONObject().put("workspaceId", workspaceId).put("idSeed", area.seed).put("workspaceKeyVersion", areaVersion).put("changeSeq", areaChangeSeq)
                                .put("root", server.node(servedRootId ?: rootId).json())
                                .put("rotation", run?.takeIf { server.running(it.second) }?.let { (id, node, target) -> JSONObject().put("id", id).put("nodeId", node).put("targetEpoch", target) } ?: JSONObject.NULL)
                                .put("selfGrant", selfGrant?.takeIf { it.optLong("workspaceKeyVersion") == areaVersion } ?: JSONObject.NULL)
                                .put("grant", grantRow))
                        }))
                })
            else -> null
        }
    }

    /*
     * Sam changes the family folder's keys with the member list, as a removal does (groups-server 8, option A): roster 3
     * lists the folder at key version 2 with its top folder's new key, Maya gets a grant of version 2, and the top folder
     * is re-keyed at `target` under the new area key, its previous key wrapped under it too; everything below it is still
     * under the old keys, a key change from the top folder for any member to walk. The new chain. `leaving`: who the same
     * member list marks as left, as a removal's does.
     */
    fun replaceKeys(target: Long = 100L, resealDocuments: Boolean = false, leaving: FakeDrive.Person? = null): List<SignedGroupStatement> {
        val held = chain
        val accepted = (acceptRosters(groupId, groupPublicKey(groupSeed), GroupAnchor.CREATED, emptyList(), held, emptyList(), signerKeys,
            OwnIdentities(creator.id, listOf(creator.servedKeys())), null) as RosterChain.Accepted).chain
        val newArea = randomBytes(32u)
        val newRoot = randomBytes(32u)
        val members = accepted.roster().members.map { if (leaving != null && it.userId.equals(leaving.id, ignoreCase = true)) it.copy(status = MemberStatus.LEFT, roles = emptyList()) else it }
        val roster = rosterNext(accepted, members, creator.id, listOf(AreaKey(workspaceId, newArea, newRoot)), null, null)
        val next = rosterSign(roster, groupSeed, creator.keys)
        val chain3 = (acceptRosters(groupId, groupPublicKey(groupSeed), GroupAnchor.CREATED, emptyList(), held + next, emptyList(), signerKeys,
            OwnIdentities(creator.id, listOf(creator.servedKeys())), null) as RosterChain.Accepted).chain
        val version = roster.rosterVersion.toLong()
        val envelope = areaGrantSeal(newArea, AreaGrantContext(groupId, workspaceId, 2uL, member.id.lowercase(), member.keys.keyVersion, creator.id, version.toULong(),
            rosterDigest(next.statement)), chain3, area.seed, base64urlDecode(member.keys.kemPublicKey!!), creator.keys)
        // The top folder at the new keys, its name sealed again and signed by Sam; the old key kept for its children.
        val node = server.node(rootId)
        server.keepPreviousKey(rootId)
        val oldKey = server.keyOf(rootId)
        val name = metadataOpen(MetadataContext(workspaceId, rootId, node.metadataVersion.toULong()), oldKey, base64urlDecode(node.metadataEnvelope))
        val sealed = metadataSeal(MetadataContext(workspaceId, rootId, node.metadataVersion.toULong()), newRoot, name)
        node.previous = Triple(base64urlEncode(previousRootKeyWrap(NodeKeyContext(workspaceId, rootId, workspaceId, 2uL, node.keyEpoch.toULong()), newArea, oldKey)), node.keyEpoch, 2L)
        node.keyEnvelope = base64urlEncode(nodeWrap(NodeKeyContext(workspaceId, rootId, workspaceId, 2uL, target.toULong()), newArea, newRoot))
        node.keyEpoch = target
        node.parentKeyEpoch = 2L
        node.metadataEnvelope = base64urlEncode(sealed)
        node.signature = base64urlEncode(metadataSign(creator.keys.signingSeed, MetadataStatement(workspaceId, rootId, NodeKind.FOLDER, node.metadataVersion.toULong()), sealed))
        node.signer = creator.id
        server.seedWorkspace(workspaceId, newArea, creator)
        // The roster call carries every document of the folder opened under the old key and sealed under the new one, stored
        // at its next version in the same transaction (the core's area_rotation_body, packages/db's rotation).
        if (resealDocuments) for ((kind, stored) in documents.entries.toList()) {
            val context = { version: Int -> com.hushos.core.DocumentContext(workspaceId, kind, version.toULong()) }
            val text = com.hushos.core.documentOpen(context(stored.first), currentAreaKey, base64urlDecode(stored.second))
            documents[kind] = (stored.first + 1) to base64urlEncode(com.hushos.core.documentSeal(context(stored.first + 1), newArea, text))
        }
        currentAreaKey = newArea
        server.touch(rootId)
        server.startRun(rootId, target)
        areaVersion = 2L
        grantRow = JSONObject().put("workspaceKeyVersion", 2).put("granteeKeyVersion", member.keys.keyVersion.toLong()).put("granterUserId", creator.id)
            .put("rosterVersion", version).put("rosterDigest", rosterDigest(next.statement)).put("envelope", base64urlEncode(envelope))
        run = Triple(UUID.randomUUID().toString(), rootId, target)
        chain = held + next
        return chain
    }

    /*
     * A roster call applied as the server applies it: refused as `stale` unless it was built at the head's revision, then
     * its roster appended to the chain and the person let in.
     */
    fun apply(body: JSONObject, userId: String?): Pair<Int, JSONObject> {
        val next = signedOf(body.getJSONObject("roster"))
        // A call the server took already, sent again (its answer was lost): answered with the head, as the server replays it.
        if (chain.any { it.statement.contentEquals(next.statement) })
            return 200 to JSONObject().put("head", JSONObject().put("version", chain.size).put("revision", revision))
        if (body.optLong("expectedRevision", -1) != revision.toLong())
            return 409 to JSONObject().put("code", "stale").put("message", "Another change to the family landed first.")
        val succession = body.optJSONObject("succession")?.let(::signedOf)
        // The roster (and its succession) must follow the head it names (the server's verify; `invalid`/`roster-chain` otherwise).
        if (runCatching { creatorChain(chain + next, successions.toList() + listOfNotNull(succession)) }.isFailure)
            return 400 to JSONObject().put("code", "invalid").put("message", "The change was refused.").put("data", JSONObject().put("reason", "roster-chain"))
        chain = chain + next
        succession?.let(successions::add)
        keepSeal(body)
        if (userId == null) return 200 to JSONObject().put("head", JSONObject().put("version", chain.size).put("revision", revision))
        (listOf(server.grace) + server.others.values.map { it.first }).firstOrNull { it.id.equals(userId, ignoreCase = true) }?.let(joined::add)
        pendingRows.removeIf { it.optString("userId").equals(userId, ignoreCase = true) }
        return 200 to JSONObject().put("head", JSONObject().put("version", chain.size).put("revision", revision))
    }

    /*
     * A Core 5b call applied as the server applies it (writeChain with its rotations, applyRotation): a scripted answer
     * first; a resend answered as a replay; `stale` unless built at the head; each rotation's top folder, epoch and
     * documents checked against what is stored (`root-moved`, `epoch-stale`, `document-stale`), the roster checked as every
     * member checks it; then the roster appended, people it marks left gone, each rotated folder at its new version (its
     * top folder re-keyed at the target with its old key kept as the previous one, its documents at their next version,
     * Maya's grant and self-grant of the new key served), and a deleted folder no longer listed.
     */
    private fun applyRotating(kind: String, body: JSONObject): Pair<Int, JSONObject> {
        val answer = applyRotatingNow(kind, body)
        if (repliesLost > 0) {
            repliesLost--
            return 503 to JSONObject().put("message", "Unavailable.")
        }
        return answer
    }

    /*
     * Chain writes that aren't member lists (a group key's standalone succession, a manager leaving): each moves the
     * server's chain revision, which every call names (`expectedRevision`), past the member list's version.
     */
    @Volatile var standaloneSuccessions = 0
    val revision get() = chain.size + standaloneSuccessions

    /* The next this many 5b calls are applied (or answered) as usual, and their replies lost: the phone hears a 503. */
    @Volatile var repliesLost = 0

    private fun applyRotatingNow(kind: String, body: JSONObject): Pair<Int, JSONObject> {
        if (notMember) return notMemberAnswer()
        rotatingCalls.add(kind to body.toString())
        rotatingAnswers.poll()?.invoke(kind, body)?.let { return it }
        val next = signedOf(body.getJSONObject("roster"))
        val head = 200 to JSONObject().put("head", JSONObject().put("version", chain.size).put("revision", revision))
        if (chain.any { it.statement.contentEquals(next.statement) }) return head
        if (body.optLong("expectedRevision", -1) != revision.toLong())
            return 409 to JSONObject().put("code", "stale").put("message", "Another change to the family landed first.")
        val wires = (body.optJSONArray("rotations")?.let { list -> (0 until list.length()).map(list::getJSONObject) }.orEmpty()) +
            listOfNotNull(body.optJSONObject("rotation"))
        val root = server.node(servedRootId ?: rootId)
        for (wire in wires) {
            if (wire.getString("workspaceId") != workspaceId || wire.getJSONObject("root").getString("id") != root.id)
                return 400 to JSONObject().put("code", "invalid").put("message", "The change was refused.").put("data", JSONObject().put("reason", "rotation-root"))
            if (wire.getJSONObject("root").getInt("changeSeq") != root.changeSeq)
                return 409 to JSONObject().put("code", "root-moved").put("message", "The folder changed.")
            if (wire.getLong("targetEpoch") <= root.keyEpoch)
                return 409 to JSONObject().put("code", "epoch-stale").put("message", "Draw a new epoch.")
            val sent = wire.getJSONArray("documents").let { list -> (0 until list.length()).map(list::getJSONObject) }.associate { it.getString("kind") to it.getInt("version") }
            val stale = documents.filter { (kind, stored) -> sent[kind] != stored.first }.keys.sorted()
            if (stale.isNotEmpty() || sent.keys.any { !documents.containsKey(it) })
                return 409 to JSONObject().put("code", "document-stale").put("message", "A document changed.").put("data", JSONObject()
                    .put("workspaceId", workspaceId).put("kind", stale.firstOrNull() ?: sent.keys.first())
                    .put("stale", JSONArray((stale.ifEmpty { sent.keys.filter { !documents.containsKey(it) } }).map { JSONObject().put("workspaceId", workspaceId).put("kind", it) })))
        }
        // A take-over's own statement travels where a succession does.
        val succession = (body.optJSONObject("succession") ?: body.optJSONObject("takeover"))?.let(::signedOf)
        val after = runCatching { creatorChain(chain + next, successions.toList() + listOfNotNull(succession)) }.getOrNull()
            ?: return 400 to JSONObject().put("code", "invalid").put("message", "The change was refused.").put("data", JSONObject().put("reason", "roster-chain"))
        if (asksGrants) {
            val given = body.optJSONArray("grants")?.let { list -> (0 until list.length()).map { list.getJSONObject(it).getString("granteeUserId").lowercase() } }.orEmpty()
            val owed = dueGrants.filter { it.second.lowercase() !in given }
            if (owed.isNotEmpty()) return 409 to JSONObject().put("code", "grants-due").put("message", "Some members are still missing grants.").put("data",
                JSONObject().put("missing", JSONArray(owed.map { (workspace, user) -> JSONObject().put("workspaceId", workspace).put("userId", user) })))
            dueGrants = emptyList()
        }
        chain = chain + next
        succession?.let(successions::add)
        keepSeal(body)
        // Whoever the roster marks left is out: route 3 and 6 no longer name them, and nothing is due for them.
        val gone = after.roster().members.filter { it.status == MemberStatus.LEFT }.map { it.userId.lowercase() }.toSet()
        joined.removeIf { it.id.lowercase() in gone }
        dueMarkLeft = dueMarkLeft.filter { it.lowercase() !in gone }
        val served = (joined.toList() + server.me).associate { it.id.lowercase() to it.keys.keyVersion }
        dueFoldIn = dueFoldIn.filter { id -> after.roster().members.any { it.userId == id && it.status == MemberStatus.ACTIVE && it.keyVersion != served[id] } }
        for (wire in wires) {
            val to = wire.getLong("toVersion")
            val target = wire.getLong("targetEpoch")
            val sent = wire.getJSONObject("root")
            val rotated = sent.getJSONObject("rotated")
            root.previous = Triple(wire.getString("previousRootKeyEnvelope"), root.keyEpoch, to)
            root.keyEnvelope = sent.getString("keyEnvelope")
            root.keyEpoch = target
            root.parentKeyEpoch = to
            val rekey = rotated.optJSONObject("metadataRekey")
            root.metadataRekey = rekey?.let {
                JSONObject().put("origin", JSONObject(root.metadataRekey?.getJSONObject("origin")?.toString() ?: JSONObject().put("envelope", root.metadataEnvelope)
                    .put("signer", JSONObject().put("id", root.signer)).put("signature", root.signature).toString()).put("keyEnvelope", it.getString("originKeyEnvelope")))
                    .put("signature", it.getString("signature"))
            }
            root.metadataEnvelope = rotated.getString("metadataEnvelope")
            root.signature = if (rotated.isNull("metadataSignature")) "" else rotated.getString("metadataSignature")
            root.signer = member.id.lowercase()
            server.touch(root.id)
            val docs = wire.getJSONArray("documents")
            for (i in 0 until docs.length()) docs.getJSONObject(i).let { documents[it.getString("kind")] = (it.getInt("version") + 1) to it.getString("envelope") }
            areaVersion = to
            selfGrant = wire.getJSONObject("selfGrant")
            val grants = body.optJSONArray("grants")?.let { list -> (0 until list.length()).map(list::getJSONObject) }.orEmpty()
            grants.firstOrNull { it.getString("granteeUserId").equals(member.id, ignoreCase = true) && it.getLong("workspaceKeyVersion") == to }?.let { mine ->
                grantRow = JSONObject().put("workspaceKeyVersion", to).put("granteeKeyVersion", mine.getLong("granteeKeyVersion")).put("granterUserId", member.id.lowercase())
                    .put("rosterVersion", mine.getLong("rosterVersion")).put("rosterDigest", mine.getString("rosterDigest")).put("envelope", mine.getString("envelope"))
            }
        }
        if (kind == "delete") areaListed = false
        dueRotations = dueRotations.filter { ws -> wires.none { it.getString("workspaceId") == ws } }
        return 200 to JSONObject().put("head", JSONObject().put("version", chain.size).put("revision", revision))
    }

    /* The family's new key, sealed to Maya: what route 8 serves her from now on. */
    private fun keepSeal(body: JSONObject) {
        val seals = body.optJSONArray("seals") ?: return
        val mine = (0 until seals.length()).map(seals::getJSONObject).firstOrNull { it.optString("holderUserId").equals(member.id, ignoreCase = true) } ?: return
        keySeal = JSONObject(mine.toString()).put("sealerUserId", member.id.lowercase()).apply { remove("holderUserId") }
    }

    private fun signedOf(wire: JSONObject): SignedGroupStatement {
        val signature = wire.getJSONObject("signature")
        return SignedGroupStatement(base64urlDecode(wire.getString("statement")),
            GroupSignature(base64urlDecode(signature.getString("ed25519")), base64urlDecode(signature.getString("mlDsa"))),
            base64urlDecode(wire.getString("signerSignature")))
    }

    /* The chain as Sam's device accepted it: what his next roster is built over. */
    fun creatorChain(rosters: List<SignedGroupStatement> = chain, successions: List<SignedGroupStatement> = this.successions.toList()): AcceptedRosters =
        (acceptRosters(groupId, groupPublicKey(groupSeed), GroupAnchor.CREATED, emptyList(), rosters, successions, signerKeys,
            OwnIdentities(creator.id, listOf(creator.servedKeys())), null) as RosterChain.Accepted).chain

    /*
     * Sam makes Maya a manager (roster 3, after her admission at 2) and seals the family's key to her: what she needs to
     * let anyone in. The chain from there.
     */
    fun mayaManages(organizer: Boolean = false): List<SignedGroupStatement> {
        val accepted = creatorChain(listOf(r1, r2))
        // As organizer, Maya holds billing as well and Sam keeps managing: what she hands over.
        val members = accepted.roster().members.map {
            when {
                it.userId == member.id.lowercase() -> it.copy(roles = if (organizer) listOf(GroupRole.BILLING, GroupRole.MEMBERS) else listOf(GroupRole.MEMBERS))
                organizer -> it.copy(roles = listOf(GroupRole.MEMBERS))
                else -> it
            }
        }
        val r3m = rosterSign(rosterNext(accepted, members, creator.id, null, null, null), groupSeed, creator.keys)
        chain = listOf(r1, r2, r3m)
        listedRoles = if (organizer) listOf("billing", "members") else listOf("members")
        val head = creatorChain()
        val sealed = groupKeySeal(groupSeed, GroupKeySealContext(groupId, 1uL, member.id.lowercase(), member.keys.keyVersion, creator.id, 3uL,
            rosterDigest(r3m.statement)), head, base64urlDecode(member.keys.kemPublicKey!!), creator.keys)
        keySeal = JSONObject().put("groupKeyVersion", 1).put("holderKeyVersion", member.keys.keyVersion.toLong()).put("sealerUserId", creator.id)
            .put("rosterVersion", 3).put("rosterDigest", rosterDigest(r3m.statement)).put("envelope", base64urlEncode(sealed))
        return chain
    }

    /* Sam, on his own device, moves billing from `from` (Maya unless named) to `userId`: a handover another device made meanwhile. */
    fun samMovesBilling(userId: String, from: String = member.id) {
        val accepted = creatorChain()
        val members = accepted.roster().members.map {
            when {
                it.userId.equals(userId, ignoreCase = true) -> it.copy(roles = (it.roles + GroupRole.BILLING).distinct().sortedBy { role -> role.ordinal })
                it.userId.equals(from, ignoreCase = true) -> it.copy(roles = it.roles - GroupRole.BILLING)
                else -> it
            }
        }
        chain = chain + rosterSign(rosterNext(accepted, members, creator.id, null, null, null), groupSeed, creator.keys)
    }

    /* Sam, on his own device, sets who may share from the family's folders. */
    fun samSetsSharing(policy: com.hushos.core.SharingPolicy) {
        val accepted = creatorChain()
        chain = chain + rosterSign(rosterNext(accepted, accepted.roster().members, creator.id, null, null, null,
            mapOf("sharing" to com.hushos.core.sharingPolicyValue(policy))), groupSeed, creator.keys)
    }

    /* Sam, on his own device, names `userId` the stand-in. */
    fun samNamesStandIn(userId: String) {
        val accepted = creatorChain()
        chain = chain + rosterSign(rosterNext(accepted, accepted.roster().members, creator.id, null, null, null, mapOf("standIn" to userId.lowercase())), groupSeed, creator.keys)
    }

    /* Sam, on his own device, lets `userId` manage the family. */
    fun samGivesManaging(userId: String) {
        val accepted = creatorChain()
        val members = accepted.roster().members.map { if (it.userId.equals(userId, ignoreCase = true)) it.copy(roles = listOf(GroupRole.MEMBERS)) else it }
        chain = chain + rosterSign(rosterNext(accepted, members, creator.id, null, null, null), groupSeed, creator.keys)
    }

    /* Sam, on his own device, gives `userId` billing: another manager's handover landing meanwhile. */
    fun samGivesBilling(userId: String) {
        val accepted = creatorChain()
        val members = accepted.roster().members.map {
            if (it.userId.equals(userId, ignoreCase = true)) it.copy(roles = (it.roles + GroupRole.BILLING).distinct().sortedBy { role -> role.ordinal }) else it
        }
        chain = chain + rosterSign(rosterNext(accepted, members, creator.id, null, null, null), groupSeed, creator.keys)
    }

    /* Sam, on his own device, takes managing the family from Maya. */
    fun samTakesManaging() {
        val accepted = creatorChain()
        val members = accepted.roster().members.map { if (it.userId.equals(member.id, ignoreCase = true)) it.copy(roles = emptyList()) else it }
        chain = chain + rosterSign(rosterNext(accepted, members, creator.id, null, null, null), groupSeed, creator.keys)
    }

    /* Sam, on his own device, takes managing from Maya and lets only managers share: what her phone hasn't checked yet. */
    fun samKeepsSharingToManagers() {
        val accepted = creatorChain()
        val members = accepted.roster().members.map { if (it.userId.equals(member.id, ignoreCase = true)) it.copy(roles = emptyList()) else it }
        chain = chain + rosterSign(rosterNext(accepted, members, creator.id, null, null, null, mapOf("sharing" to "managers")), groupSeed, creator.keys)
    }

    /* Sam, on his own device, lets `person` in for the first time, with no roles. */
    fun samLetsIn(person: FakeDrive.Person) {
        val accepted = creatorChain()
        val members = (accepted.roster().members + person.entry(emptyList(), accepted.roster().rosterVersion + 1uL)).sortedBy { it.userId }
        chain = chain + rosterSign(rosterNext(accepted, members, creator.id, null, null, null), groupSeed, creator.keys)
        joined.add(person)
    }

    /* Sam, on his own device, marks `person`, who left, as left (the folder's keys aside: the next key change's). */
    fun samMarksLeft(person: FakeDrive.Person) {
        replaceKeys(target = 7_000L, resealDocuments = true, leaving = person)
        joined.removeIf { it.id.equals(person.id, ignoreCase = true) }
    }

    /* Sam, on his own device, lets `person` (marked left) in again: a new membership, active with no roles. */
    fun samLetsInAgain(person: FakeDrive.Person) {
        val accepted = creatorChain()
        val members = accepted.roster().members.map {
            if (it.userId.equals(person.id, ignoreCase = true)) it.copy(status = MemberStatus.ACTIVE, roles = emptyList()) else it
        }
        chain = chain + rosterSign(rosterNext(accepted, members, creator.id, null, null, null), groupSeed, creator.keys)
        joined.add(person)
    }

    /*
     * Sam, on his device, continues with `person`'s changed account: their entry now names their new keys, with `roles`
     * (another manager's account-change continuation, which can also take a role away).
     */
    fun samContinuesWith(person: FakeDrive.Person, roles: List<GroupRole>) {
        val accepted = creatorChain()
        val members = accepted.roster().members.map {
            if (it.userId.equals(person.id, ignoreCase = true)) person.entry(roles, it.sinceVersion).copy(status = it.status) else it
        }
        chain = chain + rosterSign(rosterNext(accepted, members, creator.id, null, null, null), groupSeed, creator.keys)
    }

    /* Sam changes the member list himself (a roster that only re-signs it): what another manager's win looks like. */
    fun samChangesTheList() {
        val accepted = creatorChain()
        chain = chain + rosterSign(rosterNext(accepted, accepted.roster().members, creator.id, null, null, null), groupSeed, creator.keys)
    }

    /* Maya's own words check of `person`: a verified pin of the keys HushOS serves for them now, in her settings. */
    fun verifyPin(person: FakeDrive.Person, email: String, name: String) =
        server.editSettings { it.pin(ContactPin.ofServed(person.id, email, name, person.served, "2026-11-03T00:00:00.000Z")!!) }

    /* `person` accepted an invitation and waits to be let in (route 16), with the identity HushOS serves for them now. */
    fun waiting(person: FakeDrive.Person, email: String, name: String) {
        pendingRows.add(JSONObject().put("userId", person.id.lowercase()).put("name", name).put("email", email).put("roles", JSONArray())
            .put("acceptedAt", "2026-11-02T10:00:00.000Z").put("identity", person.served.toJson()).put("inFamily", false))
    }

    /* Route 16 serves `invitation` (id, invitedBy, statement, signature) with `person`'s row: the invitation they accepted. */
    fun accepted(person: FakeDrive.Person, invitation: JSONObject) {
        pendingRows.edit({ it.optString("userId").equals(person.id, ignoreCase = true) }) { it.put("invitation", invitation) }
    }

    /* Route 16's invitation from what route 11 was sent, invited by Maya (this phone's account). */
    fun served(sent: JSONObject): JSONObject = JSONObject().put("id", sent.getString("id")).put("invitedBy", member.id.lowercase())
        .put("statement", sent.getString("statement")).put("signature", sent.getString("signature"))

    /* Maya's phone: a vault signed in to the server, its sync over its own records folder (a relaunch passes the same one). */
    /* `now`: the phone's clock (an invitation's expiry is judged by it). */
    fun phone(records: File = File(RuntimeEnvironment.getApplication().cacheDir, "family-records-" + UUID.randomUUID()),
              now: () -> java.time.Instant = { java.time.Instant.now() }): Phone {
        val context: Context = RuntimeEnvironment.getApplication()
        val vault = Vault(context, DriveApi(Shared.session(context)!!))
        return Phone(vault, FamilySync(vault, GroupsApi(vault.api.session), FamilyRecords(records), now).apply { resendPause = {} }, records)
    }

    class Phone(val vault: Vault, val sync: FamilySync, val folder: File) {
        val records get() = sync.records
    }

    companion object {
        /*
         * Route 18 is a PATCH, which Android's HttpURLConnection sends and the JVM's refuses: the test JVM is taught it
         * (its list of methods, opened by build.gradle.kts's --add-opens), so role changes run here as on a phone.
         */
        fun allowPatch() {
            val field = java.net.HttpURLConnection::class.java.getDeclaredField("methods").apply { isAccessible = true }
            @Suppress("UNCHECKED_CAST") val methods = field.get(null) as Array<String>
            if ("PATCH" !in methods) methods[methods.indexOf("TRACE")] = "PATCH"
        }

        /* The account signed in on this test's phone, as the other vault tests sign in. */
        fun signIn(server: FakeDrive, prefs: String) {
            val context: Context = RuntimeEnvironment.getApplication()
            Shared::class.java.getDeclaredField("opened").apply { isAccessible = true }.set(null, context.getSharedPreferences(prefs, Context.MODE_PRIVATE))
            Shared.writeSession(context, Shared.Session(server.origin, server.token, server.userId, "me@example.org"))
            Shared.writeDevice(context, deviceRemember(server.userId, server.accountKey, 1uL, 1uL, UUID.randomUUID().toString()))
        }
    }
}

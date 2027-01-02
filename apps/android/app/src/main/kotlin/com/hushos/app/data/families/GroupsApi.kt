package com.hushos.app.data.families

import com.hushos.app.data.drive.CLIENT_HEADER
import com.hushos.app.data.drive.GrantView
import com.hushos.app.data.drive.NodeView
import com.hushos.app.data.drive.NotAuthenticated
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.drive.asJson
import com.hushos.app.data.platform.AppLinks
import com.hushos.app.data.vault.RotationWorkNode
import com.hushos.core.GroupPublicKey
import com.hushos.core.GroupSignature
import com.hushos.core.IdentityLink
import com.hushos.core.ServedKeys
import com.hushos.core.SignedGroupStatement
import com.hushos.core.WorkspaceGrant
import com.hushos.core.base64urlDecode
import com.hushos.core.identityLinksRead
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder

/*
 * The group routes a member reads (docs/groups-server.md 4; iOS's GroupsAPI.swift, the web's lib/groups/api.ts): the
 * account's families (2), one family with its members (3), the member list a page at a time (5), every member's identity
 * and succession links (6), every space the account can open (25), the invitation opened and accepted (14, 15) and this
 * account's self-grant of a family folder (23). Nothing here is trusted until the core has accepted it (FamilySync).
 */

/*
 * A refusal with what decides it: the status, the server's code and its words. Status 0 is no answer at all (an unknown
 * outcome, never a refusal). Only 404 `not-member` lets a client wipe a family (groups-server 0.9).
 */
class GroupsApiError(
    val status: Int, val code: String?, message: String,
    /* The caller's own family an `in-family` refusal names (`data.family`). */
    val family: Invitation.Family? = null,
    /* `data.reason` and `data.invitee`. */
    val reason: String? = null, val invitee: Boolean = false,
    /* The plans an `ends-lapsed` refusal names (`data.plans`): they end at once when this person goes. */
    val plans: List<FamilyLapsedPlan> = emptyList(),
    /* The app is below the server's minimum. Only a read is refused with 426 for that alone; a write's names what that write needs. */
    val outdated: Boolean = false,
    /* No answer, but something came: a page of something in between (a Wi-Fi sign-in). */
    val page: Boolean = false,
    /* All of what the server said beside its words (`FilesWaiting`). */
    val data: JSONObject? = null,
) : Exception(message) {
    val isNotMember: Boolean get() = status == 404 && code == "not-member"

    /* What the families screens say, as the web's errorCopy words it for a read. */
    val words: String get() = when {
        status == 0 -> NO_ANSWER
        outdated -> com.hushos.app.data.platform.Problems.UPDATE
        // Before the code: a server without families, or without this part of them, needs its own update, not this app's.
        status == 501 -> "Families aren’t available on this server."
        code == "not-member" -> "You’re not in this family any more."
        code == "rate-limited" -> "Too many tries. Try again later."
        code == "unsupported" -> "Update HushOS to do this."
        else -> "Something went wrong. Try again in a moment."
    }

    companion object {
        const val NO_ANSWER = "Couldn’t reach HushOS. Check your connection and try again."

        fun refusal(status: Int, text: String, read: Boolean = false): GroupsApiError {
            val body = runCatching { JSONObject(text) }.getOrNull()
            val data = body?.optJSONObject("data")
            val family = data?.optJSONObject("family")?.let { f ->
                val id = f.optString("groupId").ifEmpty { null }
                val name = f.optString("name").ifEmpty { null }
                if (id != null && name != null) Invitation.Family(id, name) else null
            }
            val code = body?.optString("code")?.takeIf { com.hushos.app.data.drive.ownRefusal(body) }
            return GroupsApiError(status, code, body?.optString("message")?.ifEmpty { null } ?: "Please try again.",
                family, data?.optString("reason")?.ifEmpty { null }, data?.optBoolean("invitee") == true, FamilyLapsedPlan.listIn(data), outdated = status == 426 && read && code != null, data = data)
        }
    }
}

/* A family plan someone pays for that gives nothing now (the web's LapsedPlanNamed): unpaid, or paused. */
data class FamilyLapsedPlan(val id: String, val name: String, val paused: Boolean) {
    companion object {
        /* `data.plans` of an `ends-lapsed` refusal, each with an id and a name (the web's lapsedPlansIn). */
        fun listIn(data: JSONObject?): List<FamilyLapsedPlan> = data?.optJSONArray("plans").objects().mapNotNull { plan ->
            val id = plan.optString("id").ifEmpty { return@mapNotNull null }
            val name = plan.optString("name").ifEmpty { return@mapNotNull null }
            FamilyLapsedPlan(id, name, plan.optString("standing") == "paused")
        }

        /*
         * What ends when the person who pays for these plans leaves, every plan named (the web's lapsedEndsWords, the
         * leaver's own case).
         */
        fun endsWhenYouLeave(family: String, plans: List<FamilyLapsedPlan>): String {
            val several = plans.size > 1
            val names = plans.joinToString(" and ") { word(it.name) } + if (several) " plans" else " plan"
            val how = if (several) "which give nothing now" else if (plans.firstOrNull()?.paused == true) "which is paused" else "whose payment didn’t go through"
            return "The $names for $family, which you pay for and $how, ${if (several) "end" else "ends"} at once when you leave. Nothing is refunded."
        }

        /*
         * What ends when the person removed pays for these plans, every plan named (the web's lapsedEndsWords, a removal's
         * case): `who` is their first name.
         */
        fun endsWhenRemoved(family: String, plans: List<FamilyLapsedPlan>, who: String): String {
            val several = plans.size > 1
            val names = plans.joinToString(" and ") { word(it.name) } + if (several) " plans" else " plan"
            val how = if (several) "which give nothing now" else if (plans.firstOrNull()?.paused == true) "which is paused" else "whose payment didn’t go through"
            return "$who pays for the $names for $family, $how. ${if (several) "They end" else "It ends"} at once when they’re removed. Nothing is refunded."
        }

        /* "Family Pro (monthly)" is "Family Pro"; "Family plan" is "Family", as "…’s Family plan". */
        private fun word(productName: String) =
            productName.replace(Regex("\\s*\\((monthly|yearly|annual)\\)\\s*$", RegexOption.IGNORE_CASE), "").replace(Regex("\\s+plan$", RegexOption.IGNORE_CASE), "")
    }
}

/* Route 14's answer: an invitation as the server describes it to the signed-in invitee. */
data class Invitation(
    /* The invitee's own family (one per account): they leave it before they can accept. */
    val inFamily: Family?, val invitationId: String, val groupId: String, val kind: String, val name: String,
    val inviter: Inviter?, val expiresAt: String,
) {
    data class Family(val groupId: String, val name: String)
    data class Inviter(val id: String, val name: String, val email: String?)

    companion object {
        fun from(json: JSONObject) = Invitation(
            json.optJSONObject("inFamily")?.let { Family(it.getString("groupId"), it.getString("name")) },
            json.getString("invitationId"), json.getString("groupId"), json.getString("kind"), json.getString("name"),
            json.optJSONObject("inviter")?.let { Inviter(it.getString("id"), it.getString("name"), if (it.isNull("email")) null else it.optString("email").ifEmpty { null }) },
            json.getString("expiresAt"),
        )
    }
}

/* The family's stand-in taking it over (docs/groups-design.md 3.7): who, and from when they can, as the server has it now. */
data class FamilyTakeover(val userId: String, val readyAt: String) {
    /* In milliseconds since 1970; null when it doesn't read. */
    val ready: Long? get() = runCatching { java.time.Instant.parse(readyAt).toEpochMilli() }.getOrNull()

    companion object {
        /* None from a server from before. */
        fun from(json: JSONObject?): FamilyTakeover? = json?.let { FamilyTakeover(it.optString("userId"), it.optString("readyAt")) }?.takeIf { FamilyRecords.valid(it.userId.lowercase()) }
    }
}

/* Route 2's row: one family this account accepted an invitation to (`accepted`, waiting to be let in) or is in (`active`). */
data class GroupSummary(val id: String, val kind: String, val name: String, val roles: List<String>, val state: String, val rosterVersion: Long, val groupKeyVersion: Long,
    /* While one runs. */
    val takeover: FamilyTakeover? = null) {
    companion object {
        fun from(json: JSONObject) = GroupSummary(
            json.getString("id"), json.getString("kind"), json.getString("name"), json.optJSONArray("roles").strings(), json.getString("state"),
            json.optLong("rosterVersion"), json.optLong("groupKeyVersion"), FamilyTakeover.from(json.optJSONObject("takeover")),
        )
    }
}

/*
 * Route 3: the family's members as the server names them (rosters carry no names), and the head's revision a roster call
 * is built against (0 when the server sent none).
 */
data class GroupDetail(val members: List<Member>, val revision: Long? = null, val headVersion: Long? = null, val due: Due? = null, val seats: Seats? = null,
    /* The family key's version: its own change moves this and the revision, and makes no list. */
    val headKeyVersion: Long? = null, val takeover: FamilyTakeover? = null) {
    data class Member(val userId: String, val name: String, val email: String?, val state: String, val roles: List<String>)

    /* The family's places: taken, and how many it has. */
    data class Seats(val used: Int, val limit: Int) {
        companion object {
            fun from(json: JSONObject?): Seats? = json?.takeIf { it.opt("used") is Int && it.opt("limit") is Int }?.let { Seats(it.getInt("used"), it.getInt("limit")) }
        }
    }

    /*
     * What route 3 says is due, as a manager's device does it (the web's runDue): the departed to mark left, the family
     * folders owed new keys, who holds whom (route 27), and the members whose keys aren't the ones the member list names.
     * A member's due lists none of them. `whole`: it names who left, whose keys are other ones and who is owed a folder's key,
     * as every manager is told; without all three it says nothing about any (managersDue).
     */
    data class Due(val markLeft: List<String>, val rotations: List<String>, val holds: List<Hold>, val grants: List<Owed> = emptyList(), val foldIn: List<String> = emptyList(),
        val whole: Boolean = true) {
        data class Hold(val userId: String, val heldBy: String?)
        /* A member without a grant of a folder's current key: any member holding it fills it on route 22. */
        data class Owed(val workspaceId: String, val userId: String)

        /* The folders to give new keys now: none until members' own new keys are on the member list, whose keys they go to. */
        val keyChanges: List<String> get() = if (foldIn.isEmpty()) rotations else emptyList()
    }

    /* What is due, as a manager is told it; anything less is no answer. */
    val managersDue: Due get() = due?.takeIf { it.whole } ?: throw GroupsApiError(0, null, GroupsApiError.NO_ANSWER)

    companion object {
        fun from(json: JSONObject) = GroupDetail(json.getJSONArray("members").objects().map {
            Member(it.getString("userId"), it.optString("name"), if (it.isNull("email")) null else it.optString("email").ifEmpty { null },
                it.getString("state"), it.optJSONArray("roles").strings())
        }, json.optJSONObject("head")?.takeIf { it.has("revision") }?.getLong("revision"), json.optJSONObject("head")?.takeIf { it.has("version") }?.getLong("version"),
            // Ids as the core takes them (lowercase), and only ids: a row that isn't one is no work to do.
            json.optJSONObject("due")?.let { due ->
                Due(due.optJSONArray("markLeft").strings().map { it.lowercase() }.filter(FamilyRecords::valid),
                    due.optJSONArray("rotations").strings().map { it.lowercase() }.filter(FamilyRecords::valid),
                    due.optJSONArray("holds").objects().mapNotNull { hold ->
                        val user = hold.optString("userId").lowercase().takeIf(FamilyRecords::valid) ?: return@mapNotNull null
                        Due.Hold(user, if (hold.isNull("heldBy")) null else hold.optString("heldBy").lowercase().takeIf(FamilyRecords::valid))
                    },
                    due.optJSONArray("grants").objects().mapNotNull { owed ->
                        val workspace = owed.optString("workspaceId").lowercase().takeIf(FamilyRecords::valid) ?: return@mapNotNull null
                        val user = owed.optString("userId").lowercase().takeIf(FamilyRecords::valid) ?: return@mapNotNull null
                        Due.Owed(workspace, user)
                    },
                    due.optJSONArray("foldIn").strings().map { it.lowercase() }.filter(FamilyRecords::valid), whole = ids(due, "markLeft") && ids(due, "foldIn") && due.optJSONArray("grants")?.let { list ->
                        (0 until list.length()).all { list.optJSONObject(it)?.let { owed -> FamilyRecords.valid(owed.optString("workspaceId").lowercase()) && FamilyRecords.valid(owed.optString("userId").lowercase()) } == true }
                    } == true)
            }, Seats.from(json.optJSONObject("seats")), json.optJSONObject("head")?.takeIf { it.has("groupKeyVersion") }?.getLong("groupKeyVersion"),
            FamilyTakeover.from(json.optJSONObject("takeover")))

        private fun ids(due: JSONObject, key: String): Boolean =
            due.optJSONArray(key)?.let { list -> (0 until list.length()).all { (list.opt(it) as? String)?.lowercase()?.let(FamilyRecords::valid) == true } } == true
    }
}

/*
 * Route 16's invitation a waiting person accepted: its id, who invited them (null once the inviter's account is gone), and
 * the inviter's signed statement of it (base64url), only the server's word until the core checks it on the committed member
 * list (`invited_roles`, `admit_body`).
 */
data class PendingInvitation(val id: String, val invitedBy: String?, val statement: String, val signature: String) {
    companion object {
        fun from(json: JSONObject) = PendingInvitation(json.getString("id"), if (json.isNull("invitedBy")) null else json.optString("invitedBy").ifEmpty { null },
            json.getString("statement"), json.getString("signature"))
    }
}

/*
 * Route 16's row: someone who accepted an invitation, waiting to be let in, with their identity as HushOS serves it now,
 * and the invitation they accepted with its signed statement (none for one from before invitations were signed).
 */
data class PendingPerson(val userId: String, val name: String, val email: String, val identity: com.hushos.core.PublicIdentity?, val inFamily: Boolean,
                         val invitation: PendingInvitation? = null) {
    companion object {
        fun from(json: JSONObject) = PendingPerson(json.getString("userId"), json.optString("name"), json.optString("email"),
            // None served is none; one served that doesn't read whole throws (the list fails, never a person without keys).
            json.optJSONObject("identity")?.let {
                com.hushos.core.PublicIdentity(it.getLong("keyVersion").toULong(), it.getString("encryptionPublicKey"), it.getString("signingPublicKey"),
                    it.getString("mlDsaPublicKey"), it.getString("kemPublicKey"), it.getString("keysSignature"))
            }, json.optBoolean("inFamily"),
            // Likewise an invitation served that doesn't read whole fails the list (iOS's decoding does the same).
            json.optJSONObject("invitation")?.let(PendingInvitation::from))
    }
}

/* Route 12's row: an invitation still open. */
data class OpenInvitation(val id: String, val email: String?, val invitedBy: String?, val expiresAt: String) {
    companion object {
        fun from(json: JSONObject) = OpenInvitation(json.getString("id"), json.optString("email").ifEmpty { null },
            json.optString("invitedBy").ifEmpty { null }, json.optString("expiresAt"))
    }
}

/*
 * A roster call's answer as the outbox reads it (the core's outbox_step): the status (0 for no answer at all), the
 * refusal's code and its data, and the server's sentence.
 */
data class CallAnswer(val status: Int, val code: String?, val data: JSONObject?, val message: String?)

/* Route 5's page. */
class RosterPage(val rosters: List<SignedGroupStatement>, val successions: List<SignedGroupStatement>, val firstKeys: GroupPublicKey,
                 val signerKeys: Map<String, String>, val next: Int?) {
    companion object {
        private fun signed(json: JSONObject): SignedGroupStatement {
            val signature = json.getJSONObject("signature")
            return SignedGroupStatement(base64urlDecode(json.getString("statement")),
                GroupSignature(base64urlDecode(signature.getString("ed25519")), base64urlDecode(signature.getString("mlDsa"))),
                base64urlDecode(json.getString("signerSignature")))
        }

        fun from(json: JSONObject): RosterPage {
            val first = json.getJSONObject("firstKeys")
            val signers = json.optJSONObject("signerKeys") ?: JSONObject()
            return RosterPage(json.getJSONArray("rosters").objects().map(::signed), json.optJSONArray("successions").objects().map(::signed),
                GroupPublicKey(first.getString("ed25519PublicKey"), first.getString("mlDsaPublicKey")),
                signers.keys().asSequence().associateWith { signers.getString(it) },
                if (json.isNull("next")) null else json.optInt("next"))
        }
    }
}

/*
 * Route 6's row: a member's current identity (none for an account that is gone) and the links from their earlier ones. `keysSignature`:
 * their own signature over those keys, which the member list takes new ones by.
 */
class MemberIdentity(val userId: String, val identity: ServedKeys?, val links: List<IdentityLink>, private val keysSignature: String? = null,
    /* What their own upgrade replaced and its link doesn’t name. */
    val upgradedFrom: com.hushos.core.UpgradedFrom? = null,
    /*
     * The ML-KEM key the member list still names, where it isn't `identity`'s: an earlier identity's. A take-over seals the
     * family's new key to it; everything else goes on using `identity`'s.
     */
    val listedKemPublicKey: String? = null) {
    /* As the core takes them into the member list; null for an account that is gone, or keys served without their signature. */
    val memberKeys: com.hushos.core.MemberKeys? get() = identity?.let { keys ->
        keysSignature?.let { com.hushos.core.MemberKeys(userId.lowercase(), com.hushos.core.PublicIdentity(keys.keyVersion, keys.encryptionPublicKey, keys.signingPublicKey,
            keys.mlDsaPublicKey, keys.kemPublicKey, it), links) }
    }

    /* Their keys as a member list entry's `commitment` puts them; null when they make none. */
    val commitment: String? get() = identity?.let { keys -> runCatching { com.hushos.core.keyCommitment(com.hushos.core.pinOfServed(keys, false)) }.getOrNull() }

    companion object {
        /*
         * Null where the server didn't answer for them. Only an explicit null says the account is gone; a field left out
         * or of another type is no answer.
         */
        fun from(json: JSONObject): MemberIdentity? =
            if (json.has("identity") && json.isNull("identity")) MemberIdentity(json.getString("userId"), null, emptyList(), listedKemPublicKey = listed(json))
            else try { served(json) } catch (_: org.json.JSONException) { null } catch (_: com.hushos.core.CoreException) { null }

        private fun served(json: JSONObject) = MemberIdentity(
            json.getString("userId"),
            json.getJSONObject("identity").let { ServedKeys(it.getLong("keyVersion").toULong(), it.getString("encryptionPublicKey"), it.getString("signingPublicKey"),
                it.getString("mlDsaPublicKey"), it.getString("kemPublicKey")) },
            // One this app can't read refuses them all: nothing is judged around it.
            identityLinksRead(json.getJSONArray("links").toString()),
            json.optJSONObject("identity")?.optString("keysSignature")?.ifEmpty { null },
            com.hushos.core.upgradedFromRead(json.getJSONArray("links").toString()),
            listed(json),
        )

        private fun listed(json: JSONObject): String? = if (json.isNull("listedKemPublicKey")) null else json.getString("listedKemPublicKey")
    }
}

/*
 * A key change running in a family folder, as route 25 names it: the run's id (absent on older servers), the node it
 * re-keys from and the key epoch it moves everything to (the web's WalkTarget, less the workspace).
 */
data class SpaceRotation(val id: String?, val nodeId: String, val targetEpoch: ULong) {
    companion object {
        /* Null for none, and for one whose fields don't read: a run nobody can name is walked by nobody. */
        fun from(json: JSONObject?): SpaceRotation? {
            json ?: return null
            val nodeId = json.optString("nodeId").ifEmpty { return null }
            val target = json.optLong("targetEpoch", -1L).takeIf { it > 0 } ?: return null
            return SpaceRotation(if (json.isNull("id")) null else json.optString("id").ifEmpty { null }, nodeId, target.toULong())
        }
    }
}

/* Route 25: one family's areas (the personal space is never read from here). */
class SpaceArea(
    val workspaceId: String, val idSeed: String?, val workspaceKeyVersion: ULong, val root: NodeView?, val rotation: SpaceRotation?,
    val grant: AreaGrantRow?, val selfGrant: WorkspaceGrant?, val changeSeq: Long? = null,
) {
    val rotating: Boolean get() = rotation != null

    class AreaGrantRow(val workspaceKeyVersion: ULong, val granteeKeyVersion: ULong, val granterUserId: String, val rosterVersion: ULong, val rosterDigest: String, val envelope: String)

    companion object {
        fun from(json: JSONObject) = SpaceArea(
            json.getString("workspaceId"), if (json.isNull("idSeed")) null else json.optString("idSeed").ifEmpty { null },
            json.getLong("workspaceKeyVersion").toULong(), json.optJSONObject("root")?.let(NodeView::from),
            // A run present but unreadable still says the folder is changing keys; only a readable one is walked.
            SpaceRotation.from(json.optJSONObject("rotation")) ?: json.optJSONObject("rotation")?.let { SpaceRotation(null, "", 0uL) },
            json.optJSONObject("grant")?.let { AreaGrantRow(it.getLong("workspaceKeyVersion").toULong(), it.getLong("granteeKeyVersion").toULong(),
                it.getString("granterUserId"), it.getLong("rosterVersion").toULong(), it.getString("rosterDigest"), it.getString("envelope")) },
            // One that doesn't decode is none: the ledger ignores a bad self-grant anyway, and it must not stop the list loading.
            json.optJSONObject("selfGrant")?.let { runCatching { GrantView(it).grant }.getOrNull() },
            json.optLong("changeSeq").takeIf { json.has("changeSeq") && !json.isNull("changeSeq") },
        )
    }
}

/*
 * The family-write number every group request carries (the web's `HushOS-Group-Write`): 3 says this app admits a newcomer
 * with the roles their signed invitation gives. The server refuses such an admission from an older one (426 `unsupported`,
 * said as "Update HushOS to do this."). 4 knows a stand-in and reads a take-over (docs/groups-design.md 3.7).
 * 5 says that a manager is here (`stopTakeover`, Here.kt): the number and the call go together.
 */
internal const val GROUP_WRITE_HEADER = "HushOS-Group-Write"
internal const val GROUP_WRITE = "5"

class GroupsApi(private val session: Shared.Session, private val calls: com.hushos.app.data.drive.SessionCalls = com.hushos.app.data.drive.SessionCalls()) {
    private val cookie = (if (session.origin.startsWith("https:")) "__Host-hushos-session" else "hushos-session") + "=" + session.token

    /* A family id goes into a path only as a lowercase UUID. */
    private fun id(groupId: String): String {
        if (!FamilyRecords.valid(groupId)) throw GroupsApiError(400, "invalid", "Please try again.")
        return groupId
    }

    /* The server answered, with a no or not: what goes by its silence is over (`Silence`), and whoever asked for a file hears the no. */
    private fun said(yes: Boolean) {
        com.hushos.app.data.drive.Silence.over()
        if (!yes) com.hushos.app.data.drive.Asking.refused()
    }

    private val standing get() = com.hushos.app.data.drive.StandingNoes.of(session)

    /*
     * What `reader` makes of the answer to a question all files of a family wait for: a refusal of it is over once it read all of it.
     * `whole`: whether it did. A row it passed over because this app can't read it says nothing of what was refused; one that is
     * another's business (this account's own drive among the families') is read.
     */
    private fun <T> read(path: String, reader: (JSONObject) -> T, whole: (JSONObject, T) -> Boolean): T {
        val asked = com.hushos.app.data.drive.Asked(path)
        return com.hushos.app.data.drive.reading { val said = call(path, asked = asked); reader(said).also { if (whole(said, it)) standing.took(asked) } }
    }
    private fun JSONObject.rows(key: String): Int = optJSONArray(key)?.length() ?: 0

    private fun call(path: String, method: String = "GET", body: JSONObject? = null, asked: com.hushos.app.data.drive.Asked = com.hushos.app.data.drive.Asked(path, method)): JSONObject {
        val status: Int
        val text: String
        try {
            val connection = calls.begun(URL(session.origin + "/api" + path).openConnection() as HttpURLConnection)
            connection.requestMethod = method
            connection.setRequestProperty("Cookie", cookie)
            connection.setRequestProperty("Origin", session.origin)
            connection.setRequestProperty("HushOS-Client", CLIENT_HEADER)
            connection.setRequestProperty(GROUP_WRITE_HEADER, GROUP_WRITE)
            connection.connectTimeout = 30_000
            connection.readTimeout = 60_000
            if (body != null) {
                connection.doOutput = true
                connection.setRequestProperty("Content-Type", "application/json")
                calls.sent { connection.outputStream.use { it.write(body.toString().toByteArray()) } }
            }
            status = calls.sent { connection.responseCode }
            text = bodyOf(connection, status, asked)
        } catch (ended: com.hushos.app.data.vault.SessionEnded) {
            throw ended
        } catch (error: java.io.IOException) {
            throw GroupsApiError(0, null, GroupsApiError.NO_ANSWER)
        }
        if (status == 401) throw NotAuthenticated()
        if (status !in 200..299) throw GroupsApiError.refusal(status, text, read = method == "GET")
            .also {
                if (!com.hushos.app.data.drive.noAnswer(it)) said(false)
                val since = com.hushos.app.data.drive.ItemsSaid.now()
                if (it.outdated && com.hushos.app.data.platform.AppUpdate.heard(session.origin, it.code, calls) == true) standing.served(since)
            }
        // What it reads comes as JSON: a page in its place, or nothing, is no answer. JSON that isn't what was asked for is one.
        return try { if (text.isEmpty() && method != "GET") JSONObject() else JSONObject(text) } catch (error: org.json.JSONException) {
            throw if (method == "GET" && !com.hushos.app.data.drive.isJson(text)) GroupsApiError(0, null, GroupsApiError.NO_ANSWER, page = true) else com.hushos.app.data.drive.UnreadAnswer(error)
        }.also { said(true) }
    }

    /* The status is heard first: the body may never come, and that of a refused session isn't waited for. */
    private fun bodyOf(connection: HttpURLConnection, status: Int, asked: com.hushos.app.data.drive.Asked): String {
        return standing.answer(status, asked) { if (status == 401) "".also { connection.disconnect() } else calls.sent { (if (status in 200..299) connection.inputStream else connection.errorStream)?.bufferedReader()?.use { it.readText() } ?: "" } }
    }

    /*
     * 14: what the mailed invitation is, for this account. The token goes in the body, never a path or query, so it
     * reaches no log; one that isn't a token is refused here as the server would (410 `gone`).
     */
    fun openInvitation(token: String): Invitation {
        if (!AppLinks.isToken(token)) throw GroupsApiError(410, "gone", "This invitation is no longer open.")
        return Invitation.from(call("/invitations/open", "POST", JSONObject().put("token", token)))
    }

    /* 15: the invitation bound to this account; lets nobody in. The family's id. */
    fun acceptInvitation(token: String): String {
        if (!AppLinks.isToken(token)) throw GroupsApiError(410, "gone", "This invitation is no longer open.")
        val groupId = call("/invitations/accept", "POST", JSONObject().put("token", token)).getString("groupId").lowercase()
        return id(groupId)
    }

    /* 2 */
    fun listGroups(): List<GroupSummary> =
        read("/groups", { it.getJSONArray("groups").objects().map(GroupSummary::from) }) { said, read -> read.size == said.rows("groups") }

    /* 3. No check goes by it: one that doesn't read is asked for again (`FamilySync.mayPass`). */
    fun group(groupId: String): GroupDetail = read("/groups/${id(groupId)}", GroupDetail::from) { said, read -> read.members.size == said.rows("members") }

    /*
     * The same as a manager acts on it: who left, and whose keys aren't the ones the member list names. The server tells every
     * manager both, so an answer without them is none, never "nobody".
     */
    fun managersDue(groupId: String): GroupDetail.Due = group(groupId).managersDue

    /* The family's shares and links outside the family (managers only): docs/family-sharing-design.md 5. */
    fun familyShares(groupId: String): JSONObject = call("/groups/${id(groupId)}/shares")

    /* 5: the rosters after `after` (none: from version 1). */
    fun rosters(groupId: String, after: Int): RosterPage = read("/groups/${id(groupId)}/rosters" + if (after > 0) "?after=$after" else "", RosterPage::from) { said, read ->
        read.rosters.size == said.rows("rosters") && read.successions.size == said.rows("successions")
    }

    /* 6, one page. */
    fun identities(groupId: String, after: String?): Pair<List<MemberIdentity>, String?> = read("/groups/${id(groupId)}/identities" + (after?.let { "?after=" + URLEncoder.encode(it, "UTF-8") } ?: ""), { page ->
        page.getJSONArray("identities").objects().mapNotNull(MemberIdentity::from) to (if (page.isNull("next")) null else page.optString("next").ifEmpty { null })
    }) { said, (read, _) -> read.size == said.rows("identities") }

    /* 25: the areas of every family this account can open, by lowercase family id. */
    fun spaces(): Map<String, List<SpaceArea>> = read("/drive/spaces", { said ->
        val out = HashMap<String, List<SpaceArea>>()
        for (entry in said.getJSONArray("spaces").objects()) {
            val space = entry.getJSONObject("space")
            if (space.optString("kind") != "group") continue
            val groupId = space.optString("groupId").lowercase().ifEmpty { continue }
            out[groupId] = entry.getJSONArray("areas").objects().map(SpaceArea::from)
        }
        out
    }) { said, _ ->
        val spaces = said.getJSONArray("spaces")
        (0 until spaces.length()).all { at ->
            val entry = spaces.optJSONObject(at)
            val space = entry?.optJSONObject("space")
            val kind = space?.opt("kind") as? String
            if (kind == "group") space.optString("groupId").isNotEmpty() && entry.getJSONArray("areas").let { areas -> areas.objects().size == areas.length() } else !kind.isNullOrEmpty()
        }
    }

    /*
     * 20: leaving at once. `endsLapsed` names the lapsed plans this person pays for that they confirmed end (ids, as an
     * `ends-lapsed` refusal named them). `waiting`: what they were told waits in its folders, sent through links, where the family
     * ends with them; with more there the server refuses. `endLinks`: turn those links off first, so that nothing more comes in;
     * only once they were asked again. Whether the family ended with them (they were its last member).
     */
    fun leave(groupId: String, endsLapsed: List<String> = emptyList(), waiting: List<com.hushos.core.WaitingTold> = emptyList(), endLinks: Boolean = false): Boolean =
        call("/groups/${id(groupId)}/leave", "POST", JSONObject().put("endsLapsed", JSONArray(endsLapsed)).put("waiting", waiting.asJson())
            .apply { if (endLinks) put("endLinks", true) }).optBoolean("dissolved")

    /* 8: the family's current group key, sealed to this account by a holder. */
    fun keySeal(groupId: String): com.hushos.core.ServedKeySeal = call("/groups/${id(groupId)}/key-seal").let {
        com.hushos.core.ServedKeySeal(it.getLong("groupKeyVersion").toULong(), it.getLong("holderKeyVersion").toULong(), it.getString("sealerUserId"),
            it.getLong("rosterVersion").toULong(), it.getString("rosterDigest"), base64urlDecode(it.getString("envelope")))
    }

    /* 4: the family's name, for those who manage it (the server checks); 1 to 400 characters. */
    fun rename(groupId: String, name: String) {
        call("/groups/${id(groupId)}", "PATCH", JSONObject().put("name", name))
    }

    /*
     * 11: an invitation to `email` with `roles`, under the id `invitationId` the inviter's statement of it was signed for
     * (`invitation_sign`); the server checks the statement names exactly this invitation and its inviter (400 `invalid`
     * otherwise). The id the server answers with.
     */
    fun invite(groupId: String, email: String, roles: List<com.hushos.core.GroupRole>, invitationId: String, signed: com.hushos.core.SignedInvitation): String {
        val body = JSONObject().put("email", email).put("roles", JSONArray(roles.map(::roleWire))).put("id", invitationId.lowercase())
            .put("statement", signed.statement).put("signature", signed.signature)
        return call("/groups/${id(groupId)}/invitations", "POST", body).optString("id")
    }

    /* 12 */
    fun invitations(groupId: String): List<OpenInvitation> =
        call("/groups/${id(groupId)}/invitations").getJSONArray("invitations").whole().map(OpenInvitation::from)

    /* 13 */
    fun revokeInvitation(groupId: String, invitationId: String) {
        if (!FamilyRecords.valid(invitationId.lowercase())) throw GroupsApiError(410, "gone", "This invitation is no longer open.")
        call("/groups/${id(groupId)}/invitations/${invitationId.lowercase()}", "DELETE", JSONObject())
    }

    /* 16 */
    fun pending(groupId: String): List<PendingPerson> =
        com.hushos.app.data.drive.reading { call("/groups/${id(groupId)}/pending").getJSONArray("pending").whole().map(PendingPerson::from) }.filter { FamilyRecords.valid(it.userId.lowercase()) }

    /* 19, asked first: the plans the person pays for that give nothing, which removing them ends (none: nothing to confirm). */
    fun removalPreview(groupId: String, userId: String): List<FamilyLapsedPlan> =
        FamilyLapsedPlan.listIn(call("/groups/${id(groupId)}/members/${id(userId.lowercase())}/remove-preview", "POST", JSONObject()))

    /*
     * 27: the removal's hold on the person (placed again, it is extended): their Drive writes, epoch draws and walks in the
     * family's folders stop until the removal lands or the hold lapses. A refusal throws with its code (`held`: someone holds
     * this manager; `members-changed`: they aren't an active member now).
     */
    fun hold(groupId: String, userId: String) {
        call("/groups/${id(groupId)}/members/${id(userId.lowercase())}/hold", "POST", JSONObject())
    }

    /* 28: a family folder's previous top-folder key that opens with its current key, for the walk that runs in it. */
    fun putPreviousRoot(groupId: String, workspaceId: String, rotationId: String, envelope: String) {
        if (!FamilyRecords.valid(workspaceId.lowercase()) || !FamilyRecords.valid(rotationId.lowercase())) throw GroupsApiError(400, "invalid", "Please try again.")
        call("/groups/${id(groupId)}/areas/${workspaceId.lowercase()}/previous-root", "PUT",
            JSONObject().put("rotationId", rotationId).put("previousRootKeyEnvelope", envelope))
    }

    /* 29: a family folder's top folder as a roster rotation re-keys it, with everything sealed under its key. */
    fun areaRoot(groupId: String, workspaceId: String): RotationWorkNode {
        if (!FamilyRecords.valid(workspaceId.lowercase())) throw GroupsApiError(400, "invalid", "Please try again.")
        val root = call("/groups/${id(groupId)}/areas/${workspaceId.lowercase()}/root")
        return com.hushos.app.data.drive.reading { RotationWorkNode(NodeView.from(root), root.optJSONArray("versions").objects(), root.optJSONArray("shares").objects(), root.optJSONArray("links").objects()) }
    }

    /* 32: ends a take-over of the family, whoever's it is; false when none runs. What an app sends to say "I'm here". */
    fun stopTakeover(groupId: String): Boolean = call("/groups/${id(groupId)}/takeover/stop", "POST", JSONObject()).getBoolean("stopped")

    /* 26: Not now on someone waiting. */
    fun decline(groupId: String, userId: String) {
        call("/groups/${id(groupId)}/members/${id(userId.lowercase())}/decline", "POST", JSONObject())
    }

    /*
     * A roster call sent as it was signed, byte for byte (17, admit; 18, member; 19, remove; 7, rosters: the departed
     * marked left; 21, a new family folder; 24, a folder's key replacement; the deletion of a family folder), answered for the outbox: never thrown
     * for a refusal or no answer (the outbox decides), only for a lost session.
     */
    fun sendCall(groupId: String, route: com.hushos.core.ChainRoute, body: String): CallAnswer {
        fun area(workspaceId: String) = workspaceId.lowercase().takeIf(FamilyRecords::valid)
        val path = when (route) {
            is com.hushos.core.ChainRoute.Admit -> "/groups/${id(groupId)}/members/${id(route.userId.lowercase())}/admit" to "POST"
            is com.hushos.core.ChainRoute.Member -> "/groups/${id(groupId)}/members/${id(route.userId.lowercase())}" to "PATCH"
            is com.hushos.core.ChainRoute.Remove -> "/groups/${id(groupId)}/members/${id(route.userId.lowercase())}/remove" to "POST"
            com.hushos.core.ChainRoute.Rosters -> "/groups/${id(groupId)}/rosters" to "POST"
            com.hushos.core.ChainRoute.Areas -> "/groups/${id(groupId)}/areas" to "POST"
            is com.hushos.core.ChainRoute.Rotation -> "/groups/${id(groupId)}/areas/${area(route.workspaceId) ?: return CallAnswer(400, "invalid", null, "Please try again.")}/rotations" to "POST"
            is com.hushos.core.ChainRoute.Delete -> "/groups/${id(groupId)}/areas/${area(route.workspaceId) ?: return CallAnswer(400, "invalid", null, "Please try again.")}/delete" to "POST"
            com.hushos.core.ChainRoute.Takeover -> "/groups/${id(groupId)}/takeover/finish" to "POST"
            else -> return CallAnswer(400, "unsupported", null, "Update HushOS to do this.")
        }
        return raw(path.first, path.second, body)
    }

    /* 31: the stand-in asks to take the family over. A refusal says from when, so it is answered, never thrown. */
    fun askTakeover(groupId: String): CallAnswer = raw("/groups/${id(groupId)}/takeover", "POST", "{}")

    /* 22: grants a call met as `grants-due`, one folder's at a time, as the core sealed them. */
    fun postGrants(groupId: String, workspaceId: String, body: String): CallAnswer {
        if (!FamilyRecords.valid(workspaceId.lowercase())) return CallAnswer(400, "invalid", null, "Please try again.")
        return raw("/groups/${id(groupId)}/areas/${workspaceId.lowercase()}/grants", "POST", body)
    }

    /* 10: a new family key on the member list there is, as the core made it. */
    fun postSuccession(groupId: String, body: String): CallAnswer = raw("/groups/${id(groupId)}/key-successions", "POST", body)

    private fun raw(path: String, method: String, body: String): CallAnswer {
        val asked = com.hushos.app.data.drive.Asked(path, method)
        val status: Int
        val text: String
        try {
            val connection = calls.begun(URL(session.origin + "/api" + path).openConnection() as HttpURLConnection)
            // Android's HttpURLConnection takes PATCH (DriveApi.updateLink sends one too).
            connection.requestMethod = method
            connection.setRequestProperty("Cookie", cookie)
            connection.setRequestProperty("Origin", session.origin)
            connection.setRequestProperty("HushOS-Client", CLIENT_HEADER)
            connection.setRequestProperty(GROUP_WRITE_HEADER, GROUP_WRITE)
            connection.connectTimeout = 30_000
            connection.readTimeout = 60_000
            connection.doOutput = true
            connection.setRequestProperty("Content-Type", "application/json")
            calls.sent { connection.outputStream.use { it.write(body.toByteArray()) } }
            status = calls.sent { connection.responseCode }
            text = bodyOf(connection, status, asked)
        } catch (ended: com.hushos.app.data.vault.SessionEnded) {
            // Never sent. One cut off on its way may have landed: no answer, below.
            throw ended
        } catch (_: java.io.IOException) {
            return CallAnswer(0, null, null, GroupsApiError.NO_ANSWER)
        }
        if (status == 401) throw NotAuthenticated()
        val json = runCatching { JSONObject(text) }.getOrNull()
        // A page in the server's place (a Wi-Fi sign-in) says nothing landed: the same call goes again.
        if (json == null && status in 200..299) return CallAnswer(0, null, null, GroupsApiError.NO_ANSWER)
        return CallAnswer(status, json?.optString("code")?.ifEmpty { null }, json?.optJSONObject("data"), json?.optString("message")?.ifEmpty { null })
    }

    /* 23: this account's self-grant of a family folder's current key, as the ledger wrapped it. */
    fun putSelfGrant(groupId: String, workspaceId: String, grant: WorkspaceGrant) {
        if (!FamilyRecords.valid(workspaceId)) throw GroupsApiError(400, "invalid", "Please try again.")
        call("/groups/${id(groupId)}/areas/$workspaceId/self-grant", "PUT", JSONObject().put("grant", JSONObject().put("version", grant.version.toInt())
            .put("workspaceId", grant.workspaceId).put("keyVersion", grant.keyVersion.toLong()).put("workspaceKeyVersion", grant.workspaceKeyVersion.toLong())
            .put("wrappingSalt", grant.wrappingSalt).put("wrappingNonce", grant.wrappingNonce).put("encryptedKey", grant.encryptedKey)))
    }
}

/* Every row an object: a list that doesn't read whole throws, never read as shorter. */
private fun JSONArray.whole(): List<JSONObject> = (0 until length()).map { getJSONObject(it) }
private fun JSONArray?.objects(): List<JSONObject> = this?.let { a -> (0 until a.length()).mapNotNull { a.optJSONObject(it) } }.orEmpty()

private fun JSONArray?.strings(): List<String> = this?.let { a -> (0 until a.length()).mapNotNull { a.optString(it).ifEmpty { null } } }.orEmpty()

/* A role as the server and the signed statements name it (the core's GroupRole::as_str). */
internal fun roleWire(role: com.hushos.core.GroupRole): String = when (role) {
    com.hushos.core.GroupRole.BILLING -> "billing"
    com.hushos.core.GroupRole.DATA_ADMIN -> "data_admin"
    com.hushos.core.GroupRole.GUARDIAN -> "guardian"
    com.hushos.core.GroupRole.MEMBERS -> "members"
    com.hushos.core.GroupRole.RECOVERY -> "recovery"
}

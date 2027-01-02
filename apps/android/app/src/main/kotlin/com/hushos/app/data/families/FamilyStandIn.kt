package com.hushos.app.data.families

import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.NotFound

/*
 * A family's stand-in (docs/groups-design.md 3.7), named by somebody who manages it: a policy on the member list, sent as the
 * sharing setting is (changePolicies). The web's twin is lib/families/stand-in.ts, the iPhone's FamilyStandIn.swift.
 */
sealed interface StandInChange {
    /* `replaces`: whom the question said they replace, or null where nobody was named. */
    data class Name(val userId: String, val replaces: String?) : StandInChange
    data class Stop(val userId: String) : StandInChange
}

object StandInWords {
    const val NOT_OFFERED = "This server doesn’t offer this yet."
    const val TOO_MANY = "Too many people manage this family."
    fun gone(first: String) = "$first isn’t in the family any more."
    fun manages(first: String) = "$first manages the family now."
    fun another(first: String) = "$first was just made the stand-in. Try again."
}

fun FamilySync.changeStandIn(summary: GroupSummary, change: StandInChange, names: (String) -> String? = { null }): RoleEnd =
    when (val end = changePolicies(summary) { standInPolicies(it, change, names) }) {
        PolicyEnd.Landed -> RoleEnd.Landed
        is PolicyEnd.Pending -> RoleEnd.Pending(end.words)
        is PolicyEnd.Refused -> RoleEnd.Refused(end.words)
        PolicyEnd.Wiped -> RoleEnd.Wiped
    }

/*
 * What is signed over `view`, the list just synced; null where there is nothing to. The page this was pressed on may be older,
 * so who is there and who is named are asked of the list alone. `names` gives a person's first name.
 */
internal fun standInPolicies(view: FamilyView, change: StandInChange, names: (String) -> String?): Map<String, String>? {
    val named = view.standIn?.lowercase()
    fun first(id: String) = names(id) ?: "Someone"
    when (change) {
        is StandInChange.Stop -> return if (named == change.userId.lowercase()) mapOf("standIn" to "none") else null
        is StandInChange.Name -> {
            val who = change.userId.lowercase()
            if (named == who) return null
            val member = view.members.firstOrNull { it.userId.equals(who, ignoreCase = true) } ?: throw StageRefused(StandInWords.gone(first(who)))
            if ("members" in member.roles) throw StageRefused(StandInWords.manages(first(who)))
            // The question spoke of somebody else, or of nobody: this one isn't replaced unasked.
            if (named != null && named != change.replaces?.lowercase()) throw StageRefused(StandInWords.another(first(named)))
            return mapOf("standIn" to who)
        }
    }
}

/* Whether the server takes a list that names a stand-in. One that has never heard of the question doesn't. */
internal fun DriveApi.standInsOn(): Boolean = try { get("/capabilities").optBoolean("identityV3") } catch (_: NotFound) { false }

fun FamilySync.standInsOffered(): Boolean = vault.api.standInsOn()

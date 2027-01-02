package com.hushos.app.data.families

import com.hushos.app.data.account.Auth
import com.hushos.app.data.account.LapsedPlan
import com.hushos.app.data.account.StorageAllowance
import com.hushos.app.data.drive.Shared
import org.json.JSONObject

/*
 * A family's plan as `GET /api/billing/groups/:id` serves it to this person (packages/billing/src/api.ts,
 * GroupBillingSummary; the kit's FamilyPlan): the payer and anyone holding `billing` get the manager's summary, everyone
 * else the member's glance. Read only on the phone, as all billing is (docs/groups-mobile-plan.md, iOS 7 and Android 7):
 * no price, checkout, portal or way to change it.
 */
data class FamilyPlan(
    /* The live plan's tier ("Family Pro", without "(monthly)"); null while none is live. */
    val name: String?,
    /* A plan Polar still holds whose payment failed, or that is paused, while none is live. */
    val lapsed: LapsedPlan?,
    /* The family's pool: every family folder and pooled member's files against the plan's storage. */
    val usedBytes: Long?,
    val quotaBytes: Long?,
    val payer: Payer?,
    val usage: Usage? = null,
    /* The paid places, in the manager's summary only. */
    val places: GroupDetail.Seats? = null,
) {
    sealed interface Payer {
        data object You : Payer
        data class Member(val userId: String) : Payer
    }

    /* Who stores what in the family's pool, each figure as the server sent it; one it left out is null, never 0. */
    data class Usage(
        /* This person's own files, exact. */
        val ownBytes: Long?,
        /* Every family folder together, in whole GB rounded up. */
        val foldersBytes: Long?,
        /* Each member's own files, largest first: sent to those who manage the family only. */
        val members: List<Person>?,
    ) {
        /* Whole GB, rounded up by the server; 0 is anything under 1 GB. */
        data class Person(val userId: String, val bytes: Long)
    }

    /* The plan, and this account's own figures from the same round (what is free in the family's pool), as last read. `failed`: it couldn't be, and nothing was read before. */
    data class Read(val plan: FamilyPlan?, val allowance: StorageAllowance?, val failed: Boolean = false)

    companion object {
        private val interval = Regex("""\s*\((monthly|yearly|annual)\)\s*$""", RegexOption.IGNORE_CASE)

        /* The web's planTierName: "Family Pro (monthly)" is "Family Pro". */
        fun tierName(productName: String): String = productName.replace(interval, "")

        /* Null when billing is off on this server, or the answer isn't one this build reads. */
        fun from(json: JSONObject): FamilyPlan? {
            if (json.opt("enabled") != true) return null
            fun JSONObject?.bytes(key: String) = (this?.opt(key) as? String)?.toLongOrNull()?.takeIf { it >= 0 }
            val storage = json.optJSONObject("storage")
            // Files and the Trash, which is what a plan has to hold; everything where the server doesn't tell them apart.
            val used = storage.bytes("filesBytes") ?: storage.bytes("usedBytes")
            val quota = storage.bytes("quotaBytes")
            val usage = json.optJSONObject("usage")?.let { sent ->
                Usage(sent.bytes("ownBytes"), sent.bytes("foldersBytes"), sent.optJSONArray("members")?.let { rows ->
                    (0 until rows.length()).mapNotNull { at ->
                        val row = rows.optJSONObject(at)
                        val id = (row?.opt("userId") as? String)?.takeIf { it.isNotBlank() } ?: return@mapNotNull null
                        Usage.Person(id, row.bytes("ownBytesRounded") ?: return@mapNotNull null)
                    }
                })
            }
            val lapsedJson = json.optJSONObject("lapsedPlan")
            val lapsed = (lapsedJson?.opt("productName") as? String)?.takeIf { it.isNotBlank() }?.let { LapsedPlan.of(it, lapsedJson.opt("standing") == "paused") }
            return when (json.opt("view")) {
                "member" -> FamilyPlan(
                    (json.opt("planName") as? String)?.takeIf { json.opt("hasPlan") == true && it.isNotBlank() }?.let(::tierName),
                    lapsed, used, quota,
                    // The glance names nobody who pays, but tells the payer it is them.
                    if (lapsedJson?.opt("youPay") == true) Payer.You else null, usage,
                )
                "manage" -> {
                    val payer = json.optJSONObject("payer")?.let { p ->
                        if (p.opt("you") == true) Payer.You else (p.opt("userId") as? String)?.takeIf { it.isNotEmpty() }?.let { Payer.Member(it) }
                    }
                    val live = (json.optJSONObject("subscription")?.opt("productName") as? String)?.takeIf { it.isNotBlank() }?.let(::tierName)
                    FamilyPlan(live, if (live == null) lapsed else null, used, quota, payer, usage, GroupDetail.Seats.from(json.optJSONObject("seats")))
                }
                else -> null
            }
        }

        /* What the page shows after a read: what it read, none included (billing turned off); what it showed before only when the read failed, or, with nothing to keep, that it failed. */
        fun after(previous: Read?, read: Result<Read>): Read = read.fold({ it }, { previous?.takeIf { !it.failed } ?: Read(null, null, failed = true) })

        /* The family's plan and what is free, read for `session` (a member of the family). */
        fun read(context: android.content.Context, session: Shared.Session, groupId: String): Read {
            if (!FamilyRecords.valid(groupId.lowercase())) return Read(null, null)
            return Read(from(Auth.familyBilling(context, groupId.lowercase(), session)), runCatching { Auth.storage(context, session) }.getOrNull())
        }
    }
}

package com.hushos.app.ui.sharing

import com.hushos.app.data.drive.LinkView
import com.hushos.app.data.drive.NodeView
import com.hushos.app.data.editor.ImageEditing
import com.hushos.app.data.trust.OwnedShare
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.Vault
import com.hushos.app.ui.drive.DriveState
import com.hushos.app.ui.drive.DriveViewModel
import com.hushos.app.ui.drive.capabilitiesOf
import com.hushos.app.ui.drive.receivedVia

/*
 * Who this account has given an item to: people by first name with whether they can edit, and
 * live links. `accounts`: who each of `people` is, in their order (two may have one first name).
 */
data class Access(val people: List<Pair<String, Boolean>>, val links: Int, val accounts: List<Account> = emptyList()) {
    /* `name`: in full. */
    data class Account(val id: String, val name: String)

    val shared get() = people.isNotEmpty() || links > 0
}

/* What a row says about who can open it. */
sealed interface WhoCanOpen {
    data object OnlyYou : WhoCanOpen
    data object SameAsFolder : WhoCanOpen
    data object AnyoneWithLink : WhoCanOpen
    /* `roles`: whether what each can do is known (a family folder's grants name people only). */
    data class People(val people: List<Pair<String, Boolean>>, val roles: Boolean = true) : WhoCanOpen
    /* A family folder's item nothing is shared from: the family's. */
    data class Family(val name: String) : WhoCanOpen
}

/*
 * Rows say who can open them only when it is known: once this session has the
 * account's shares and links, and only for items in the account's own drive
 * (a folder someone shared with you is theirs to describe). Otherwise the row
 * says nothing about it rather than guess "Only you".
 */
fun whoCanOpen(model: DriveViewModel, state: DriveState, item: Opened): WhoCanOpen? {
    if (!capabilitiesOf(model, state, item).whoCanOpen) return null
    // A family folder's: from the folder's own grants, as every member sees them; nothing until they are known.
    model.families.familyNameOf(item.node.workspaceId)?.let { family ->
        return familyRowWho(state.familyGrants[item.node.workspaceId.lowercase()] ?: return null, family, item.id) { parentIn(model, item, it) }
    }
    val access = state.access ?: return null
    val own = state.rootId?.let { model.item(it) }?.node?.workspaceId ?: return null
    if (item.node.workspaceId != own) return null
    access[item.id]?.takeIf { it.shared }?.let { mine ->
        return if (mine.links > 0) WhoCanOpen.AnyoneWithLink else WhoCanOpen.People(mine.people)
    }
    return if (sharedAbove(model, access, item) != null) WhoCanOpen.SameAsFolder else WhoCanOpen.OnlyYou
}

private fun parentIn(model: DriveViewModel, item: Opened, id: String): String? = model.itemIn(item.node.workspaceId, id)?.node?.parentId

/* A family folder's grants by item: its people's first names, and the links that still open. */
fun grantIndex(grants: com.hushos.app.data.drive.WorkspaceGrants, now: java.time.Instant): Map<String, Access> {
    val people = grants.shares.distinctBy { it.nodeId to it.granteeId }.groupBy { it.nodeId }
    val links = grants.links.filter { (_, end) -> end?.let { runCatching { java.time.Instant.parse(it).isAfter(now) }.getOrDefault(true) } ?: true }
        .groupingBy { it.first }.eachCount()
    return (people.keys + links.keys).associateWith { id ->
        val shares = people[id].orEmpty()
        Access(shares.map { com.hushos.app.data.trust.firstNameOf(it.name) to false }, links[id] ?: 0, accounts = shares.map { Access.Account(it.granteeId, it.name) })
    }
}

/* Everyone in `path`, each person once, and all its links: a folder opens to whoever can open one above it. */
private fun together(path: List<Access>): Access {
    val people = path.flatMap { it.accounts.zip(it.people) }.distinctBy { (account) -> account.id }
    return Access(people.map { it.second }, path.sumOf { it.links }, people.map { it.first })
}

/* The grants on `itemId`'s path in a family folder, the nearest first: on the item itself, and on each folder above it. */
private fun grantsUp(index: Map<String, Access>, itemId: String, parentOf: (String) -> String?): List<Pair<String, Access>> {
    val path = ArrayList<Pair<String, Access>>()
    var at: String? = itemId
    val seen = HashSet<String>()
    while (at != null && seen.add(at)) {
        index[at]?.takeIf { it.shared }?.let { path.add(at!! to it) }
        at = parentOf(at)
    }
    return path
}

/*
 * Everyone outside the family who can open `folderId`, by its own grants and those of every folder above it, with the
 * nearest folder that is shared. Null for nobody, and while a folder above isn't here to ask about.
 */
fun familyOutside(index: Map<String, Access>, folderId: String, nodeOf: (String) -> NodeView?): Pair<String, Access>? {
    var top = false
    val path = grantsUp(index, folderId) { id -> nodeOf(id)?.let { node -> node.parentId.also { if (it == null) top = true } } }
    return if (top && path.isNotEmpty()) path.first().first to together(path.map { it.second }) else null
}

/* A family folder row's who, in My files' terms: its own people or link, the same as a folder above, else the family. */
fun familyRowWho(index: Map<String, Access>, family: String, itemId: String, parentOf: (String) -> String?): WhoCanOpen {
    val (at, access) = grantsUp(index, itemId, parentOf).firstOrNull() ?: return WhoCanOpen.Family(family)
    return when {
        at != itemId -> WhoCanOpen.SameAsFolder
        access.links > 0 -> WhoCanOpen.AnyoneWithLink
        else -> WhoCanOpen.People(access.people, roles = false)
    }
}

/* The same in full for an item's sheet: "Everyone in The Lees, Ana and anyone with the link". */
fun familySentence(index: Map<String, Access>, family: String, itemId: String, parentOf: (String) -> String?): String {
    val who = together(grantsUp(index, itemId, parentOf).map { it.second })
    return names(listOf("Everyone in $family") + who.people.map { it.first } + if (who.links > 0) listOf("anyone with the link") else emptyList())
}

/* Every folder above `item` that is shared, by `access`, the nearest first. */
fun sharedFolders(model: DriveViewModel, access: Map<String, Access>, item: Opened): List<Pair<Opened, Access>> {
    val found = ArrayList<Pair<Opened, Access>>()
    // Where it is now: a folder on screen keeps the row it was opened with, and may have been moved since.
    var cursor = (model.itemIn(item.node.workspaceId, item.id) ?: item).node.parentId
    var steps = 0
    while (cursor != null && steps++ < 256) {
        val folder = model.itemIn(item.node.workspaceId, cursor) ?: break
        access[folder.id]?.takeIf { it.shared }?.let { found.add(folder to it) }
        cursor = folder.node.parentId
    }
    return found
}

/*
 * The nearest folder above `item` (or `item` itself, when `self`) that this account shared, with everyone it and the
 * folders above it are open to.
 */
fun sharedAbove(model: DriveViewModel, access: Map<String, Access>, item: Opened, self: Boolean = false): Pair<Opened, Access>? {
    val path = listOfNotNull(access[item.id]?.takeIf { self && it.shared }?.let { item to it }) + sharedFolders(model, access, item)
    return path.firstOrNull()?.first?.to(together(path.map { it.second }))
}

/* "Only you", "Sam can edit", "Sam, Priya and Erik", "Anyone with the link", "Same as folder". */
fun WhoCanOpen.label(): String = when (this) {
    WhoCanOpen.OnlyYou -> "Only you"
    WhoCanOpen.SameAsFolder -> "Same as folder"
    WhoCanOpen.AnyoneWithLink -> "Anyone with the link"
    is WhoCanOpen.Family -> "Everyone in $name"
    is WhoCanOpen.People -> if (people.size == 1 && roles) "${people[0].first} can ${if (people[0].second) "edit" else "view"}" else names(people.map { it.first })
}

/* "Sam", "Sam and Priya", "Sam, Priya and Erik". */
fun names(list: List<String>): String = when (list.size) {
    0 -> ""
    1 -> list[0]
    else -> list.dropLast(1).joinToString(", ") + " and " + list.last()
}

/* The banner over a folder: who can open it, the folder that is shared (it, or one above it), and whether this account may manage that. */
class OpenTo(val folder: Opened, val text: String, val linked: Boolean, val mayManage: Boolean)

/*
 * What the banner over `folder` says: in My files while this account shared it or a folder above it; in a family's folder
 * while anyone outside the family can open it, by the family's grants, the same for every member. Null for none, and while
 * that isn't known.
 */
fun openTo(model: DriveViewModel, state: DriveState, folder: Opened): OpenTo? {
    val workspace = folder.node.workspaceId
    model.families.familyNameOf(workspace)?.let { family ->
        val grants = state.familyGrants[workspace.lowercase()] ?: return null
        val (id, who) = familyOutside(grants, folder.id) { id ->
            // As it is now: the folder on screen keeps the row it was opened with, and may have been moved since.
            (model.itemIn(workspace, id) ?: folder.takeIf { it.id == id })?.node
        } ?: return null
        val shared = if (id == folder.id) folder else model.itemIn(workspace, id) ?: return null
        return OpenTo(shared, bannerText(who, "Everyone in $family"), who.links > 0, mayManage = capabilitiesOf(model, state, shared).share)
    }
    if (workspace != state.rootId?.let { model.item(it) }?.node?.workspaceId) return null
    return sharedAbove(model, state.access ?: return null, folder, self = true)?.let { (shared, who) -> OpenTo(shared, bannerText(who, "You"), who.links > 0, mayManage = true) }
}

/* "You, Sam and Priya can open everything in this folder.", or "Everyone in Holm and Ana can …" (`first`). */
private fun bannerText(access: Access, first: String): String {
    val who = listOf(first) + access.people.map { it.first } + if (access.links > 0) listOf("anyone with the link") else emptyList()
    return "${names(who)} can open everything in this folder."
}

/*
 * Who can open an item, as a whole sentence with you first, for Info and other detail lists:
 * "Only you", "You and Sam", "You, Sam and anyone with the link". Its own sharing and that of every folder
 * it sits in; someone else's item says whose it is.
 */
fun whoCanOpenSentence(model: DriveViewModel, state: DriveState, item: Opened): String? {
    receivedVia(model, state, item)?.let { mount -> return "Shared by " + mount.share.granterName.ifEmpty { mount.share.granterEmail } }
    model.families.familyNameOf(item.node.workspaceId)?.let { family ->
        return familySentence(state.familyGrants[item.node.workspaceId.lowercase()] ?: return null, family, item.id) { parentIn(model, item, it) }
    }
    val access = state.access ?: return null
    val own = state.rootId?.let { model.item(it) }?.node?.workspaceId ?: return null
    if (item.node.workspaceId != own) return "Shared with you"
    val who = sharedAbove(model, access, item, self = true)?.second ?: return "Only you"
    return names(listOf("You") + who.people.map { it.first } + if (who.links > 0) listOf("anyone with the link") else emptyList())
}

/*
 * Who can open each of one's own shared items, from GET /shares/mine: an item with nobody on it and no link still open
 * isn't in it.
 */
internal fun accessOf(shares: List<Pair<OwnedShare, NodeView>>, links: List<Pair<LinkView, NodeView>>): Map<String, Access> {
    fun name(share: OwnedShare) = share.granteeName.trim().split(' ').firstOrNull { it.isNotEmpty() } ?: share.granteeEmail.substringBefore('@')
    val people = shares.groupBy({ it.second.id }, { it.first })
    val open = links.filter { (link, _) -> !link.ended }.groupingBy { it.second.id }.eachCount()
    return (people.keys + open.keys).associateWith { id ->
        val rows = people[id].orEmpty()
        Access(rows.map { name(it) to (it.role == "editor") }, open[id] ?: 0, rows.map { Access.Account(it.granteeId, it.granteeName.ifEmpty { it.granteeEmail }) })
    }
}

/*
 * Who can open a file of the own drive as its server says now, for a save that can't rest on what this phone last heard
 * (another device may have shared it, or moved a folder above it into a shared one): its folders and what is shared, both
 * asked afresh. Folders that don't lead to the drive's top one, or a file of another drive, are possibly shared, naming
 * "People who can open this folder" (ImageEditing.ownAudience).
 */
fun Vault.sharingNow(file: Opened): ImageEditing.Sharing {
    val parent = file.node.parentId
    if (parent == null || !workspaceId.equals(file.node.workspaceId, ignoreCase = true)) return ImageEditing.Sharing(true, ImageEditing.PEOPLE_OF_FOLDER)
    val listing = api.children(parent, file.node.workspaceId, null)
    val (shares, links) = api.sharedByMe()
    val access = accessOf(shares, links)
    return ImageEditing.ownAudience(file.id, parent, (listing.ancestors + listing.folder).associate { it.id to it.parentId }) { id ->
        access[id]?.let { shared -> shared.people.map { it.first } to (shared.links > 0) }
    }
}

/* One place on a family item's path (a folder above it, or the item) and what it is shared with outside the family. */
data class PathGrants(val id: String, val name: String, val shares: List<com.hushos.app.data.trust.OwnedShare>, val links: List<com.hushos.app.data.drive.LinkView>)

/*
 * Who can open an item in a family folder, as Info lists it (the web's FamilyAccess): the family, then each person it is
 * shared with once, by the nearest grant, saying which folder it comes through when it isn't the item's own ("Ana Ruiz,
 * through “Taxes”"), then "Anyone with the link" while a link that hasn't ended reaches it. `path`: the top first, the
 * item last.
 */
fun familyWhoCanOpen(family: String, path: List<PathGrants>, itemId: String, now: java.time.Instant): List<String> {
    val people = LinkedHashMap<String, String>()
    var linked = false
    for (at in path.reversed()) {
        val through = if (at.id == itemId) "" else ", through “${at.name}”"
        for (share in at.shares) people.putIfAbsent(share.granteeId.lowercase(), share.granteeName.ifEmpty { share.granteeEmail } + through)
        if (at.links.any { link -> link.expiresAt?.let { runCatching { java.time.Instant.parse(it).isAfter(now) }.getOrDefault(true) } ?: true }) linked = true
    }
    return listOf("Everyone in $family") + people.values + if (linked) listOf("Anyone with the link") else emptyList()
}

/* A family item's path for Info: the grants on each place, the top first and the item last, and whether every place was found. */
data class FamilyPath(val grants: List<PathGrants>, val complete: Boolean)

/* How many folders up from an item Info goes: the top is depth 0, so the deepest item has this many above it. */
const val FAMILY_PATH_DEPTH = 64

/*
 * A place's shares and links, each read on its own: one lookup failing keeps what the other found, and the place is then
 * not whole. A session that ended ends the read.
 */
private class PlaceGrants(val shares: List<com.hushos.app.data.trust.OwnedShare>?, val links: List<com.hushos.app.data.drive.LinkView>?) {
    val whole: Boolean get() = shares != null && links != null
    fun at(id: String, name: String) = PathGrants(id, name, shares.orEmpty(), links.orEmpty())

    companion object {
        fun read(shares: () -> List<com.hushos.app.data.trust.OwnedShare>, links: () -> List<com.hushos.app.data.drive.LinkView>) = PlaceGrants(attempt(shares), attempt(links))
    }
}

private fun <T> attempt(read: () -> T): T? = try { read() } catch (error: Exception) {
    if (error is com.hushos.app.data.drive.NotAuthenticated) throw error
    null
}

/*
 * The path from a family item up to its family folder's top (no parent), each place's shares and links read: up to
 * FAMILY_PATH_DEPTH steps up, each missing folder above looked up in its workspace (`parentOf`), never one met twice. A
 * lookup that failed, a folder above that can't be found, a loop, or a path deeper than that is incomplete, never a shorter
 * list taken for all; the walk goes on through every folder it can reach.
 */
fun familyPath(item: Opened, sharesOf: (Opened) -> List<com.hushos.app.data.trust.OwnedShare>, linksOf: (Opened) -> List<com.hushos.app.data.drive.LinkView>,
    parentOf: (workspaceId: String, parentId: String) -> Opened?): FamilyPath {
    val path = ArrayList<PathGrants>()
    val seen = HashSet<String>()
    var whole = true
    var at: Opened = item
    while (true) {
        if (!seen.add(at.id.lowercase()) || path.size > FAMILY_PATH_DEPTH) return FamilyPath(path.reversed(), complete = false)
        val place = at
        val read = PlaceGrants.read({ sharesOf(place) }, { linksOf(place) })
        whole = whole && read.whole
        path.add(read.at(at.id, at.name))
        val parent = at.node.parentId ?: return FamilyPath(path.reversed(), complete = whole)
        at = attempt { parentOf(place.node.workspaceId, parent) } ?: return FamilyPath(path.reversed(), complete = false)
    }
}

/*
 * Who has a file through its place as the server has it now, for Replace and delete's question: the item, its folder and
 * every folder above it as listed this moment (`listing`: the folder's pages), never as this phone last saw them, with each
 * one's shares and links read now. The item no longer in its folder, a folder missing from the way up, or a lookup that
 * failed leaves it incomplete; with no listing at all the folders this phone knows are asked (`known`), and it is incomplete.
 */
fun pathNow(item: Opened, listing: (folderId: String, after: String?) -> com.hushos.app.data.drive.Listing, known: (parentId: String) -> com.hushos.app.data.drive.NodeView?,
    sharesOf: (nodeId: String) -> List<com.hushos.app.data.trust.OwnedShare>, linksOf: (nodeId: String) -> List<com.hushos.app.data.drive.LinkView>): FamilyPath {
    var whole = true
    val above = HashMap<String, com.hushos.app.data.drive.NodeView>()
    item.node.parentId?.let { folderId ->
        var here = false
        var after: String? = null
        val listed = attempt {
            do {
                val page = listing(folderId, after)
                if (page.folder.id != folderId) throw com.hushos.app.data.drive.ApiError(502, "HushOS answered with a different folder.")
                (page.ancestors + page.folder).forEach { above[it.id] = it }
                here = page.children.any { it.id == item.id }
                after = page.nextCursor
            } while (!here && after != null)
        } != null
        if (!listed || !here) whole = false
    }
    val places = arrayListOf(item.id)
    var next = item.node.parentId
    while (next != null) {
        if (next in places || places.size > FAMILY_PATH_DEPTH) { whole = false; break }
        places.add(next)
        val folder = above[next] ?: known(next)?.also { whole = false }
        if (folder == null) { whole = false; break }
        next = folder.parentId
    }
    val grants = places.map { id ->
        PlaceGrants.read({ sharesOf(id) }, { linksOf(id) }).also { if (!it.whole) whole = false }.at(id, "")
    }
    return FamilyPath(grants.reversed(), complete = whole)
}

const val COULDNT_CHECK_WHO = "HushOS couldn’t check who else could already have it."

/*
 * Who could already have opened or kept a photo, for Replace and delete: in a family folder the family first, then everyone
 * outside it the item or a folder above it is shared with, whichever member made it; in My files whoever it is shared with
 * the same way; and anyone with a link (one that has ended included: it could have been used before). Not all of it read:
 * said first, with whom is known. Empty when nobody else has it.
 */
fun alreadyOpenedBy(family: String?, path: FamilyPath?): String {
    val people = LinkedHashMap<String, String>()
    val places = path?.grants.orEmpty().reversed()
    for (at in places) for (share in at.shares) people.putIfAbsent(share.granteeId.lowercase(), share.granteeName.ifEmpty { share.granteeEmail })
    val known = com.hushos.app.data.transfers.ImageClean.alreadyOpened(listOfNotNull(family?.let { "Everyone in $it" }) + people.values, linked = places.any { it.links.isNotEmpty() })
    return if (path?.complete == true) known else listOf(COULDNT_CHECK_WHO, known).filter { it.isNotEmpty() }.joinToString(" ")
}

/* What Info says of who can open a family item. */
sealed interface FamilyWho {
    data object Loading : FamilyWho
    data class Lines(val lines: List<String>) : FamilyWho
    /* A share or link that couldn't be read, or a folder above that couldn't be found: never the family alone. */
    data object Incomplete : FamilyWho
}

const val WHO_INCOMPLETE = "Couldn’t load everyone who can open this."

fun familyWho(family: String, path: FamilyPath?, itemId: String, now: java.time.Instant): FamilyWho =
    if (path == null || !path.complete) FamilyWho.Incomplete else FamilyWho.Lines(familyWhoCanOpen(family, path.grants, itemId, now))

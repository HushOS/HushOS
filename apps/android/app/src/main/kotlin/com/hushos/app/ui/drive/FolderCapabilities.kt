package com.hushos.app.ui.drive

import com.hushos.app.data.editor.EditRights
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.mayReportSent
import com.hushos.app.ui.viewers.EditorWords

/*
 * Where an item is, as far as what may be done with it goes (docs/folder-capabilities.md). My files, a family folder and
 * something shared with this person are one screen (BrowseScreen); what differs between them is FolderCapabilities.
 */
sealed interface FolderPlace {
    /*
     * In this account's own files. `known`: its own workspace is loaded, so the item is known to be its own; until then
     * it is taken for its own (as Android always has), but nothing is written beside it (EditRights).
     */
    data class Mine(val known: Boolean = true) : FolderPlace

    /*
     * In a family folder. `writable`: this person may write there and this device could check the family's keys.
     * `waiting`: a key change has not reached the folder yet, so nothing new is wrapped under its key until it has
     * (uploads wait it out in the queue meanwhile). `mayShare`: the family's sharing setting lets this person share from its
     * folders (AcceptedRosters.mayShare, docs/family-sharing-design.md 1).
     */
    data class Family(val writable: Boolean, val waiting: Boolean, val mayShare: Boolean = false) : FolderPlace

    /*
     * Shared with this person by someone else. `editor`: the share nearest the item makes them an editor. `besideIt`:
     * they may also add beside it (EditRights: a share on a folder above it, an editor's), which a file shared on its own
     * never allows, since its folder can't be listed for a save.
     */
    data class Shared(val editor: Boolean, val besideIt: Boolean = editor) : FolderPlace
}

/*
 * What the folder screen offers for an item, decided here and nowhere else: the item sheet, the selection bar, the + menu,
 * the paste bar, Info and the versions sheet all read it. Cell for cell the table in docs/folder-capabilities.md, as the
 * web's folderCapabilities and iOS's FolderCapabilities give it; FolderCapabilitiesTest pins it.
 */
data class FolderCapabilities(
    /* Open, preview, download, Send a copy. */
    val open: Boolean,
    val info: Boolean,
    val versions: Boolean,
    /* Copy within the same place; only Move crosses between My files and a family folder. */
    val copy: Boolean,
    /* Keep on this phone. */
    val keepOffline: Boolean,
    /* Rename, move, colour, Move to Trash, and an earlier version restored or deleted. */
    val change: Boolean,
    /* Upload and paste: an upload into a family folder waits out a key change in the queue. */
    val add: Boolean,
    /* A new folder (and Upload folder, which makes them) is wrapped under this one's key, so it waits for a key change. */
    val newFolder: Boolean,
    /* Edit, Convert, Edit pages, Extract, Compress: their results land beside the source. */
    val editTools: Boolean,
    /* Change what tags an item carries, and the tag list of its place (a read-only family folder shows its tags only). */
    val tags: Boolean,
    /* Share with people, links, and Who can open as a way into them. */
    val share: Boolean,
    /*
     * Who can open, on rows and in Info: in My files this account's own sharing; in a family folder its shares and links,
     * which every member sees whatever the sharing setting; never what someone else shared.
     */
    val whoCanOpen: Boolean,
    /* A re-encrypted copy of someone else's item into My files. */
    val saveCopy: Boolean,
    val report: Boolean,
    /*
     * Restore and Delete forever, from the Trash: only where this device may write. What an editor trashed in someone
     * else's folder is in its owner's Trash, never this person's.
     */
    val restore: Boolean,
    private val updateOwed: Boolean = false,
) {
    /* Report in an item's own menu: also a file that came by a link, whoever's it is now, but nothing while the server refuses this version. */
    fun reports(item: Opened): Boolean = report || !updateOwed && item.mayReportSent

    /* Whether a selection can start here: it has to be able to do something beyond sending a copy. */
    val selects: Boolean get() = copy || change

    companion object {
        /*
         * `updateOwed`: the server serves this version no more (AppUpdate), so only what is on this phone works, wherever it is
         * from: a kept file opens, goes to another app, and comes off the phone.
         */
        fun of(place: FolderPlace, updateOwed: Boolean = false): FolderCapabilities = if (updateOwed) FolderCapabilities(
            open = true, info = false, versions = false, copy = false, keepOffline = true, change = false, add = false, newFolder = false,
            editTools = false, tags = false, share = false, whoCanOpen = false, saveCopy = false, report = false, restore = false, updateOwed = true,
        ) else when (place) {
            is FolderPlace.Mine -> FolderCapabilities(
                open = true, info = true, versions = true, copy = true, keepOffline = true, change = true, add = true, newFolder = true,
                editTools = place.known, tags = true, share = true, whoCanOpen = true, saveCopy = false, report = false, restore = true,
            )
            is FolderPlace.Family -> FolderCapabilities(
                open = true, info = true, versions = true,
                // Within the same family folder only (Vault.copyInside), while this device may write there.
                copy = place.writable,
                // Writable here or not: kept as the family's, under its keys, and deleted with it (FamilyKeeps, Offline.Family).
                keepOffline = true,
                change = place.writable,
                add = place.writable,
                newFolder = place.writable && !place.waiting,
                editTools = place.writable && !place.waiting,
                // The family folder's own tag list, sealed under its area key, which a key change re-seals with the member
                // list itself (not the walk): like colour, while this device may write there. A read-only folder still
                // shows its tags. Sharing as the family's setting allows this person, where a share's record can be
                // signed now: writable here, and no key change on its way to the item.
                tags = place.writable,
                share = place.mayShare && place.writable && !place.waiting, whoCanOpen = true, saveCopy = false, report = false,
                // Putting back or deleting forever is a write like any other (a key change holds up neither).
                restore = place.writable,
            )
            // Earlier versions are an editor's to see; tools need an editor's share on a folder above.
            is FolderPlace.Shared -> FolderCapabilities(
                open = true, info = true, versions = place.editor, copy = true, keepOffline = true,
                change = place.editor, add = place.editor, newFolder = place.editor, editTools = place.besideIt,
                tags = false, share = false, whoCanOpen = false, saveCopy = true, report = true, restore = false,
            )
        }

        /* What a selection may have done to it: only what every item in it may. */
        fun all(places: List<FolderPlace>): FolderCapabilities {
            val each = places.map(::of)
            fun every(cell: (FolderCapabilities) -> Boolean) = each.isNotEmpty() && each.all(cell)
            return FolderCapabilities(
                open = every { it.open }, info = every { it.info }, versions = every { it.versions }, copy = every { it.copy },
                keepOffline = every { it.keepOffline }, change = every { it.change }, add = every { it.add }, newFolder = every { it.newFolder },
                editTools = every { it.editTools }, tags = every { it.tags }, share = every { it.share },
                whoCanOpen = every { it.whoCanOpen }, saveCopy = every { it.saveCopy },
                report = every { it.report }, restore = every { it.restore },
            )
        }
    }
}

/*
 * Whether a family folder's key change hasn't reached `folder` yet (the web's waitsForKeyChange, keyChangeAhead in its
 * sync): its own key, or the key of the folder it sits in, is still below the run's target. Nothing runs: no wait.
 */
fun waitsForKeyChange(targetEpoch: ULong?, folder: com.hushos.app.data.drive.NodeView): Boolean {
    val target = targetEpoch ?: return false
    return folder.keyEpoch < target || (folder.parentId != null && folder.parentKeyEpoch < target)
}

/*
 * What a selection does: what every chosen item may, by each one's own place (a file inside an editor's share may be
 * converted beside itself even where the share's top folder takes nothing beside it); with nothing chosen, the folder's.
 */
fun FolderCapabilities.Companion.forSelection(folder: FolderPlace, chosen: List<FolderPlace>): FolderCapabilities =
    if (chosen.isEmpty()) of(folder) else all(chosen)

/*
 * What Remove location and camera details offers for an image in `place`, of what its kind allows (`plan`). The cleaned copy
 * lands beside it and is shared at once, and a replacement is a new version with the earlier ones deleted: in a family
 * folder both need it writable here with no key change on its way, and replacing also that this device may change the file
 * and its versions, every one of them this person's to delete (`allTheirs`, as the server says). My files is as the kind allows.
 */
fun cleanIn(place: FolderPlace, plan: com.hushos.app.data.transfers.ImageClean.Plan, allTheirs: Boolean): com.hushos.app.data.transfers.ImageClean.Plan? {
    val can = FolderCapabilities.of(place)
    if (place is FolderPlace.Family && !can.editTools) return null
    return plan.copy(replaceable = plan.replaceable && can.change && can.versions && (place !is FolderPlace.Family || allTheirs))
}

/* The paste bar's words for a copy that would cross between a family folder and anywhere else. */
const val COPY_STAYS = "Use Move to take it to or from a family folder."

/*
 * Where `item` is: a family folder's (as its family stands on this device), this account's own, or someone's share.
 * `inside`: the item is the folder things are made in (the folder on screen); otherwise what an item's tools make lands
 * beside it, so a family's key change is judged at the folder it sits in.
 */
fun placeOf(model: DriveViewModel, state: DriveState, item: Opened, inside: Boolean = false): FolderPlace {
    val families = model.families
    if (families.isFamilyItem(item)) {
        val folder = if (inside) item else item.node.parentId?.let { model.itemIn(item.node.workspaceId, it) } ?: item
        return FolderPlace.Family(families.writable(item), families.waiting(folder), families.mayShare(item))
    }
    val own = state.rootId?.let { model.item(it) }?.node?.workspaceId
    if (own == null) return FolderPlace.Mine(known = false)
    if (item.node.workspaceId == own) return FolderPlace.Mine()
    val mounts = state.shares.orEmpty().mapNotNull { mount -> mount.root?.let { it to mount.share.role } }
    // A parent is in its child's workspace: looked up there, never by id alone.
    val besideIt = EditRights.mayEdit(item, own, mounts) { it.node.parentId?.let { id -> model.itemIn(it.node.workspaceId, id) } }
    return FolderPlace.Shared(receivedVia(model, state, item)?.share?.role == "editor", besideIt)
}

/*
 * Whether a file open in an editor may be changed where it is, by what the server listed last: what an editor's Save goes by
 * (TextEdit.toMine). Null where that can't be told now: no list yet, a share of its drive that didn't open, a family without
 * an accepted check or waiting for its new keys.
 */
fun mayChangeNow(model: DriveViewModel, state: DriveState, item: Opened): Boolean? {
    if (model.families.isFamilyItem(item)) return model.families.mayWriteNow(item.node.workspaceId)
    val own = model.currentVault?.ownWorkspaceId ?: return null
    if (item.node.workspaceId.equals(own, ignoreCase = true)) return true
    val here = state.shares?.filter { it.share.workspaceId.equals(item.node.workspaceId, ignoreCase = true) } ?: return null
    val mounts = here.mapNotNull { mount -> mount.root?.let { it to mount.share.role } }
    val may = EditRights.mayEdit(item, own, mounts) { it.node.parentId?.let { id -> model.itemIn(it.node.workspaceId, id) } }
    return may.takeIf { it || mounts.size == here.size }
}

/* Why it may not (`mayChangeNow` said no), as the editor says it over the text: it is still shared, to look at only, or no longer. */
fun whyUnchangeable(model: DriveViewModel, state: DriveState, item: Opened): String =
    if (model.families.isFamilyItem(item) || receivedVia(model, state, item) != null) EditorWords.viewOnly(item.name) else EditorWords.noLongerShared(item.name)

/*
 * Whether Move may put items into the folder `place` is: where files may be added, and, for folders from another drive (made
 * anew there, under its key), where a new folder may be. Asked of the very folder chosen, which may wait for a key change or
 * be a viewer's where its top folder doesn't or isn't.
 */
fun takesMoved(place: FolderPlace, across: Boolean, folders: Boolean): Boolean =
    FolderCapabilities.of(place).let { if (across && folders) it.newFolder else it.add }

/*
 * What a selection is for an action that takes a folder with all it holds (Copy, Move, Move to Trash, Compress, Save a copy):
 * something inside a folder that is picked too goes with it, never a second time or out of it. A search shows both.
 */
fun withoutInside(items: List<Opened>, parentOf: (Opened) -> Opened?): List<Opened> {
    fun key(item: Opened) = item.node.workspaceId.lowercase() to item.id
    val folders = items.filter { it.isFolder }.mapTo(HashSet(), ::key)
    if (folders.isEmpty() || items.size == 1) return items
    return items.filter { item -> generateSequence(parentOf(item), parentOf).take(256).none { key(it) in folders } }
}

/*
 * What an action on `asked` (the rows a sheet was opened for) takes now: each row as this phone holds it since, without the
 * ones that went. A list redrawn behind the sheet changes neither: a hit renamed elsewhere is still the one picked.
 */
fun standing(asked: List<Opened>, gone: (Opened) -> Boolean, now: (Opened) -> Opened?): List<Opened> = asked.filterNot(gone).map { now(it) ?: it }

/* What the folder screen offers for `item`. */
fun capabilitiesOf(model: DriveViewModel, state: DriveState, item: Opened, inside: Boolean = false): FolderCapabilities =
    FolderCapabilities.of(placeOf(model, state, item, inside), model.updateOwed)

/*
 * What a list outside the folder screen offers for an item (docs/folder-capabilities.md, Lists): Home, search, the Trash
 * and Shared with me each give a row its own place's capabilities. `top`: the row is the top of a share received (Shared
 * with me), with nothing of its owner's above it here: Move and Copy have no folder of that share to go to, and Move to
 * Trash would take it out of its owner's drive for everyone it is shared with, into the owner's Trash; all three are done
 * inside the shared folder. Rename and Colour (`item.change`) stay an editor's. iOS's ListCapabilities, cell for cell.
 */
data class ListCapabilities(val item: FolderCapabilities, val move: Boolean, val copy: Boolean, val trash: Boolean) {
    companion object {
        fun of(place: FolderPlace, top: Boolean = false): ListCapabilities {
            val item = FolderCapabilities.of(place)
            return ListCapabilities(item, move = item.change && !top, copy = item.copy && !top, trash = item.change && !top)
        }
    }
}

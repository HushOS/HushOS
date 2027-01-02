package com.hushos.app.ui.sharing

import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import com.hushos.app.data.drive.noAnswer
import com.hushos.app.data.vault.ChangesShown
import com.hushos.app.ui.Button
import com.hushos.app.ui.drive.leaving
import androidx.compose.runtime.retain.retain
import android.content.Context
import android.content.Intent
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.KeyboardArrowRight
import androidx.compose.material.icons.automirrored.outlined.Send
import androidx.compose.material.icons.outlined.Badge
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.ErrorOutline
import androidx.compose.material.icons.outlined.Flag
import androidx.compose.material.icons.outlined.Key
import androidx.compose.material.icons.outlined.LibraryAdd
import androidx.compose.material.icons.outlined.Link
import androidx.compose.material.icons.outlined.LinkOff
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material.icons.outlined.MoreVert
import androidx.compose.material.icons.outlined.PersonAdd
import androidx.compose.material.icons.outlined.PersonRemove
import androidx.compose.material.icons.outlined.QrCode2
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material.icons.outlined.VerifiedUser
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ExposedDropdownMenuDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextField
import androidx.compose.material3.TextFieldDefaults
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.text.withStyle
import com.hushos.app.data.trust.AccountChange
import com.hushos.app.data.trust.AccountChanged
import com.hushos.app.data.trust.Added
import com.hushos.app.data.trust.ContactStanding
import com.hushos.app.data.trust.GuardWords
import com.hushos.app.data.platform.Problems
import com.hushos.app.data.trust.ContactPin
import com.hushos.app.data.trust.Fingerprint
import com.hushos.app.data.drive.LinkKdf
import com.hushos.app.data.drive.LinkVault
import com.hushos.app.data.drive.LinkView
import com.hushos.app.data.trust.Lookup
import com.hushos.app.data.drive.OldLink
import com.hushos.app.data.vault.GrantUnrecorded
import com.hushos.app.data.vault.Listed
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.trust.OwnedShare
import com.hushos.app.data.trust.PeopleFilter
import com.hushos.app.data.trust.ShareRights
import com.hushos.app.data.drive.Reports
import com.hushos.app.data.transfers.ImageClean
import com.hushos.app.data.transfers.ImageConvertRefused
import com.hushos.app.data.transfers.rethrowIfCancelled
import com.hushos.app.ui.drive.StopWords
import com.hushos.app.ui.AccessText
import com.hushos.app.ui.Alpine
import com.hushos.app.ui.AlpineChip
import com.hushos.app.ui.BrandQr
import com.hushos.app.ui.DestinationBar
import com.hushos.app.ui.EmptyState
import com.hushos.app.ui.FieldLabel
import com.hushos.app.ui.NoKeyboardLearning
import com.hushos.app.ui.SecondButton
import com.hushos.app.ui.SecureWindow
import com.hushos.app.ui.SensitiveClipboard
import com.hushos.app.ui.Sheet
import com.hushos.app.ui.SkeletonRows
import com.hushos.app.ui.Subheader
import com.hushos.app.ui.account.PasswordField
import com.hushos.app.ui.drive.DriveState
import com.hushos.app.ui.drive.DriveViewModel
import com.hushos.app.ui.drive.KeptCopyFile
import com.hushos.app.ui.drive.Gate
import com.hushos.app.ui.drive.Mark
import com.hushos.app.ui.drive.SheetRow
import com.hushos.app.ui.drive.UnreadableRow
import com.hushos.app.ui.drive.cleanIn
import com.hushos.app.ui.drive.formatBytes
import com.hushos.app.ui.drive.mimeOf
import com.hushos.app.ui.drive.placeOf
import com.hushos.app.ui.drive.AskThumbnail
import com.hushos.app.ui.drive.thumbnailKey
import com.hushos.app.ui.drive.whenText
import com.hushos.app.ui.openWith
import com.hushos.app.ui.sensitiveClip
import com.hushos.app.ui.shareChooser
import com.hushos.tokens.AlpineRadius
import com.hushos.tokens.AlpineSpace
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.temporal.ChronoUnit
import java.util.Locale
import java.util.Optional

/* A link carries its key: copied as sensitive, and gone from the clipboard after two minutes (SensitiveClipboard). */
internal fun copyToClipboard(context: Context, label: String, text: String) = SensitiveClipboard.copy(context, label, text)

private fun firstName(name: String, email: String = "") = name.trim().split(Regex("\\s+")).firstOrNull { it.isNotEmpty() } ?: email.substringBefore('@')

/* "12 October": the day a link ends, as the web writes it. */
internal fun longDate(iso: String): String? = runCatching {
    DateTimeFormatter.ofPattern(android.text.format.DateFormat.getBestDateTimePattern(Locale.UK, "dMMMM"), Locale.UK).format(Instant.parse(iso).atZone(ZoneId.systemDefault()))
}.getOrNull()

/* "today", "yesterday", "14 Aug": when something was shared or a link made, mid-sentence. */
private fun sharedOn(iso: String): String? =
    runCatching { whenText(Instant.parse(iso).toEpochMilli(), time = false) }.getOrNull()?.replaceFirstChar { it.lowercase() }

/* "Opened 3 times · ends 12 October · password", or "Not opened yet", in the web's words. */
internal fun describeLink(link: LinkView): String = listOfNotNull(
    if (link.useCount == 0) "Not opened yet" else "Opened ${if (link.useCount == 1) "once" else "${link.useCount} times"}",
    link.expiresAt?.let { longDate(it) }?.let { "ends $it" },
    if (link.hasPassword) "password" else null,
).joinToString(" · ")

/* A person as initials on one of the four avatar tints, the same tint every time for the same account. */
@Composable
fun PersonAvatar(name: String, seed: String, size: Dp = 40.dp) {
    val alpine = Alpine.colors
    // The web's hash (31 * h + UTF-16 unit, 32-bit) and |h| mod n, so a person has one colour everywhere.
    val (background, ink) = alpine.avatars[Math.abs(seed.hashCode() % alpine.avatars.size)]
    val initials = name.trim().split(Regex("[\\s@.]+")).filter { it.isNotEmpty() }.take(2).joinToString("") { it.take(1).uppercase() }.ifEmpty { "?" }
    Box(Modifier.size(size).background(background, CircleShape), contentAlignment = Alignment.Center) {
        // Sized by the circle, not the text size: grown past it, the letters were cut off.
        val letters = with(LocalDensity.current) { (size * 0.38f).toSp() }
        Text(initials, color = ink, fontSize = letters, lineHeight = letters, fontWeight = FontWeight.SemiBold)
    }
}

/*
 * Who can open this?: the people an item is shared with, each with what they can do, people who have it through a
 * folder above, and its links. Someone new is added by their email and shared with in one step, with the role chosen
 * on its own line under the field (docs/optional-verification.md 6.3); an account that changed waits for Review, which
 * takes the sheet's place, and what it stopped runs again once Review settled it. Stopping a share never waits on Review.
 */
/*
 * A failed share or link of a cleaned photo in words: why, then what became of its copy; null for a stop with nothing to say
 * of one. `otherwise`: what it was doing, when the failure says nothing.
 */
internal fun cleanedFailure(failure: Throwable, otherwise: String): String? = when (failure) {
    is kotlinx.coroutines.CancellationException -> null
    is ImageConvertRefused -> failure.message
    is ImageClean.NotShared -> if (failure.stopped) failure.copy else failure.words(cleanedFailure(failure.why, otherwise) ?: otherwise)
    // Made, its note in the settings failed: its own sentence.
    is GrantUnrecorded -> failure.message
    // Core and family refusals written for people are said as they are.
    is com.hushos.app.data.families.FamilyFailure -> com.hushos.app.data.families.FamilyWords.error(failure)
    else -> Problems.say(failure, otherwise)
}

/*
 * What a changed account stopped, for Review: the account, and the original already replaced for the share, which another try
 * goes to as it is. A cleaned photo's share may meet it on the way too (NotShared). Null for any other failure.
 */
internal fun changedAccount(failure: Throwable): Pair<com.hushos.app.data.trust.AccountChange, ImageClean.Cleaned?>? = when (failure) {
    is AccountChanged -> failure.change to null
    is ImageClean.NotShared -> (failure.why as? AccountChanged)?.let { it.change to failure.replaced }
    else -> null
}

/*
 * An act Review holds up. `choice` as it was pressed; `replaced`: its original, already replaced. It goes on with the account
 * Review was about, whoever the address belongs to by then: by the pin, or with nobody pinned, only while it is `account`'s.
 */
internal sealed interface Interrupted {
    data class Share(val pin: ContactPin, val role: String, val choice: ImageClean.Choice, val replaced: ImageClean.Cleaned? = null) : Interrupted
    data class New(val email: String, val account: String, val role: String, val choice: ImageClean.Choice, val replaced: ImageClean.Cleaned? = null) : Interrupted

    companion object {
        /* A share with somebody new, by whether they were a contact (`pin`) when `change` stopped it. */
        fun ofNew(change: com.hushos.app.data.trust.AccountChange, pin: ContactPin?, email: String, role: String, choice: ImageClean.Choice, replaced: ImageClean.Cleaned?): Interrupted =
            if (pin != null) Share(pin, role, choice, replaced) else New(email, change.contactId, role, choice, replaced)
    }
}

/* What waits for "Replace and delete the original?": a share, someone new, or a new link. */
private sealed interface ReplaceAct {
    data class Share(val pin: ContactPin, val role: String) : ReplaceAct
    data class New(val email: String, val role: String, val account: String?) : ReplaceAct
    data object Link : ReplaceAct
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ShareSheet(model: DriveViewModel, state: DriveState, start: Opened, dismiss: () -> Unit) {
    val alpine = Alpine.colors
    val scope = rememberCoroutineScope()
    // The sheet can move up to the folder someone has access through.
    var target by retain { mutableStateOf(start) }
    val item = model.item(target.id) ?: target
    var shares by remember(target.id) { mutableStateOf<List<OwnedShare>?>(null) }
    var pins by remember { mutableStateOf<List<ContactPin>>(emptyList()) }
    var links by remember(target.id) { mutableStateOf<List<Pair<LinkView, String?>>?>(null) }
    // Links that let people add files (AddLinksUi.kt). `offers` is null until the server has said whether it has them: a new
    // link would otherwise be one to view, to somebody who wants to be sent files. A file has none.
    var offers by remember(target.id) { mutableStateOf<Boolean?>(null) }
    var offersFailed by remember(target.id) { mutableStateOf<String?>(null) }
    var adding by remember(target.id) { mutableStateOf(com.hushos.app.data.vault.FolderAddLinks()) }
    var addUrls by remember(target.id) { mutableStateOf<Map<String, String>>(emptyMap()) }
    var asksNewLink by retain { mutableStateOf(false) }
    var turningOff by retain { mutableStateOf<AddLinkQuestion?>(null) }
    var ending by remember { mutableStateOf<String?>(null) }
    var query by rememberSaveable { mutableStateOf("") }
    var chosen by retain { mutableStateOf<ContactPin?>(null) }
    var role by retain { mutableStateOf("viewer") }
    var pending by remember { mutableStateOf<String?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var person by retain { mutableStateOf<OwnedShare?>(null) }
    var inherited by retain { mutableStateOf<Triple<String, String, Opened>?>(null) }
    // Review or Check it's Maya, in the sheet's place; the act a changed account stopped, and whether Review settled it.
    var step by retain { mutableStateOf<ContactStep?>(null) }
    var interrupted by retain { mutableStateOf<Interrupted?>(null) }
    var settled by retain { mutableStateOf(false) }
    // People on this item whose account changed (2.4): their row says so, and their role waits.
    var changed by retain { mutableStateOf<Set<String>>(emptySet()) }
    // Remove location and camera details (docs/editing-design.md, "As built: cleaned share copies"): a new file beside
    // the original by default, or the original replaced once confirmed.
    var clean by retain { mutableStateOf(false) }
    var cleanMode by retain { mutableStateOf(ImageClean.Mode.COPY) }
    // The original, replaced for a share a changed account stopped: what the next share or link from here goes to, held to that
    // version, until one is made or the option is touched.
    var held by retain { mutableStateOf<ImageClean.Cleaned?>(null) }
    var cleaning by remember { mutableStateOf(false) }
    var replacing by retain { mutableStateOf<ReplaceAct?>(null) }
    // The file's changes, read once as that question opens and kept past a rotation and its answer: a version since then is none it
    // told of. Null until they are, and nothing is replaced then.
    var askedAt by retain { mutableStateOf<ChangesShown?>(null) }
    var making by remember { mutableStateOf(false) }
    val context = LocalContext.current
    val plan = ImageClean.plan(item)
    // What of it this place offers now (a family folder: where this device may write, and no key change is on its way).
    // In a family folder replacing waits for the server to say every version is this person's to delete; kept by the version it said it of.
    var theirsAt by remember(target.id) { mutableStateOf<String?>(null) }
    LaunchedEffect(clean, target.id, item.node.currentVersion?.id) {
        val version = item.node.currentVersion?.id
        if (clean && plan?.replaceable == true && theirsAt != version && placeOf(model, state, item) is com.hushos.app.ui.drive.FolderPlace.Family && model.mayReplaceOriginal(item)) theirsAt = version
    }
    fun allTheirs(of: Opened) = theirsAt != null && theirsAt == of.node.currentVersion?.id
    val offered = plan?.let { cleanIn(placeOf(model, state, item), it, allTheirs(item)) }
    // The version this sheet opened for this item: what a replacement saves on top of, never one a refresh brought in.
    val openedVersion = rememberSaveable(target.id) { item.node.currentVersion?.id ?: "" }.ifEmpty { null }
    fun askToReplace(act: ReplaceAct) { askedAt = null; replacing = act }
    // One share or link at a time: every way in waits for the one under way.
    val busy = pending != null || making || cleaning
    /* The option as it stands, judged by the file as it is this moment, never as the sheet last drew it. */
    fun choiceNow(on: Boolean = clean, mode: ImageClean.Mode = cleanMode): ImageClean.Choice {
        val current = model.item(target.id) ?: target
        val able = ImageClean.plan(current)
        return ImageClean.choice(on, mode, able, able?.let { cleanIn(placeOf(model, state, current), it, allTheirs(current)) })
    }
    /* Asked to clean what can't be cleaned now (at once, or by the time Review or the question was answered): the words to stop with. */
    fun cantClean(choice: ImageClean.Choice): String? {
        val gone = choice == ImageClean.Choice.CANT || (choice.mode != null && choiceNow(on = true, choice.mode) == ImageClean.Choice.CANT)
        return if (gone) ImageClean.cantWords((model.item(target.id) ?: target).name) else null
    }
    /* This folder's links that let people add files; that the server didn't say is said. */
    suspend fun loadAdding() {
        val current = model.item(target.id) ?: target
        if (!current.isFolder) { offers = false; return }
        offersFailed = null
        try {
            val has = model.addLinks.offered()
            adding = if (has) model.addLinks.linksOf(current) else com.hushos.app.data.vault.FolderAddLinks()
            offers = has
            for (one in adding.links) if (one.link.maker != null && one.id !in addUrls) try {
                addUrls = addUrls + (one.id to model.addLinks.urlOf(one.link, current.node.workspaceId))
            } catch (failure: Exception) { failure.rethrowIfCancelled() }
        } catch (failure: Exception) {
            failure.rethrowIfCancelled()
            offersFailed = "Couldn’t check which links this folder can have."
        }
    }
    LaunchedEffect(target.id) { loadAdding() }
    /* `people`: look the people on it up again (opening, Review); a reload after this sheet's own share or role change doesn't. */
    suspend fun load(people: Boolean = true) {
        val current = model.item(target.id) ?: target
        shares = model.shares(current) ?: emptyList()
        pins = model.contacts() ?: emptyList()
        if (people) {
            // Met here too (2.4): who on this item has an account that changed, from the keys served now (kept a minute
            // by the vault, three at a time). A lookup that fails is said, never read as "nothing changed".
            val onIt = shares.orEmpty().mapNotNull { share -> pins.firstOrNull { it.userId.equals(share.granteeId, ignoreCase = true) } }
            val (moved, failure) = model.shareeChanges(onIt)
            changed = moved
            // Never over what a share said meanwhile (after Review both run).
            failure?.let { if (error == null) error = Problems.say(it, GuardWords.UNREADABLE) }
        }
        links = model.links(current) ?: emptyList()
    }
    LaunchedEffect(target.id) { load() }
    /*
     * What a share or a new link goes to: `source` (the item when it was pressed), or as `choice` says its cleaned copy or
     * the original replaced, on top of the version the sheet opened. `grant` runs on it: the item as it is (no cleaned one),
     * or what was cleaned, whose copy goes again when the share or link isn't made (shareCleaned, linkCleaned: the model sees
     * it through whatever happens to the sheet). Closing the sheet cancels this scope until the request is out. `replaced`:
     * what an earlier try already replaced the original with, so nothing is cleaned.
     */
    suspend fun onTarget(source: Opened, choice: ImageClean.Choice, replaced: ImageClean.Cleaned? = null, grant: suspend (Opened, ImageClean.Cleaned?) -> Unit): Opened {
        kotlinx.coroutines.currentCoroutineContext().ensureActive()
        val mode = choice.mode ?: run { grant(source, null); return source }
        val cleaned = replaced ?: run {
            val startedFrom = openedVersion ?: throw ImageConvertRefused("This file has no content yet.")
            cleaning = true
            try { model.cleanForSharing(source, mode, startedFrom, askedAt).getOrThrow() } finally { cleaning = false }
        }
        grant(cleaned.item, cleaned)
        // Done once: the next share from this sheet is of the item as it is now, unless asked again.
        held = null
        clean = false; cleanMode = ImageClean.Mode.COPY
        return cleaned.item
    }
    /* The sheet goes on as the copy's: its people and links are what was just made. */
    fun becomeCopy(made: Opened) {
        if (made.id == target.id) return
        target = made; held = null; clean = false; cleanMode = ImageClean.Mode.COPY; chosen = null
    }
    /* Another place's sheet: the option starts off there. Not under a share or link on its way, whose Review comes back to this one. */
    fun moveTo(folder: Opened) { if (busy) return; target = folder; held = null; clean = false; cleanMode = ImageClean.Mode.COPY }
    /* `checked` given `asRole` on what onTarget says; what the sheet says of one made whose note in the settings failed. */
    suspend fun shareTo(current: Opened, cleaned: ImageClean.Cleaned?, checked: com.hushos.app.data.vault.CheckedGrantee, asRole: String, who: String): String? = try {
        if (cleaned == null) model.share(current, checked, asRole).getOrThrow()
        else model.shareCleaned(cleaned, checked, asRole) { model.notify("“${current.name}” shared with $who") }
        null
    } catch (made: GrantUnrecorded) {
        // Made, if only its note in the settings failed: what it went to is kept, the failure said after.
        made.message
    }
    /* A share that met a changed account waits for Review, in the sheet's place; what became of its copy is said apart, since the sheet's line goes. */
    fun waits(failure: Throwable, act: (com.hushos.app.data.trust.AccountChange, ImageClean.Cleaned?) -> Interrupted): Boolean {
        val (change, replaced) = changedAccount(failure) ?: return false
        interrupted = act(change, replaced); step = ContactStep.Changed(change)
        // Cleaned already: pressed again without Review, the sheet shares what it made.
        if (replaced != null) { held = replaced; clean = false; cleanMode = ImageClean.Mode.COPY }
        (failure as? ImageClean.NotShared)?.copy?.let { model.notifyUntilRead(it) }
        return true
    }
    fun share(pin: ContactPin, asRole: String, choice: ImageClean.Choice, confirmed: Boolean = false, replaced: ImageClean.Cleaned? = null) {
        if (busy) return
        if (replaced == null && choice == ImageClean.Choice.OFF) held?.let { return share(pin, asRole, ImageClean.Choice.REPLACE, replaced = it) }
        if (replaced == null) cantClean(choice)?.let { error = it; return }
        if (choice == ImageClean.Choice.REPLACE && !confirmed && replaced == null) { askToReplace(ReplaceAct.Share(pin, asRole)); return }
        pending = "share"; error = null
        val source = model.item(target.id) ?: target
        val typed = query
        scope.launch {
            var unrecorded: String? = null
            runCatching {
                // Checked before anything is cleaned or replaced: a changed account stops it before anything changes.
                val again = replaced?.let { model.openedToShare(it).getOrThrow() }
                val checked = model.checkGrantee(pin, again?.item ?: source).getOrThrow()
                onTarget(source, choice, again) { current, cleaned -> unrecorded = shareTo(current, cleaned, checked, asRole, pin.displayName) }
            }
                .onSuccess { shared ->
                    model.notify("“${shared.name}” shared with ${pin.displayName}")
                    chosen = null; role = "viewer"
                    // What was typed since is the next one's.
                    if (query == typed) query = ""
                    becomeCopy(shared)
                    unrecorded?.let { error = it }
                    // This sheet's own share: the person was just checked by it, so nobody is looked up again.
                    load(people = false); model.refreshAccess()
                }
                .onFailure { failure ->
                    if (!waits(failure) { _, made -> Interrupted.Share(pin, asRole, choice, made ?: replaced) })
                        error = cleanedFailure(failure, "Couldn’t share. Check your connection and try again.")
                }
            pending = null
        }
    }
    /* A link to view, copied at once, to the item or, as asked, its cleaned copy: with no password and no end date unless they were asked for (NewLinkSheet). */
    fun newLink(choice: ImageClean.Choice, confirmed: Boolean = false, password: String? = null, expiresAt: Instant? = null) {
        if (busy) return
        cantClean(choice)?.let { model.notifyUntilRead(it); return }
        if (choice == ImageClean.Choice.REPLACE && !confirmed) { askToReplace(ReplaceAct.Link); return }
        making = true; error = null
        val source = model.item(target.id) ?: target
        val replaced = if (choice == ImageClean.Choice.OFF) held else null
        scope.launch {
            var url: String? = null
            var unrecorded: String? = null
            runCatching {
                onTarget(source, if (replaced == null) choice else ImageClean.Choice.REPLACE, replaced?.let { model.openedToShare(it).getOrThrow() }) { current, cleaned ->
                    url = try {
                        (if (cleaned == null) model.createLink(current, password, expiresAt).getOrThrow() else model.linkCleaned(cleaned) { (_, made) ->
                            copyToClipboard(context.applicationContext, "HushOS link", made)
                            model.notify("Link copied. Anyone with it can view “${current.name}”.")
                        }).second
                    } catch (made: GrantUnrecorded) {
                        // Made, if only its note in the settings failed: kept, with its address, the failure said after.
                        unrecorded = made.message
                        @Suppress("UNCHECKED_CAST") (made.granted as Pair<LinkView, String>).second
                    }
                }
            }.onSuccess { linked ->
                // A new link is copied at once, as before: it is what it was made for.
                url?.let { copyToClipboard(context, "HushOS link", it) }
                model.notify(unrecorded ?: "Link copied. Anyone with it can view “${linked.name}”.")
                becomeCopy(linked)
                links = model.links(model.item(target.id) ?: target) ?: emptyList()
                model.refreshAccess()
            }.onFailure { failure ->
                // A cleaned photo's may say what became of its copy: it stays until read.
                cleanedFailure(failure, "Couldn’t make a link. Check your connection and try again.")?.let { if (choice.mode == null && replaced == null) model.notify(it) else model.notifyUntilRead(it) }
            }
            making = false
        }
    }
    /* Someone new by their email (6.3): added as Add someone adds them, and shared with, in one step. `account`: whose address it has to be, after Review. */
    fun shareWithNew(email: String, asRole: String, choice: ImageClean.Choice, confirmed: Boolean = false, replaced: ImageClean.Cleaned? = null, account: String? = null) {
        if (busy) return
        if (replaced == null && choice == ImageClean.Choice.OFF) held?.let { return shareWithNew(email, asRole, ImageClean.Choice.REPLACE, replaced = it, account = account) }
        if (replaced == null) cantClean(choice)?.let { error = it; return }
        if (choice == ImageClean.Choice.REPLACE && !confirmed && replaced == null) { askToReplace(ReplaceAct.New(email, asRole, account)); return }
        pending = "share"; error = null
        val source = model.item(target.id) ?: target
        val typed = query
        scope.launch {
            val (now, added) = model.addForShare(replaced?.item ?: source, email, account).getOrElse { failure ->
                error = cleanedFailure(failure, "Check the address and try again."); pending = null; return@launch
            }
            val pin = when (added) {
                is Added.New -> added.pin
                is Added.Already -> added.pin
                is Added.Changed -> { interrupted = Interrupted.ofNew(added.change, null, email, asRole, choice, replaced); step = ContactStep.Changed(added.change); pending = null; return@launch }
            }
            var unrecorded: String? = null
            runCatching {
                val checked = model.checkGrantee(pin, now).getOrThrow()
                onTarget(now, choice, replaced?.opened(now)) { current, cleaned -> unrecorded = shareTo(current, cleaned, checked, asRole, pin.firstName) }
            }
                .onSuccess { shared ->
                    model.notify("Shared with ${pin.firstName}")
                    if (query == typed) query = ""
                    role = "viewer"
                    becomeCopy(shared)
                    unrecorded?.let { error = it }
                    load(people = false); model.refreshAccess()
                }
                .onFailure { failure ->
                    if (!waits(failure) { change, made -> Interrupted.ofNew(change, pin, email, asRole, choice, made ?: replaced) })
                        error = cleanedFailure(failure, "Couldn’t share. Check your connection and try again.")
                }
            pending = null
        }
    }
    step?.let { shown ->
        ContactStepSheet(model, shown, resolved = { settled = true }) {
            // Review settled the change: what it stopped runs again, with the keys looked up afresh.
            val act = if (settled) interrupted else null
            step = null; settled = false; interrupted = null
            scope.launch { load() }
            when (act) {
                is Interrupted.Share -> share(act.pin, act.role, act.choice, replaced = act.replaced)
                is Interrupted.New -> shareWithNew(act.email, act.role, act.choice, replaced = act.replaced, account = act.account)
                null -> Unit
            }
        }
        return
    }
    val me = state.user
    // In a family folder (docs/family-sharing-design.md 4, 5): what is shared here is the family's, so the family sees it.
    val familyGroup = model.families.familyOf(item)
    val rights = ShareRights(me?.id, inFamily = familyGroup != null, manager = familyGroup != null && model.families.manages(familyGroup))
    val already = shares.orEmpty().map { it.granteeId.lowercase() }.toSet()
    val typed = query.trim()
    val isEmail = Regex("^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$").matches(typed)
    val matches = pins.filter { it.userId.lowercase() !in already && (typed.isEmpty() || "${it.name} ${it.email}".contains(typed, ignoreCase = true)) }
    val known = pins.any { it.email.equals(typed, ignoreCase = true) }
    Sheet(onDismissRequest = dismiss, full = true) {
        Column(Modifier.fillMaxWidth().heightIn(min = 560.dp).verticalScroll(rememberScrollState()).padding(bottom = AlpineSpace.S6)) {
            ShareHeader(model, state, item)
            // Switched on, it stays to be switched off, whatever became of the file since.
            if (offered != null || clean) CleanOption(item, offered, clean, cleanMode, cleaning, locked = busy, onClean = { clean = it; held = null }, onMode = { cleanMode = it })
            if (familyGroup != null) Text("Your family can see what you share.", style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted,
                modifier = Modifier.padding(start = AlpineSpace.S6, end = AlpineSpace.S6, bottom = AlpineSpace.S3))
            val picked = chosen
            if (picked == null) {
                OutlinedTextField(
                    value = query, onValueChange = { query = it; error = null }, singleLine = true,
                    label = { Text("Add a name or email") }, leadingIcon = { Icon(Icons.Outlined.PersonAdd, null) },
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Email),
                    modifier = Modifier.fillMaxWidth().padding(horizontal = AlpineSpace.S6),
                )
                RoleLine(role) { role = it }
                // Contacts as you type; someone new by their full email, added and shared with in one step: the list's first row.
                if (typed.isNotEmpty() || pins.isEmpty()) Column(Modifier.padding(top = AlpineSpace.S1)) {
                    if (isEmail && !known) Row(
                        Modifier.fillMaxWidth().heightIn(min = 56.dp).clickable(enabled = !busy) { shareWithNew(typed, role, choiceNow()) }.padding(horizontal = AlpineSpace.S4),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Box(Modifier.size(40.dp).background(alpine.tint, CircleShape), contentAlignment = Alignment.Center) { Icon(Icons.Outlined.PersonAdd, null, tint = alpine.primary, modifier = Modifier.size(20.dp)) }
                        Text(if (pending == "share") "Sharing…" else "Share with $typed", style = MaterialTheme.typography.bodyLarge, maxLines = 1, overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f).padding(start = AlpineSpace.S4))
                    }
                    for (pin in matches.take(5)) PersonRow(pin.displayName, pin.email, pin.userId) { chosen = pin; query = "" }
                    if (matches.isEmpty() && !(isEmail && !known)) Text(
                        when {
                            pins.isEmpty() && typed.isEmpty() -> "Type their email to share with someone new."
                            known -> "They already have this."
                            else -> "Nobody by that name yet. Type their full email."
                        },
                        style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, modifier = Modifier.padding(horizontal = AlpineSpace.S6, vertical = AlpineSpace.S2),
                    )
                }
            } else {
                Column(Modifier.padding(horizontal = AlpineSpace.S4).fillMaxWidth().border(1.dp, alpine.rule, RoundedCornerShape(AlpineRadius.Card)).padding(AlpineSpace.S3)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        PersonAvatar(picked.displayName, picked.userId)
                        Column(Modifier.weight(1f).padding(horizontal = AlpineSpace.S3)) {
                            Text(picked.displayName, style = MaterialTheme.typography.bodyLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            Text(picked.email, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                        IconButton(onClick = { chosen = null }) { Icon(Icons.Outlined.Close, "Choose someone else") }
                    }
                    Row(Modifier.fillMaxWidth().padding(top = AlpineSpace.S2), horizontalArrangement = Arrangement.End) {
                        Button(enabled = !busy, onClick = { share(picked, role, choiceNow()) }) { Text(if (pending == "share") "Sharing…" else "Share") }
                    }
                }
                RoleLine(role) { role = it }
            }
            error?.let { Text(it, color = alpine.danger, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.padding(horizontal = AlpineSpace.S6, vertical = AlpineSpace.S2)) }

            Subheader("People")
            // A family folder's item is the family's, not this account's: no Owner. The family itself is the row under it.
            Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(horizontal = AlpineSpace.S4), verticalAlignment = Alignment.CenterVertically) {
                PersonAvatar(me?.name?.ifEmpty { null } ?: me?.email ?: "You", me?.id ?: "you")
                Column(Modifier.weight(1f).padding(start = AlpineSpace.S4)) {
                    Text(me?.name?.takeIf { it.isNotEmpty() }?.let { "$it (you)" } ?: "You", style = MaterialTheme.typography.bodyLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    me?.email?.takeIf { it.isNotEmpty() }?.let { Text(it, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, maxLines = 1, overflow = TextOverflow.Ellipsis) }
                }
                Text(if (familyGroup != null) "Family member" else "Owner", style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, modifier = Modifier.padding(end = AlpineSpace.S2))
            }
            if (familyGroup != null) {
                val family = model.families.name(familyGroup)
                Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(horizontal = AlpineSpace.S4), verticalAlignment = Alignment.CenterVertically) {
                    PersonAvatar(family, familyGroup)
                    Text("Everyone in $family", style = MaterialTheme.typography.bodyLarge, maxLines = 1, overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f).padding(start = AlpineSpace.S4))
                    Text("Family", style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, modifier = Modifier.padding(end = AlpineSpace.S2))
                }
            }
            if (shares == null) Box(Modifier.fillMaxWidth().padding(AlpineSpace.S4), contentAlignment = Alignment.Center) { CircularProgressIndicator(Modifier.size(24.dp)) }
            for (share in shares.orEmpty()) {
                // Always their sheet: Stop sharing never waits on Review (only a new role does), as on the web.
                PersonRow(share.granteeName.ifEmpty { share.granteeEmail }, share.granteeEmail, share.granteeId, trailing = if (share.role == "editor") "Can edit" else "Can view",
                    changed = share.granteeId.lowercase() in changed) { person = share }
            }
            // People (and links) that have it through a folder above: said once, pointing to that folder.
            state.access?.let { access -> sharedAbove(model, access, item) }?.let { (folder, who) ->
                val folderName = if (folder.id == state.rootId) "Files" else folder.name
                for ((name, edit) in who.people) {
                    val seed = who.ids[name] ?: "${folder.id}:$name"
                    PersonRow(name, "From “$folderName”", seed, trailing = if (edit) "Can edit" else "Can view") { inherited = Triple(name, seed, folder) }
                }
                if (who.links > 0) Row(
                    Modifier.fillMaxWidth().heightIn(min = 64.dp).clickable(enabled = !busy) { moveTo(folder) }.padding(horizontal = AlpineSpace.S4),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Box(Modifier.size(40.dp).background(alpine.tint, CircleShape), contentAlignment = Alignment.Center) { Icon(Icons.Outlined.Link, null, tint = alpine.primary) }
                    Column(Modifier.weight(1f).padding(start = AlpineSpace.S4)) {
                        Text("Anyone with the link", style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.Medium)
                        Text("From “$folderName”: its link opens everything inside", style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted)
                    }
                    Icon(Icons.AutoMirrored.Outlined.KeyboardArrowRight, null, tint = alpine.inkMuted)
                }
            }

            LinksSection(model, item, links, making = making, busy = busy || offers == null, onNew = { if (offers == true) asksNewLink = true else newLink(choiceNow()) }, mayEnd = rights::mayEnd,
                adding = { AddingLinks(model, state, item, adding, addUrls, ending, offers == true, offersFailed, again = { scope.launch { loadAdding() } }, ask = { turningOff = it }, changed = ::loadAdding) },
                addingAny = adding.links.isNotEmpty() || adding.ended.isNotEmpty(), offers = offers == true,
                onChanged = { scope.launch { links = model.links(model.item(target.id) ?: target) ?: emptyList(); model.refreshAccess() } })
        }
    }
    if (asksNewLink) NewLinkSheet(model, state, item, view = { password, expiresAt -> newLink(choiceNow(), password = password, expiresAt = expiresAt) }, made = { link, url ->
        addUrls = addUrls + (link.id to url)
        copyToClipboard(context, "HushOS link", url)
        model.notify("Link copied. Anyone with it can add files to “${item.name}”${addsUntil(link)}.")
        scope.launch { loadAdding(); model.refreshAccess() }
    }) { asksNewLink = false }
    turningOff?.let { asked ->
        TurnOffAddLinkDialog(model, state, item, asked, adding.links, off = { undo ->
            ending = asked.linkId
            scope.launch {
                model.addLinks.end(asked.linkId, item, undo, ended = asked.live == null)
                loadAdding()
                if (ending == asked.linkId) ending = null
            }
        }) { turningOff = null }
    }
    replacing?.let { act ->
        // Who could already have opened or kept the original: the family itself in a family folder, then everyone with a share
        // or link on the item or a folder above it, its place and each of them read now, when asked, never as the sheet or this
        // phone last saw them. Replace and delete waits for the answer; what couldn't be read is said, never taken for nobody.
        // Asked again (Try again), it is another question, with answers of its own.
        var opening by remember(act, item.id) { mutableIntStateOf(0) }
        var checking by remember(act, item.id, opening) { mutableStateOf(true) }
        var uncounted by remember(act, item.id, opening) { mutableStateOf(false) }
        var path by remember(act, item.id, opening) { mutableStateOf<FamilyPath?>(null) }
        LaunchedEffect(act, item.id, opening) {
            if (askedAt == null) {
                val counted = model.asksToReplace(item)
                val refused = counted.exceptionOrNull() as? ImageConvertRefused
                if (refused != null) {
                    // Not theirs to delete: nothing to ask. A link's failure is said as its others are.
                    replacing = null
                    if (act == ReplaceAct.Link) refused.message?.let(model::notifyUntilRead) else error = refused.message
                    return@LaunchedEffect
                }
                askedAt = counted.getOrNull()
                uncounted = askedAt == null
            }
            path = model.whoHasNow(item)
            checking = false
        }
        val who = if (checking) "Checking who could already have it." else alreadyOpenedBy(familyGroup?.let { model.families.name(it) }, path)
        val lost = "The original and its earlier versions are deleted for good."
        AlertDialog(
            onDismissRequest = { replacing = null },
            title = { Text("Replace “${item.name}” and delete the original?") },
            text = {
                Column {
                    Text(if (who.isEmpty()) lost else "$lost $who")
                    if (uncounted) Row(Modifier.fillMaxWidth().padding(top = AlpineSpace.S2), verticalAlignment = Alignment.CenterVertically) {
                        Text(ImageClean.UNCOUNTED, color = alpine.danger, modifier = Modifier.weight(1f))
                        TextButton(onClick = { opening++ }, modifier = Modifier.heightIn(min = 44.dp)) { Text("Try again") }
                    }
                }
            },
            confirmButton = {
                TextButton(enabled = !checking && askedAt != null, onClick = {
                    replacing = null
                    when (act) {
                        is ReplaceAct.Share -> share(act.pin, act.role, ImageClean.Choice.REPLACE, confirmed = true)
                        is ReplaceAct.New -> shareWithNew(act.email, act.role, ImageClean.Choice.REPLACE, confirmed = true, account = act.account)
                        ReplaceAct.Link -> newLink(ImageClean.Choice.REPLACE, confirmed = true)
                    }
                }) { Text("Replace and delete", color = if (checking || askedAt == null) Color.Unspecified else Alpine.colors.danger) }
            },
            dismissButton = { TextButton(onClick = { replacing = null }) { Text("Cancel") } },
        )
    }
    person?.let { share ->
        val id = share.granteeId.lowercase()
        PersonSheet(model, item, share, pins.firstOrNull { it.userId.equals(share.granteeId, ignoreCase = true) }, changed = id in changed,
            settledChange = { changed = changed - id }, dismiss = { person = null }, mayChange = rights.mayChange(share.sharedById), mayEnd = rights.mayEnd(share.sharedById)) {
            person = null; scope.launch { load(people = false); model.refreshAccess() }
        }
    }
    inherited?.let { (name, seed, folder) ->
        Sheet(onDismissRequest = { inherited = null }) {
            Column(Modifier.fillMaxWidth().padding(horizontal = AlpineSpace.S6).padding(bottom = AlpineSpace.S6), verticalArrangement = Arrangement.spacedBy(AlpineSpace.S4)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    PersonAvatar(name, seed, 48.dp)
                    Text(name, style = MaterialTheme.typography.titleLarge, modifier = Modifier.padding(start = AlpineSpace.S4))
                }
                Text("$name gets in through “${folder.name}”. Change it there.", style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted)
                androidx.compose.material3.FilledTonalButton(enabled = !busy, onClick = { inherited = null; moveTo(folder) }, modifier = Modifier.fillMaxWidth()) { Text("Open “${folder.name}”") }
            }
        }
    }
}

/*
 * Remove location and camera details, and where the format is kept, how: a new file beside the original (the default),
 * or the original replaced and its earlier versions deleted after a confirmation. Says what the copy is called.
 */
@Composable
private fun CleanOption(item: Opened, plan: ImageClean.Plan?, clean: Boolean, mode: ImageClean.Mode, cleaning: Boolean, locked: Boolean,
                        onClean: (Boolean) -> Unit, onMode: (ImageClean.Mode) -> Unit) {
    val alpine = Alpine.colors
    Row(
        Modifier.fillMaxWidth().heightIn(min = 56.dp).toggleable(value = clean, enabled = !locked, role = Role.Switch, onValueChange = onClean)
            .padding(horizontal = AlpineSpace.S6),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text("Remove location and camera details", style = MaterialTheme.typography.bodyLarge, modifier = Modifier.weight(1f))
        Switch(checked = clean, onCheckedChange = null, enabled = !locked)
    }
    if (clean && plan?.replaceable == true) for ((value, label) in listOf(ImageClean.Mode.COPY to "Save as a new file", ImageClean.Mode.REPLACE to "Replace and delete the original")) {
        Row(
            Modifier.fillMaxWidth().heightIn(min = 48.dp).selectable(selected = mode == value, enabled = !locked, role = Role.RadioButton) { onMode(value) }
                .padding(horizontal = AlpineSpace.S6),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            RadioButton(selected = mode == value, onClick = null, enabled = !locked)
            Text(label, style = MaterialTheme.typography.bodyLarge, modifier = Modifier.padding(start = AlpineSpace.S3))
        }
    }
    if (clean && plan != null && (!plan.replaceable || mode == ImageClean.Mode.COPY)) Text(
        "You share a copy, “${ImageClean.cleanedName(item.name, plan.format)}”, saved beside the original.",
        style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted,
        modifier = Modifier.padding(horizontal = AlpineSpace.S6, vertical = AlpineSpace.S1),
    )
    if (cleaning) Row(Modifier.padding(horizontal = AlpineSpace.S6, vertical = AlpineSpace.S2), verticalAlignment = Alignment.CenterVertically) {
        CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
        Text("Removing location and camera details", style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted,
            modifier = Modifier.padding(start = AlpineSpace.S3))
    }
}

/*
 * What they can do, chosen before anything is shared (6.3): on a phone a line of its own under the field, so "Add a
 * name or email" is never cut off.
 */
@Composable
private fun RoleLine(role: String, choose: (String) -> Unit) {
    Row(Modifier.fillMaxWidth().padding(horizontal = AlpineSpace.S6, vertical = AlpineSpace.S2), verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(AlpineSpace.S2)) {
        Text("What they can do", style = MaterialTheme.typography.bodyMedium, color = Alpine.colors.inkMuted, modifier = Modifier.weight(1f))
        AlpineChip("Can view", selected = role == "viewer", onClick = { choose("viewer") })
        AlpineChip("Can edit", selected = role == "editor", onClick = { choose("editor") })
    }
}

/* The sheet's head: the item's mark, the question, and the item's name. */
@Composable
private fun ShareHeader(model: DriveViewModel, state: DriveState, item: Opened) {
    val alpine = Alpine.colors
    AskThumbnail(model, state, item)
    val thumbnail = state.thumbnails[thumbnailKey(item)]
    val bitmap = remember(thumbnail) { thumbnail?.let { android.graphics.BitmapFactory.decodeByteArray(it, 0, it.size)?.asImageBitmap() } }
    Row(Modifier.fillMaxWidth().padding(start = AlpineSpace.S6, end = AlpineSpace.S6, bottom = AlpineSpace.S4), verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.size(48.dp), contentAlignment = Alignment.Center) { Mark(item, bitmap, box = if (bitmap != null) 48.dp else 40.dp) }
        Column(Modifier.padding(start = AlpineSpace.S4)) {
            Text("Who can open this?", style = MaterialTheme.typography.titleLarge)
            Text(if (item.id == state.rootId) "Files" else item.name, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
    }
}

@Composable
private fun PersonRow(name: String, detail: String, seed: String, trailing: String? = null, changed: Boolean = false, end: (@Composable () -> Unit)? = null, onClick: () -> Unit) {
    val alpine = Alpine.colors
    Row(Modifier.fillMaxWidth().heightIn(min = 64.dp).clickable(onClick = onClick).padding(horizontal = AlpineSpace.S4), verticalAlignment = Alignment.CenterVertically) {
        PersonAvatar(name, seed)
        Column(Modifier.weight(1f).padding(start = AlpineSpace.S4, top = 6.dp, bottom = 6.dp)) {
            Text(name, style = MaterialTheme.typography.bodyLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (changed) AccountChangedLine() else Text(detail, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        end?.invoke()
        trailing?.let {
            Text(it, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted)
            Icon(Icons.AutoMirrored.Outlined.KeyboardArrowRight, null, tint = alpine.inkMuted)
        }
    }
}

/*
 * A row whose account changed (6.3, 6.5): "Account changed · Review" in Contacts' words (the name is the row's title),
 * never cut short: it wraps rather than truncates, and "· Review" never starts a line of its own.
 */
@Composable
private fun AccountChangedLine() {
    val alpine = Alpine.colors
    Text(
        androidx.compose.ui.text.buildAnnotatedString {
            append("Account changed\u00A0·\u00A0")
            withStyle(androidx.compose.ui.text.SpanStyle(color = alpine.primary, fontWeight = FontWeight.SemiBold)) { append("Review") }
        },
        style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted,
    )
}

/*
 * Someone's access: what they can do as a choice, Check it's Maya, and Stop sharing as a labelled red button that asks
 * once, last (6.3). A new role is the same share sealed again with it; while their account changed it waits for Review,
 * which takes this sheet's place. Stopping never waits.
 */
@Composable
private fun PersonSheet(model: DriveViewModel, item: Opened, share: OwnedShare, pin: ContactPin?, changed: Boolean, settledChange: () -> Unit, dismiss: () -> Unit,
    mayChange: Boolean, mayEnd: Boolean, reload: () -> Unit) {
    val alpine = Alpine.colors
    val scope = rememberCoroutineScope()
    val name = share.granteeName.ifEmpty { share.granteeEmail }
    val first = firstName(share.granteeName, share.granteeEmail)
    var stopping by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var waitingChange by remember { mutableStateOf(changed) }
    var step by retain { mutableStateOf<ContactStep?>(null) }
    var waiting by retain { mutableStateOf<String?>(null) }
    var settled by retain { mutableStateOf(false) }
    fun changeRole(role: String) {
        val current = pin ?: return
        busy = true
        scope.launch {
            model.changeRole(item, current, role).onSuccess { left ->
                val now = "$first ${if (role == "editor") "can edit" else "can view"} “${item.name}” now"
                // In one: a second notice would take the first one's place.
                if (left == null) model.notify(now) else model.notifyUntilRead("$now. $left")
                reload()
            }.onFailure { failure ->
                if (failure is AccountChanged) { waiting = role; step = ContactStep.Changed(failure.change) }
                else model.notify("Couldn’t change what they can do. ${Problems.say(failure, "Check your connection and try again.")}")
            }
            busy = false
        }
    }
    step?.let { shown ->
        ContactStepSheet(model, shown, resolved = { settled = true }) {
            // The role a changed account stopped belongs to this Review only: dismissed unsettled, it is dropped, so a
            // later, separate Check it's Maya never grants it.
            val role = if (settled) waiting else null
            val wasSettled = settled
            step = null; settled = false; waiting = null
            // Review settled the change: the role may change again, and one it stopped runs again.
            if (wasSettled) {
                waitingChange = false; settledChange()
                role?.let { changeRole(it) }
            }
        }
        return
    }
    // Opened whole, never half way: with an account changed (Review, Check it's Maya) Stop sharing, which never waits on
    // Review, would otherwise start below the fold.
    Sheet(onDismissRequest = dismiss, full = true) {
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(bottom = AlpineSpace.S6)) {
            Row(Modifier.padding(horizontal = AlpineSpace.S6).padding(bottom = AlpineSpace.S4), verticalAlignment = Alignment.CenterVertically) {
                PersonAvatar(name, share.granteeId, 48.dp)
                Column(Modifier.padding(start = AlpineSpace.S4)) {
                    Text(name, style = MaterialTheme.typography.titleLarge)
                    Text(share.granteeEmail, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted)
                    sharedOn(share.createdAt)?.let { Text("Shared $it", style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted) }
                }
            }
            for ((role, label, detail) in listOf(Triple("viewer", "Can view", "Open and download"), Triple("editor", "Can edit", "Add, rename and delete inside"))) {
                // A choice for somebody who may change it; anybody else is shown only what it is.
                if (!mayChange) {
                    if (role == share.role) Column(Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(horizontal = AlpineSpace.S6), verticalArrangement = Arrangement.Center) {
                        Text(label, style = MaterialTheme.typography.bodyLarge)
                        Text(detail, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted)
                    }
                    continue
                }
                // A new role needs their key as this phone holds it: someone removed keeps theirs, someone changed waits for Review.
                val enabled = !busy && ((pin != null && !waitingChange) || role == share.role)
                Row(
                    Modifier.fillMaxWidth().heightIn(min = 56.dp).selectable(selected = share.role == role, enabled = enabled, role = Role.RadioButton) {
                        if (role != share.role) changeRole(role)
                    }.padding(horizontal = AlpineSpace.S4),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    RadioButton(selected = share.role == role, onClick = null, enabled = enabled)
                    Column(Modifier.padding(start = AlpineSpace.S4)) {
                        Text(label, style = MaterialTheme.typography.bodyLarge)
                        Text(detail, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted)
                    }
                }
            }
            if (pin == null && mayChange) Text("Add $first to Contacts to change what they can do.",
                style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, modifier = Modifier.padding(horizontal = AlpineSpace.S6, vertical = AlpineSpace.S2))
            if (waitingChange) Row(
                Modifier.fillMaxWidth().heightIn(min = 56.dp).clickable { step = ContactStep.Changed(AccountChange(share.granteeId, share.granteeName, share.granteeEmail)) }
                    .padding(horizontal = AlpineSpace.S6),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text("$first’s account changed", style = MaterialTheme.typography.bodyLarge, modifier = Modifier.weight(1f))
                Text("Review", style = MaterialTheme.typography.bodyLarge, color = alpine.primary, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(start = AlpineSpace.S2))
            }
            if (pin != null) SheetRow("Check it’s $first", Icons.Outlined.VerifiedUser, action = true) { step = ContactStep.Check(share.granteeEmail, share.granteeName) }
            if (mayEnd) SecondButton(
                enabled = !busy, onClick = { stopping = true }, danger = true,
                modifier = Modifier.fillMaxWidth().padding(horizontal = AlpineSpace.S6, vertical = AlpineSpace.S4).height(48.dp),
            ) { Text(if (busy) "Stopping…" else "Stop sharing with $first") }
        }
    }
    if (stopping) AlertDialog(
        onDismissRequest = { stopping = false },
        title = { Text("Stop sharing with $first?") },
        text = { Text("They can’t open it any more. Copies they saved stay with them.") },
        confirmButton = { TextButton(onClick = {
            stopping = false; busy = true
            scope.launch {
                val stop = model.revokeShares(listOf(share), item)
                if (stop == StopWords.Stop.DONE) model.notify("$name can’t open “${item.name}” any more")
                // A refusal was said in its own words already (the alert); this is for one that couldn't be sent.
                else if (stop == StopWords.Stop.FAILED && model.state.value.error == null) model.notify("Couldn’t stop sharing. Check your connection and try again.")
                busy = false; reload()
            }
        }) { Text("Stop sharing", color = alpine.danger) } },
        dismissButton = { TextButton(onClick = { stopping = false }) { Text("Cancel") } },
    )
}

/*
 * Links anyone can open. An item can have several, each with its own password,
 * end date and count of opens, so one can be turned off without breaking the
 * others. Each is a card: Copy link, and the rest in its menu.
 */
@Composable
private fun LinksSection(model: DriveViewModel, item: Opened, links: List<Pair<LinkView, String?>>?, making: Boolean, busy: Boolean, onNew: () -> Unit,
                         mayEnd: (String?) -> Boolean, adding: @Composable () -> Unit = {}, addingAny: Boolean = false, offers: Boolean = false, onChanged: () -> Unit) {
    val alpine = Alpine.colors
    Row(Modifier.fillMaxWidth().padding(start = AlpineSpace.S4, end = AlpineSpace.S4, top = AlpineSpace.S4), verticalAlignment = Alignment.CenterVertically) {
        Text("Links", style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.Bold, color = alpine.ink, modifier = Modifier.weight(1f).semantics { heading() })
        SecondButton(enabled = !making && !busy && links != null, onClick = onNew) {
            Icon(Icons.Outlined.Link, null, modifier = Modifier.size(18.dp)); Spacer(Modifier.size(AlpineSpace.S2)); Text(if (making) "Making…" else "New link")
        }
    }
    when {
        links == null -> Box(Modifier.fillMaxWidth().padding(AlpineSpace.S4), contentAlignment = Alignment.Center) { CircularProgressIndicator(Modifier.size(24.dp)) }
        links.isEmpty() && !addingAny -> Row(
            Modifier.padding(AlpineSpace.S4).fillMaxWidth().background(alpine.fill, RoundedCornerShape(AlpineRadius.Card)).padding(AlpineSpace.S4),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Icon(Icons.Outlined.Link, null, tint = alpine.inkMuted)
            Text(if (offers) "No links yet." else "No links yet. Anyone with a link can view “${item.name}”.",
                style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, modifier = Modifier.padding(start = AlpineSpace.S3))
        }
        else -> Column(Modifier.padding(horizontal = AlpineSpace.S4, vertical = AlpineSpace.S2), verticalArrangement = Arrangement.spacedBy(AlpineSpace.S2)) {
            for ((link, url) in links) LinkCard(model, item, link, url, mayEnd = mayEnd(link.sharedById), onChanged = onChanged)
        }
    }
    adding()
}

/* A folder's links that let people add files, under those to view it: the live ones, and those that are over with something to undo. */
@Composable
private fun AddingLinks(model: DriveViewModel, state: DriveState, folder: Opened, links: com.hushos.app.data.vault.FolderAddLinks, urls: Map<String, String>, ending: String?, offered: Boolean,
                        failed: String?, again: () -> Unit, ask: (AddLinkQuestion) -> Unit, changed: suspend () -> Unit) {
    failed?.let {
        Row(Modifier.fillMaxWidth().padding(start = AlpineSpace.S4, end = AlpineSpace.S2), verticalAlignment = Alignment.CenterVertically) {
            Text(it, style = MaterialTheme.typography.bodyMedium, color = Alpine.colors.danger, modifier = Modifier.weight(1f))
            TextButton(onClick = again) { Text("Try again") }
        }
    }
    if (!offered) return
    Column(Modifier.padding(horizontal = AlpineSpace.S4).padding(bottom = AlpineSpace.S2), verticalArrangement = Arrangement.spacedBy(AlpineSpace.S2)) {
        // Each keeps its own menu, QR code and changes, whichever others go.
        for (entry in links.links) key(entry.id) {
            AddLinkCard(model, state, folder, entry, links.links, urls[entry.id], working = ending == entry.id,
                turnOff = { ask(AddLinkQuestion(entry.id, live = entry)) }, changed = changed)
        }
    }
    for (row in AddLinkPeople(model, state, folder).ended(links)) EndedAddLinkRow(row, working = ending == row.undo.linkId) { ask(AddLinkQuestion(row.undo.linkId, number = row.number)) }
}

@Composable
private fun LinkCard(model: DriveViewModel, item: Opened, link: LinkView, url: String?, mayEnd: Boolean, onChanged: () -> Unit) {
    val alpine = Alpine.colors
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var menu by remember { mutableStateOf(false) }
    var copied by remember { mutableStateOf(false) }
    var options by remember { mutableStateOf(false) }
    var qr by remember { mutableStateOf(false) }
    var confirmOff by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    val shape = RoundedCornerShape(AlpineRadius.Card)
    Column(Modifier.fillMaxWidth().background(alpine.tint.copy(alpha = if (alpine.high) 1f else 0.4f).compositeOver(alpine.surface), shape).then(if (alpine.high) Modifier.border(1.dp, alpine.edge, shape) else Modifier).padding(AlpineSpace.S4)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            // The link, in Hush blue (links have no amber any more).
            Icon(Icons.Outlined.Link, null, tint = alpine.primary)
            Column(Modifier.weight(1f).padding(horizontal = AlpineSpace.S3)) {
                Text("Anyone with the link can view", style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.Medium)
                Text(describeLink(link) + (sharedOn(link.createdAt)?.let { " · made $it" } ?: ""),
                    style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted)
            }
            Box {
                IconButton(enabled = !busy, onClick = { menu = true }) { Icon(Icons.Outlined.MoreVert, "More for this link") }
                DropdownMenu(expanded = menu, onDismissRequest = { menu = false }, shape = RoundedCornerShape(16.dp), containerColor = alpine.menu) {
                    if (mayEnd) DropdownMenuItem(text = { Text("Password and end date") }, leadingIcon = { Icon(Icons.Outlined.Key, null) }, onClick = { menu = false; options = true })
                    DropdownMenuItem(text = { Text("Show as QR code") }, leadingIcon = { Icon(Icons.Outlined.QrCode2, null) }, enabled = url != null, onClick = { menu = false; qr = true })
                    DropdownMenuItem(text = { Text("Send link") }, leadingIcon = { Icon(Icons.AutoMirrored.Outlined.Send, null) }, enabled = url != null, onClick = {
                        menu = false
                        // Best effort: the clip marks the link sensitive for a share sheet that copies it, and a copy of it
                        // left on the clipboard is cleared like our own. What the receiving app does with it is its own.
                        val send = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, url).apply { clipData = sensitiveClip("HushOS link", url!!) }
                        SensitiveClipboard.watch(context, url!!)
                        context.startActivity(shareChooser(context, send, item.name))
                    })
                    if (mayEnd) {
                        HorizontalDivider(color = alpine.divider)
                        DropdownMenuItem(text = { Text("Turn off link", color = alpine.danger) }, leadingIcon = { Icon(Icons.Outlined.LinkOff, null, tint = alpine.danger) }, onClick = { menu = false; confirmOff = true })
                    }
                }
            }
        }
        if (url == null) Text(if (!link.current) OldLink().message!! else "This link is too old to show or change. Turn it off and make a new one.",
            style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, modifier = Modifier.padding(top = AlpineSpace.S2))
        Button(
            enabled = url != null && !busy,
            onClick = {
                copyToClipboard(context, "HushOS link", url!!); copied = true
                model.notify(link.expiresAt?.let { longDate(it) }?.let { "Link copied. Anyone with it can view “${item.name}” until $it." } ?: "Link copied. Anyone with it can view “${item.name}”.")
            },
            colors = ButtonDefaults.buttonColors(containerColor = alpine.ink, contentColor = alpine.surface),
            modifier = Modifier.fillMaxWidth().padding(top = AlpineSpace.S3).height(48.dp),
        ) {
            Icon(if (copied) Icons.Outlined.Check else Icons.Outlined.ContentCopy, null, modifier = Modifier.size(18.dp)); Spacer(Modifier.size(AlpineSpace.S2))
            Text(if (busy) "Turning off…" else if (copied) "Copied" else "Copy link")
        }
    }
    if (options) LinkOptionsSheet(model, item, link, dismiss = { options = false }, onTurnOff = { options = false; confirmOff = true }, onChanged = onChanged)
    if (qr && url != null) QrDialog(url, item.name, "Whoever scans it, or a saved copy, can open “${item.name}”${if (link.hasPassword) " with the password" else ""} until the link ends.") { qr = false }
    if (confirmOff) AlertDialog(
        onDismissRequest = { confirmOff = false },
        title = { Text("Turn off this link?") },
        text = { Text("It stops working for everyone who has it.") },
        confirmButton = { TextButton(onClick = {
            confirmOff = false; busy = true
            scope.launch {
                val stop = model.revokeLink(link, model.item(item.id) ?: item)
                if (stop == StopWords.Stop.DONE) model.notify("Link turned off")
                else if (stop == StopWords.Stop.FAILED) model.notify("Couldn’t turn the link off. Check your connection and try again.")
                busy = false; onChanged()
            }
        }) { Text("Turn off link", color = alpine.danger) } },
        dismissButton = { TextButton(onClick = { confirmOff = false }) { Text("Cancel") } },
    )
}

/* A link's password and end date. The password is typed into the link by whoever opens it; the address stays the same. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun LinkOptionsSheet(model: DriveViewModel, item: Opened, link: LinkView, dismiss: () -> Unit, onTurnOff: () -> Unit, onChanged: () -> Unit) {
    val alpine = Alpine.colors
    val scope = rememberCoroutineScope()
    var withPassword by retain { mutableStateOf(link.hasPassword) }
    var password by retain { mutableStateOf("") }
    // "keep" leaves the end date as it is; the rest set a new one from today.
    var ends by retain { mutableStateOf(if (link.expiresAt != null) "keep" else "never") }
    var saving by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    val choices = buildList {
        link.expiresAt?.let { longDate(it) }?.let { add("keep" to it) }
        add("never" to "Never"); add("7" to "7 days"); add("30" to "30 days"); add("365" to "A year")
    }
    // A new password needs eight characters (the core refuses fewer); empty keeps the current one.
    val tooShort = withPassword && password.isNotEmpty() && LinkKdf.tooShort(password)
    val passwordReady = !withPassword || (password.isNotEmpty() && !tooShort) || (password.isEmpty() && link.hasPassword)
    Sheet(onDismissRequest = dismiss, full = true) {
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(bottom = AlpineSpace.S6)) {
            Row(Modifier.fillMaxWidth().padding(start = AlpineSpace.S6, end = AlpineSpace.S4), verticalAlignment = Alignment.CenterVertically) {
                Text("Password and end date", style = MaterialTheme.typography.titleLarge, modifier = Modifier.weight(1f))
                TextButton(enabled = !saving && passwordReady, onClick = {
                    saving = true; error = null
                    scope.launch {
                        val newPassword = when {
                            !withPassword && link.hasPassword -> ""
                            withPassword && password.isNotEmpty() -> password
                            else -> null
                        }
                        val expiry: Optional<Instant>? = when (ends) {
                            "keep" -> null
                            "never" -> if (link.expiresAt == null) null else Optional.empty()
                            else -> Optional.of(Instant.now().plus(ends.toLong(), ChronoUnit.DAYS))
                        }
                        if (newPassword == null && expiry == null) { dismiss(); return@launch }
                        if (model.updateLink(link, model.item(item.id) ?: item, newPassword, expiry)) {
                            model.notify("Link updated"); onChanged(); dismiss()
                        } else error = "Couldn’t change the link. Check your connection and try again."
                        saving = false
                    }
                }) { Text(if (saving) "Saving…" else "Save") }
            }
            Row(Modifier.fillMaxWidth().heightIn(min = 72.dp).padding(horizontal = AlpineSpace.S6), verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text("Password", style = MaterialTheme.typography.bodyLarge)
                    Text("They type it to open the link", style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted)
                }
                Switch(checked = withPassword, onCheckedChange = { withPassword = it })
            }
            // The eye, as on sign-in: a link password is typed once and never shown again, so seeing it matters.
            if (withPassword) PasswordField(
                password, { password = it }, "Link password",
                error = if (tooShort) "Use at least ${LinkKdf.MIN_PASSWORD} characters." else null,
                placeholder = if (link.hasPassword) "Keep the current password" else null,
                modifier = Modifier.padding(horizontal = AlpineSpace.S6),
            )
            FieldLabel("Ends", Modifier.padding(start = AlpineSpace.S4, end = AlpineSpace.S4, top = AlpineSpace.S4, bottom = AlpineSpace.S2))
            FlowRow(Modifier.padding(horizontal = AlpineSpace.S4), horizontalArrangement = Arrangement.spacedBy(AlpineSpace.S2), verticalArrangement = Arrangement.spacedBy(AlpineSpace.S2)) {
                for ((value, label) in choices) AlpineChip(label, selected = ends == value, onClick = { ends = value })
            }
            error?.let { Text(it, color = alpine.danger, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.padding(AlpineSpace.S6)) }
            HorizontalDivider(Modifier.padding(top = AlpineSpace.S4), color = alpine.divider)
            SheetRow("Turn off link", Icons.Outlined.LinkOff, danger = true, onClick = onTurnOff)
        }
    }
}

/*
 * The link as a QR code, for a phone across the table. The code is the whole link, secret included: its window
 * (a dialog has its own) is kept out of screenshots, recordings and the recents preview.
 */
@Composable
internal fun QrDialog(url: String, name: String, words: String, dismiss: () -> Unit) {
    // A link too long for a code (over 1,273 bytes at level H) draws none rather than failing the dialog.
    val bitmap = remember(url) { runCatching { BrandQr.bitmap(url, dots = true, side = 720) }.getOrNull() }
    AlertDialog(
        onDismissRequest = dismiss,
        properties = androidx.compose.ui.window.DialogProperties(securePolicy = androidx.compose.ui.window.SecureFlagPolicy.SecureOn),
        title = { Text("Link to $name", maxLines = 2, overflow = TextOverflow.Ellipsis) },
        text = {
            Column(horizontalAlignment = Alignment.CenterHorizontally) {
                // Dark on white in every theme: scanners expect it.
                if (bitmap != null) Box(Modifier.background(Color.White, RoundedCornerShape(12.dp)).padding(12.dp)) {
                    Image(bitmap.asImageBitmap(), contentDescription = "QR code for the link to $name", modifier = Modifier.size(240.dp))
                }
                Text(words, textAlign = TextAlign.Center, modifier = Modifier.padding(top = AlpineSpace.S3))
            }
        },
        confirmButton = { TextButton(onClick = dismiss) { Text("Done") } },
    )
}

/*
 * Twelve words, numbered, in two columns, one at the largest font sizes: an eight-letter word never shares a third of
 * the width with two others, and a word is never cut short (no line limit; a word wider than its cell wraps).
 */
@Composable
fun WordGrid(words: List<String>) {
    val alpine = Alpine.colors
    val columns = if (LocalDensity.current.fontScale >= 1.8f) 1 else 2
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(AlpineSpace.S2)) {
        words.chunked(columns).forEachIndexed { row, cells ->
            Row(Modifier.height(IntrinsicSize.Min), horizontalArrangement = Arrangement.spacedBy(AlpineSpace.S2)) {
                cells.forEachIndexed { column, word ->
                    Row(Modifier.weight(1f).fillMaxHeight().background(alpine.fill, RoundedCornerShape(10.dp)).padding(horizontal = AlpineSpace.S2, vertical = AlpineSpace.S2), verticalAlignment = Alignment.CenterVertically) {
                        Text("${row * columns + column + 1}", style = MaterialTheme.typography.labelSmall, color = alpine.inkMuted, modifier = Modifier.padding(end = AlpineSpace.S1))
                        Text(word, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.Medium)
                    }
                }
            }
        }
    }
}

/*
 * A fingerprint as twelve words, or Show as code: the same fingerprint as hex, as the
 * web offers, for checking against an app that still shows it that way; the words are
 * drawn from that code, so either matching means the same.
 */
@Composable
fun FingerprintWords(fingerprint: String) {
    val alpine = Alpine.colors
    val context = LocalContext.current
    var code by rememberSaveable { mutableStateOf(false) }
    val words = remember(fingerprint) { Fingerprint.words(fingerprint, Fingerprint.wordlist(context)) }
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(AlpineSpace.S1)) {
        if (code) Text(fingerprint, style = MaterialTheme.typography.bodyLarge, fontFamily = FontFamily.Monospace,
            modifier = Modifier.fillMaxWidth().background(alpine.fill, RoundedCornerShape(10.dp)).padding(horizontal = AlpineSpace.S3, vertical = AlpineSpace.S3))
        else WordGrid(words)
        TextButton(onClick = { code = !code }) { Text(if (code) "Show as words" else "Show as code") }
    }
}

private const val OWN_WORDS_MS = 5_000L

/*
 * Your twelve words: what others check when they add this person, read aloud from here. One sheet for the app (Main
 * draws it while `DriveViewModel.showingOwnWords`), from a row at the top of People and from Account, so it is a tap
 * away while someone waits on a call.
 *
 * What is guaranteed: each opening (and each re-creation, after a rotation) asks the server which identity it serves
 * and, if that is not the one this process opened (keys replaced on another device), opens the served one first
 * (`Vault.currentOwnFingerprint`). The words are always computed from the public keys the core re-derived from the
 * private halves, never from served keys. Without the server it says why rather than show words it can't confirm. The
 * sheet closes when the session ends (a 401 anywhere signs out) or another account signs in, and sign-in, sign-out and
 * a lost session clear the flag, so nothing reopens it.
 */
@Composable
fun OwnWordsSheet(model: DriveViewModel, state: DriveState, dismiss: () -> Unit) {
    val alpine = Alpine.colors
    val signedIn = if (state.gate == Gate.SIGNED_IN) state.user?.id else null
    val account = remember { signedIn }
    LaunchedEffect(signedIn) { if (signedIn == null || signedIn != account) dismiss() }
    var words by remember { mutableStateOf<String?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    // Looked at again every five seconds while on screen: on a call, another device may just have moved this account to other
    // keys. With no answer the words stay, as the last ones known, unless the identity they are of is no longer in use; any other
    // failure takes them away, and so does leaving the screen, as they may be another identity's by then.
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(lifecycle) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            try {
                while (true) {
                    model.ownFingerprint().onSuccess { words = it; error = null }.onFailure {
                        if (!noAnswer(it) || words?.let(model::ownWordsStand) != true) { words = null; error = Problems.say(it, "Couldn’t open them. Try again.") }
                    }
                    kotlinx.coroutines.delay(OWN_WORDS_MS)
                }
            } finally {
                words = null
                error = null
            }
        }
    }
    Sheet(onDismissRequest = dismiss) {
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = AlpineSpace.S6).padding(bottom = AlpineSpace.S6),
            verticalArrangement = Arrangement.spacedBy(AlpineSpace.S3)) {
            Text("Your twelve words", style = MaterialTheme.typography.titleLarge, modifier = Modifier.semantics { heading() })
            val shown = words
            when {
                shown != null -> FingerprintWords(shown)
                error != null -> Text(error!!, style = MaterialTheme.typography.bodyMedium, color = alpine.danger)
                else -> Box(Modifier.fillMaxWidth().heightIn(min = 144.dp), contentAlignment = Alignment.Center) {
                    CircularProgressIndicator(Modifier.semantics { contentDescription = "Opening your words" })
                }
            }
        }
    }
}

/*
 * Contacts (docs/optional-verification.md 6.5): Add someone and Your twelve words first, so neither is buried under a
 * long list, then everyone added, by name (Find someone from eight of them), each with Verified or Not verified, an
 * account that changed with Review, and Check it's Maya (Check again once verified) and Remove in its menu.
 */
@Composable
fun PeopleSheet(model: DriveViewModel, state: DriveState, dismiss: () -> Unit) {
    val alpine = Alpine.colors
    val keyboard = LocalSoftwareKeyboardController.current
    val scope = rememberCoroutineScope()
    var pins by remember { mutableStateOf<List<ContactPin>?>(null) }
    // Where each stands on this phone, by lowercased id; null until read, and when the guard couldn't be.
    var standings by remember { mutableStateOf<Map<String, ContactStanding>?>(null) }
    var standingsError by remember { mutableStateOf<String?>(null) }
    var query by rememberSaveable { mutableStateOf("") }
    var step by retain { mutableStateOf<ContactStep?>(null) }
    var open by retain { mutableStateOf<ContactPin?>(null) }
    var removing by retain { mutableStateOf<ContactPin?>(null) }
    // By name, as iOS and the web list them (accents count, case doesn't), not newest first.
    val byName = remember { java.text.Collator.getInstance().apply { strength = java.text.Collator.SECONDARY } }
    suspend fun load() {
        pins = (model.contacts() ?: emptyList()).sortedWith(compareBy(byName) { it.name })
        model.contactStandings().onSuccess { standings = it; standingsError = null }
            .onFailure { standings = null; standingsError = Problems.say(it, GuardWords.UNREADABLE) }
    }
    LaunchedEffect(Unit) { load() }
    step?.let { shown ->
        ContactStepSheet(model, shown) { step = null; scope.launch { load() } }
        return
    }
    Sheet(onDismissRequest = dismiss, full = true) {
        Column(Modifier.fillMaxWidth().heightIn(min = 480.dp).verticalScroll(rememberScrollState()).padding(bottom = AlpineSpace.S6)) {
            Row(Modifier.fillMaxWidth().padding(start = AlpineSpace.S2, end = AlpineSpace.S4), verticalAlignment = Alignment.CenterVertically) {
                IconButton(onClick = dismiss) { Icon(Icons.Outlined.Close, "Close") }
                Text("Contacts", style = MaterialTheme.typography.titleLarge)
            }
            Text("People you share with",
                style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted, modifier = Modifier.padding(horizontal = AlpineSpace.S6, vertical = AlpineSpace.S2))
            SheetRow("Add someone", Icons.Outlined.PersonAdd, action = true) { step = ContactStep.Add() }
            // Right under adding someone, above the list, so it is never buried however many people there are.
            SheetRow("Your twelve words", Icons.Outlined.Badge, action = true) { model.openOwnWords() }
            val list = pins
            // What this phone remembers couldn't be read: nobody is shown as verified, and acts wait.
            standingsError?.let { words ->
                Column(Modifier.fillMaxWidth().padding(horizontal = AlpineSpace.S6, vertical = AlpineSpace.S2)) {
                    Text(words, style = MaterialTheme.typography.bodyMedium)
                    TextButton(onClick = { scope.launch { load() } }) { Text("Try again") }
                }
            }
            val shown = list?.let { PeopleFilter.shown(it, query) }
            if (list != null && PeopleFilter.offered(list.size, query)) {
                TextField(
                    value = query, onValueChange = { query = it }, singleLine = true,
                    placeholder = { Text("Find someone") },
                    keyboardActions = KeyboardActions(onSearch = { keyboard?.hide() }),
                    leadingIcon = { Icon(Icons.Outlined.Search, null, tint = alpine.ink) },
                    trailingIcon = { if (query.isNotEmpty()) IconButton(onClick = { query = "" }) { Icon(Icons.Outlined.Close, "Clear search") } },
                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                    shape = CircleShape,
                    colors = TextFieldDefaults.colors(
                        focusedContainerColor = alpine.fill, unfocusedContainerColor = alpine.fill,
                        focusedIndicatorColor = Color.Transparent, unfocusedIndicatorColor = Color.Transparent, disabledIndicatorColor = Color.Transparent,
                        unfocusedPlaceholderColor = alpine.inkMuted, focusedPlaceholderColor = alpine.inkMuted,
                    ),
                    modifier = Modifier.fillMaxWidth().padding(horizontal = AlpineSpace.S4, vertical = AlpineSpace.S2)
                        .then(if (alpine.high) Modifier.border(1.dp, alpine.field, CircleShape) else Modifier)
                        // Its name for TalkBack, which the placeholder isn't once something is typed.
                        .semantics { contentDescription = "Find someone by name or email" },
                )
            }
            val result = if (list == null || shown == null) null else PeopleFilter.result(shown.size, list.size, query)
            // What typing found ("2 of 8 shown", "Nobody here matches “…”."), on screen and said by TalkBack as a live
            // region: settled once typing pauses, so it isn't read out at every letter TalkBack already echoes.
            var said by remember { mutableStateOf<String?>(null) }
            LaunchedEffect(result) { if (result == null) said = null else { delay(400); said = result } }
            said?.let {
                Text(it, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted,
                    modifier = Modifier.padding(horizontal = AlpineSpace.S6, vertical = AlpineSpace.S2).semantics { liveRegion = LiveRegionMode.Polite })
            }
            if (list == null) Box(Modifier.fillMaxWidth().padding(AlpineSpace.S6), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
            // The web's and iOS's words for an empty list.
            else if (list.isEmpty()) Text("Nobody here yet", style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.Medium,
                modifier = Modifier.padding(horizontal = AlpineSpace.S6, vertical = AlpineSpace.S4))
            for (pin in shown.orEmpty()) {
                val standing = standings?.get(pin.userId.lowercase())
                PersonRow(pin.displayName, pin.email, pin.userId, changed = standing?.changed == true,
                    end = { if (standing != null && !standing.changed) VerifiedLabel(standing.verified, Modifier.padding(start = AlpineSpace.S2)) }) { open = pin }
            }
        }
    }
    open?.let { pin ->
        val standing = standings?.get(pin.userId.lowercase())
        Sheet(onDismissRequest = { open = null }) {
            Column(Modifier.fillMaxWidth().padding(bottom = AlpineSpace.S6)) {
                Row(Modifier.padding(horizontal = AlpineSpace.S6).padding(bottom = AlpineSpace.S3), verticalAlignment = Alignment.CenterVertically) {
                    PersonAvatar(pin.displayName, pin.userId, 48.dp)
                    Column(Modifier.padding(start = AlpineSpace.S4)) {
                        Text(pin.displayName, style = MaterialTheme.typography.titleMedium)
                        Text(pin.email, style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted)
                    }
                }
                HorizontalDivider(color = alpine.divider)
                if (standing?.changed == true) SheetRow("Review", Icons.Outlined.ErrorOutline) {
                    open = null; step = ContactStep.Changed(AccountChange(pin.userId, pin.name, pin.email))
                }
                SheetRow(if (standing?.verified == true) "Check again" else "Check it’s ${pin.firstName}", Icons.Outlined.VerifiedUser) {
                    open = null; step = ContactStep.Check(pin.email, pin.name)
                }
                SheetRow("Remove", Icons.Outlined.PersonRemove, danger = true) { open = null; removing = pin }
            }
        }
    }
    removing?.let { pin ->
        val first = pin.firstName
        AlertDialog(
            onDismissRequest = { removing = null },
            title = { Text("Remove $first?") },
            text = { Text("$first keeps access to anything you’ve already shared.") },
            confirmButton = { TextButton(onClick = {
                removing = null
                scope.launch {
                    model.removeContact(pin.userId).onSuccess { model.notify("$first removed"); load() }
                        .onFailure { model.notify("Couldn’t remove them. ${Problems.say(it, "Try again.")}") }
                }
            }) { Text("Remove", color = alpine.danger) } },
            dismissButton = { TextButton(onClick = { removing = null }) { Text("Cancel") } },
        )
    }
}

/* Report categories in the web's longer words, in its order. */
private val CATEGORY_LABELS = mapOf(
    "csam" to "Child sexual abuse material",
    "terrorism" to "Terrorist or violent extremist content",
    "ncii" to "Intimate images shared without consent",
    "malware" to "Malware or phishing",
    "copyright" to "Copyright infringement",
    "harassment" to "Harassment or threats",
    "other" to "Something else",
)

/*
 * Report: a full sheet. What it is (one list on every client), what is wrong, an
 * optional email; reporting lets the people who run the server open it so they
 * can look, and the sharer isn't told who reported it.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ReportSheet(item: Opened, team: String, dismiss: () -> Unit, from: String? = null, submit: suspend (String, String, String?) -> Boolean?) {
    val alpine = Alpine.colors
    val scope = rememberCoroutineScope()
    var category by retain { mutableStateOf<String?>(null) }
    var picking by retain { mutableStateOf(false) }
    var reason by retain { mutableStateOf("") }
    var email by retain { mutableStateOf("") }
    var pending by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var result by remember { mutableStateOf<Boolean?>(null) }
    result?.let { already ->
        AlertDialog(
            onDismissRequest = dismiss,
            icon = { Icon(Icons.Outlined.CheckCircle, null, tint = alpine.primary) },
            title = { Text(if (already) "Already reported" else "Report sent") },
            text = { Text(if (already) "You already reported this. There’s nothing more to do."
                else "Thank you. The people who run this HushOS will look at it.") },
            confirmButton = { TextButton(onClick = dismiss) { Text("Done") } },
        )
        return
    }
    val categories = Reports.categories.map { (id, _) -> id to (CATEGORY_LABELS[id] ?: id) }
    Sheet(onDismissRequest = { if (!pending) dismiss() }, full = true) {
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = AlpineSpace.S6).padding(bottom = AlpineSpace.S6), verticalArrangement = Arrangement.spacedBy(AlpineSpace.S4)) {
            Text("Report “${item.name}”", style = MaterialTheme.typography.titleLarge)
            Text("If you report it, $team can open ${if (item.isFolder) "this folder, everything in it and anything added later" else "this file and its earlier versions"}. ${from?.let { "$it isn’t told." } ?: "Whoever shared it isn’t told."}",
                style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted)
            // An exposed dropdown: the field shows the choice, the menu under it lists every category.
            Box {
                OutlinedTextField(
                    value = category?.let { CATEGORY_LABELS[it] } ?: "", onValueChange = {}, readOnly = true, singleLine = true,
                    label = { Text("What is it?") }, placeholder = { Text("Choose what it is") },
                    trailingIcon = { ExposedDropdownMenuDefaults.TrailingIcon(expanded = picking) },
                    modifier = Modifier.fillMaxWidth(),
                )
                // Over the field, so a tap anywhere on it opens the list (a read-only field takes no taps of its own).
                // It covers the field for TalkBack too, so it says what the field does.
                Box(Modifier.matchParentSize().clickable(role = Role.DropdownList, onClickLabel = "Choose what it is") { picking = true }
                    .semantics { contentDescription = listOfNotNull("What is it?", category?.let { CATEGORY_LABELS[it] }).joinToString(", ") })
                DropdownMenu(expanded = picking, onDismissRequest = { picking = false }, containerColor = alpine.surface, modifier = Modifier.fillMaxWidth(0.86f)) {
                    for ((id, label) in categories) DropdownMenuItem(
                        text = { Text(label) },
                        trailingIcon = if (id == category) ({ Icon(Icons.Outlined.Check, null) }) else null,
                        onClick = { category = id; picking = false },
                        modifier = if (id == category) Modifier.background(alpine.tint) else Modifier,
                    )
                }
            }
            OutlinedTextField(value = reason, onValueChange = { reason = it }, label = { Text("What’s wrong with it?") }, supportingText = { Text("What you saw, and where inside it") },
                minLines = 3, modifier = Modifier.fillMaxWidth())
            OutlinedTextField(value = email, onValueChange = { email = it }, label = { Text("Your email (optional)") }, supportingText = { Text("Only if you want to hear back.") },
                singleLine = true, keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Email), modifier = Modifier.fillMaxWidth())
            error?.let { Text(it, color = alpine.danger, style = MaterialTheme.typography.bodyMedium) }
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End, verticalAlignment = Alignment.CenterVertically) {
                TextButton(enabled = !pending, onClick = dismiss) { Text("Cancel") }
                Button(enabled = !pending && category != null && reason.isNotBlank(), onClick = {
                    pending = true; error = null
                    scope.launch {
                        com.hushos.app.data.transfers.attempt { submit(category!!, reason.trim(), email.trim().ifEmpty { null }) }
                            .onSuccess { if (it == null) error = "Couldn’t send the report. Check your connection and try again." else result = it }
                            .onFailure { error = "Couldn’t send the report. Check your connection and try again." }
                        pending = false
                    }
                }) { Text(if (pending) "Sending…" else "Send report") }
            }
        }
    }
}

/* What a link that won't open says, in the same words as iOS and the web. */
internal enum class LinkTrouble(val title: String, val body: String) {
    GONE("This link no longer works", "It was turned off or has ended. Ask for a new link."),
    INCOMPLETE("This link is incomplete", "The end of the link is missing. Paste the whole link."),
    FAILED("This link couldn’t be opened", "Check your connection, or ask for a new link."),
    OLD("This link can’t be opened", "This link is too old. Ask for a new one."),
    DAMAGED("This link couldn’t be opened", "This item could not be opened. It may be damaged."),
    NEWER("Update HushOS", "Made by a newer HushOS. Update to open it."),
}

/*
 * An opened link, held by the view model so a rotation or a theme change doesn't lock
 * it again: its keys (in the vault), where you are in it, and the password you typed.
 * Only in memory: never in a saved-state bundle or on disk, and dropped when the link
 * closes or you sign out. Its loads run in the view model's scope, so they finish
 * across a rotation instead of starting over.
 */
internal class LinkSession(val url: String, private val origin: String, private val scope: CoroutineScope) {
    var vault: Result<LinkVault> by mutableStateOf(runCatching { LinkVault(origin, url) })
        private set
    val stack = mutableStateListOf<Opened>()
    var root by mutableStateOf<Opened?>(null)
        private set
    var children by mutableStateOf<Map<String, Listed>>(emptyMap())
        private set
    var needsPassword by mutableStateOf(false)
        private set
    var password by mutableStateOf("")
    var wrong by mutableStateOf(false)
    var trouble by mutableStateOf(if (vault.isFailure) LinkTrouble.INCOMPLETE else null)
        private set
    private var looking = false
    private val listing = HashSet<String>()

    private fun troubleOf(error: Throwable) = when (error) {
        is com.hushos.app.data.drive.OldLink -> LinkTrouble.OLD
        is com.hushos.app.data.drive.NewerFormat -> LinkTrouble.NEWER
        is com.hushos.app.data.drive.ItemUnreadable -> LinkTrouble.DAMAGED
        is com.hushos.app.data.drive.Unreachable -> LinkTrouble.FAILED
        is com.hushos.app.data.drive.NotFound -> LinkTrouble.GONE
        is com.hushos.app.data.drive.ApiError -> if (error.status == 404 || error.status == 410) LinkTrouble.GONE else LinkTrouble.FAILED
        else -> LinkTrouble.FAILED
    }

    /* The first look: a password gate, or straight in. Once settled, a rotation doesn't look again. */
    fun start() {
        val v = vault.getOrNull() ?: return
        if (looking || root != null || needsPassword || trouble != null) return
        looking = true
        scope.launch {
            com.hushos.app.data.transfers.attempt { withContext(Dispatchers.IO) { v.needsPassword() } }
                .onSuccess { if (it) needsPassword = true else unlock() }.onFailure { trouble = troubleOf(it) }
            looking = false
        }
    }

    /* Opens the root, with the password when the link has one; a wrong one says so on the field. */
    fun unlock() {
        val v = vault.getOrNull() ?: return
        scope.launch {
            com.hushos.app.data.transfers.attempt { withContext(Dispatchers.IO) { v.open(if (needsPassword) password else null) } }
                .onSuccess { root = it; needsPassword = false; wrong = false; trouble = null; if (it.isFolder) list(it) }
                .onFailure { if (needsPassword && it !is com.hushos.app.data.drive.Unreachable && it !is com.hushos.app.data.drive.Refused) wrong = true else trouble = troubleOf(it) }
        }
    }

    fun list(folder: Opened) {
        val v = vault.getOrNull() ?: return
        if (children.containsKey(folder.id) || !listing.add(folder.id)) return
        scope.launch {
            com.hushos.app.data.transfers.attempt { withContext(Dispatchers.IO) { v.list(folder.id) } }
                .onSuccess { children = children + (folder.id to it) }.onFailure { trouble = troubleOf(it) }
            listing.remove(folder.id)
        }
    }

    /* Try again after a failure: a fresh vault, from the top. */
    fun retry() {
        vault = runCatching { LinkVault(origin, url) }
        stack.clear(); root = null; children = emptyMap(); needsPassword = false; wrong = false
        trouble = if (vault.isFailure) LinkTrouble.INCOMPLETE else null
        start()
    }
}

/*
 * A link someone pasted or tapped: the password gate, then the folder or file
 * behind it, with Save a copy up front and Report in its ⋮ menu. Files still
 * open in another app. Its state is the view model's LinkSession.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun LinkBrowser(model: DriveViewModel, state: DriveState, session: LinkSession, close: () -> Unit) {
    val alpine = Alpine.colors
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val vault = session.vault
    val stack = session.stack
    val root = session.root
    val children = session.children
    var opening by remember { mutableStateOf<Pair<String, Float>?>(null) }
    var menu by remember { mutableStateOf(false) }
    var reporting by retain { mutableStateOf(false) }
    var whole by retain { mutableStateOf("") }
    val current = stack.lastOrNull() ?: root
    // A link's secret opens everything behind it: the screen holding it (and what it opened) stays out of captures.
    SecureWindow()
    LaunchedEffect(session) { session.start() }
    LaunchedEffect(current?.id) { current?.let { if (it.isFolder) session.list(it) } }
    BackHandler { if (stack.isNotEmpty()) stack.removeAt(stack.lastIndex) else close() }

    fun openFile(item: Opened) {
        val v = vault.getOrNull() ?: return
        scope.launch {
            opening = item.id to 0f
            val copy = try { linkCopy(context, v, item) { f -> opening = item.id to f } } finally { opening = null }
                ?: return@launch model.notify("Couldn’t open “${item.name}”. Check your connection and try again.")
            // Somebody who was given the link isn’t asked: what is behind it is whoever’s it is.
            copy.use { openWith(context, copy.uri, item.leaving().copy(id = null, byLink = false), model) }
        }
    }
    val top = root
    Scaffold(contentWindowInsets = WindowInsets(0), containerColor = alpine.ground, topBar = {
        DestinationBar(current?.name ?: "Shared link", onBack = { if (stack.isNotEmpty()) stack.removeAt(stack.lastIndex) else close() }) {
            if (top != null) Box {
                IconButton(onClick = { menu = true }) { Icon(Icons.Outlined.MoreVert, "More") }
                DropdownMenu(expanded = menu, onDismissRequest = { menu = false }, shape = RoundedCornerShape(16.dp), containerColor = alpine.menu) {
                    DropdownMenuItem(text = { Text("Save a copy to My files") }, leadingIcon = { Icon(Icons.Outlined.LibraryAdd, null) }, onClick = { menu = false; vault.getOrNull()?.let { model.saveLinkCopy(it, top) } })
                    // A file opened from a link can go out through the system share sheet, as any file can.
                    val shown = current
                    if (shown != null && !shown.isFolder) DropdownMenuItem(text = { Text("Send a copy") }, leadingIcon = { Icon(Icons.AutoMirrored.Outlined.Send, null) }, onClick = {
                        menu = false
                        scope.launch {
                            val copy = vault.getOrNull()?.let { linkCopy(context, it, shown) }
                                ?: return@launch model.notify("Couldn’t prepare “${shown.name}”. Check your connection and try again.")
                            copy.use { com.hushos.app.ui.sendFiles(context, listOf(copy.uri to shown.leaving().copy(byLink = false)), model) }
                        }
                    })
                    DropdownMenuItem(text = { Text("Report") }, leadingIcon = { Icon(Icons.Outlined.Flag, null) }, onClick = { menu = false; reporting = true })
                }
            }
        }
    }) { padding ->
        Column(Modifier.padding(padding).fillMaxSize()) {
            val problem = session.trouble
            when {
                problem != null -> Column(Modifier.fillMaxSize().padding(horizontal = 40.dp), verticalArrangement = Arrangement.Center, horizontalAlignment = Alignment.CenterHorizontally) {
                    EmptyState(problem.title, problem.body) {
                        if (problem == LinkTrouble.FAILED) Button(onClick = { session.retry() }) { Text("Try again") }
                        if (problem == LinkTrouble.INCOMPLETE) {
                            // The link's secret is a key: no autocorrect, and nothing the keyboard learns or suggests from it later.
                            NoKeyboardLearning {
                                OutlinedTextField(value = whole, onValueChange = { whole = it }, singleLine = true, label = { Text("Whole link") },
                                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, autoCorrectEnabled = false), modifier = Modifier.fillMaxWidth())
                            }
                            Button(enabled = whole.contains("/s/"), onClick = { model.openLinkRequest(whole.trim()) }, modifier = Modifier.fillMaxWidth()) { Text("Open") }
                        }
                    }
                }
                session.needsPassword -> Column(Modifier.fillMaxWidth().padding(AlpineSpace.S6), verticalArrangement = Arrangement.spacedBy(AlpineSpace.S3)) {
                    Box(Modifier.size(56.dp).background(alpine.tint, CircleShape), contentAlignment = Alignment.Center) { Icon(Icons.Outlined.Lock, null, tint = alpine.onTint) }
                    Text("This link has a password", style = MaterialTheme.typography.headlineSmall)
                    Text("Ask whoever shared it for the password.", style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted)
                    PasswordField(session.password, { session.password = it; session.wrong = false }, "Password",
                        error = if (session.wrong) "That password didn’t work. Check it and try again." else null,
                        onGo = { if (session.password.isNotEmpty()) session.unlock() })
                    Button(enabled = session.password.isNotEmpty(), onClick = { session.unlock() }, modifier = Modifier.fillMaxWidth().height(48.dp)) { Text("Open") }
                }
                current == null -> Column(Modifier.fillMaxSize(), verticalArrangement = Arrangement.Center, horizontalAlignment = Alignment.CenterHorizontally) {
                    CircularProgressIndicator()
                    Text("Opening the link", style = MaterialTheme.typography.titleMedium, modifier = Modifier.padding(top = AlpineSpace.S4))
                }
                else -> LazyColumn(Modifier.fillMaxSize()) {
                    if (stack.isEmpty() && top != null) item(key = "head") {
                        Column(Modifier.padding(horizontal = AlpineSpace.S4).padding(bottom = AlpineSpace.S3), verticalArrangement = Arrangement.spacedBy(AlpineSpace.S3)) {
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                val count = children[top.id]?.let { it.rows.size + it.unread.size }
                                AccessText(listOfNotNull("Opened from a link", count?.let { if (it == 1) "1 item" else "$it items" }, top.size?.let { formatBytes(it) }).joinToString(" · "), linked = true)
                            }
                            Button(onClick = { vault.getOrNull()?.let { model.saveLinkCopy(it, top) } }, modifier = Modifier.fillMaxWidth().height(48.dp)) {
                                Icon(Icons.Outlined.LibraryAdd, null, modifier = Modifier.size(18.dp)); Spacer(Modifier.size(AlpineSpace.S2)); Text("Save a copy to My files")
                            }
                        }
                    }
                    val listed = if (current.isFolder) children[current.id] else Listed(listOf(current))
                    val items = listed?.rows
                    if (items == null) item(key = "loading") { SkeletonRows(4) }
                    else if (items.isEmpty() && listed.unread.isEmpty()) item(key = "empty") { EmptyState("This folder is empty", modifier = Modifier.padding(top = 48.dp)) }
                    else {
                        items(items, key = { it.id }) { item -> LinkRow(item, opening?.takeIf { it.first == item.id }?.second) { if (item.isFolder) stack.add(item) else openFile(item) } }
                        items(listed.unread, key = { "unread:" + it.id }) { UnreadableRow(it) }
                    }
                }
            }
        }
    }
    if (reporting) top?.let { item ->
        ReportSheet(item, model.reportsGoTo(state), dismiss = { reporting = false }) { category, reason, email ->
            withContext(Dispatchers.IO) { vault.getOrThrow().report(item, category, reason, email) }
        }
    }
}

/*
 * The copy a file behind a link opens from, or is sent as, for whoever closes it; null when it didn't come down. Per version: a replaced
 * file is fetched anew, and a resumed partial never mixes two versions.
 */
private suspend fun linkCopy(context: Context, vault: LinkVault, item: Opened, progress: (Float) -> Unit = {}): KeptCopyFile? {
    val use = com.hushos.app.data.drive.DecryptedCopies.use(File(context.cacheDir, "links/${item.id}/${item.node.currentVersion?.id ?: "none"}"), item.name)
    var ready: KeptCopyFile? = null
    try {
        val came = com.hushos.app.data.transfers.attempt { use.whole(progress) { copy -> vault.download(item, copy.file, copy::write, copy::tell) } }.isSuccess && use.stands
        com.hushos.app.data.drive.DecryptedCopies.brokeOff(if (came) null else use)
        if (came) ready = KeptCopyFile(androidx.core.content.FileProvider.getUriForFile(context, "${context.packageName}.shared", use.file), use)
        return ready
    } finally { if (ready == null) use.close() }
}

/* A row inside a link: its mark, name, size and date, and the ring while it opens. */
@Composable
private fun LinkRow(item: Opened, opening: Float?, onClick: () -> Unit) {
    val alpine = Alpine.colors
    Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).clickable(onClick = onClick).padding(horizontal = AlpineSpace.S4), verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.size(36.dp), contentAlignment = Alignment.Center) { Mark(item, null) }
        Column(Modifier.weight(1f).padding(start = AlpineSpace.S4, top = 6.dp, bottom = 6.dp)) {
            Text(item.name, style = MaterialTheme.typography.bodyLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(if (opening != null) "Opening · ${(opening * 100).toInt()}%" else listOfNotNull(whenText(item.modifiedMillis), item.size?.let { formatBytes(it) }).joinToString(" · "),
                style = MaterialTheme.typography.bodyMedium, color = alpine.inkMuted)
        }
        if (opening != null) CircularProgressIndicator(progress = { opening }, modifier = Modifier.padding(horizontal = 13.dp).size(22.dp), strokeWidth = 2.5.dp)
    }
}

/* The 24 words, numbered, to be copied by hand. */
@Composable
fun PhraseGrid(phrase: String) {
    val words = phrase.split(" ")
    Column {
        words.chunked(2).forEachIndexed { row, pair ->
            Row(Modifier.fillMaxWidth()) {
                pair.forEachIndexed { column, word ->
                    Text("${row * 2 + column + 1}. $word", style = MaterialTheme.typography.bodyMedium.copy(fontFamily = FontFamily.Monospace), modifier = Modifier.weight(1f).padding(vertical = 2.dp))
                }
            }
        }
    }
}

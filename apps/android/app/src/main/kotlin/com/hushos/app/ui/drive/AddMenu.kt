package com.hushos.app.ui.drive

import androidx.compose.runtime.retain.retain
import android.net.Uri
import androidx.activity.compose.LocalActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.IntentSenderRequest
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.ContentPaste
import androidx.compose.material.icons.outlined.CreateNewFolder
import androidx.compose.material.icons.outlined.DocumentScanner
import androidx.compose.material.icons.outlined.DriveFolderUpload
import androidx.compose.material.icons.outlined.PhotoCamera
import androidx.compose.material.icons.outlined.PhotoLibrary
import androidx.compose.material.icons.outlined.UploadFile
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Checkbox
import androidx.compose.material3.FloatingActionButton
import androidx.compose.material3.FloatingActionButtonDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.google.android.gms.common.ConnectionResult
import com.google.android.gms.common.GoogleApiAvailability
import com.google.mlkit.vision.documentscanner.GmsDocumentScannerOptions
import com.google.mlkit.vision.documentscanner.GmsDocumentScanning
import com.google.mlkit.vision.documentscanner.GmsDocumentScanningResult
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.transfers.UploadNames
import com.hushos.app.data.transfers.UploadPlace
import com.hushos.app.ui.Alpine
import com.hushos.app.ui.LocalFootBars
import com.hushos.app.ui.Sheet
import com.hushos.app.ui.sharing.names
import com.hushos.core.FreeNames
import com.hushos.tokens.AlpineSpace
import java.io.File
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/*
 * The folder a picker, the camera or the scanner was opened in (null: Files' top folder, not known yet), kept until it answers:
 * Files may show another by then, and Android may have stopped the app meanwhile. Its `name` stays in memory (null after that).
 */
private class AddingTo(val folder: String?, val place: UploadPlace, val name: String?) {
    companion object {
        val Saver = androidx.compose.runtime.saveable.Saver<AddingTo?, ArrayList<String?>>(
            save = { it?.run { ArrayList(listOf(folder) + place.saved()) } }, restore = { AddingTo(it[0], UploadPlace.of(it.drop(1)), null) },
        )
    }
}

/* One launcher's own: another may be opened in another folder before it answers. */
@Composable
private fun rememberAddingTo() = rememberSaveable(stateSaver = AddingTo.Saver) { mutableStateOf<AddingTo?>(null) }

private const val NOTHING_ADDED = "Nothing was added. Try again."

/* What the + menu does in a folder: each starts its picker, the camera, the scanner or the New folder dialog. */
class Adder(val pickFiles: () -> Unit, val pickFolder: () -> Unit, val pickPhotos: () -> Unit, val takePhoto: () -> Unit, val scan: () -> Unit, val newFolder: () -> Unit)

/*
 * Shows folders on `stack`, and runs a launcher shortcut's action, the + menu's own, in the last of them: once that is drawn,
 * for until then `add` is of the folder before it.
 */
@Composable
fun rememberShowing(stack: FolderStack, add: Adder): (List<Opened>, String?) -> Unit {
    var shortcut by remember { mutableStateOf<Pair<String, OpenFolder?>?>(null) }
    LaunchedEffect(shortcut, stack.top) {
        val (action, folder) = shortcut ?: return@LaunchedEffect
        shortcut = null
        if (stack.top === folder) when (action) {
            "UPLOAD_FILES" -> add.pickFiles()
            "UPLOAD_PHOTOS" -> add.pickPhotos()
            "NEW_FOLDER" -> add.newFolder()
        }
    }
    return { folders, action -> stack.show(folders); shortcut = action?.let { it to stack.top } }
}

/*
 * Adding into a folder, for Files and Home alike: the pickers, the camera, the same-name
 * questions for uploads and the New folder dialog. The dialogs are drawn here, where their
 * state lives; the screen calls this once and wires the + menu (or its own buttons) to it. `opened`: the row the folder was
 * opened by, which says whose it is.
 */
@Composable
fun addInto(model: DriveViewModel, state: DriveState, folderId: String?, folderName: String, opened: Opened? = null, fromPhotos: Boolean = false): Adder {
    val alpine = Alpine.colors
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var newFolder by rememberSaveable { mutableStateOf<String?>(null) }
    val taken = (folderId?.let { state.folders[it] } ?: emptyList()).map { UploadNames.key(it.name) }.toSet()
    // Same-name uploads, picked files and picked folders alike: asked one file at a time, each by
    // its own uri (two picks can share a name); Keep both then names them all in one dialog.
    // Cancel adds none of those; the files with free names have gone already.
    var clashes by retain { mutableStateOf<List<DriveViewModel.Clash>>(emptyList()) }
    var answers by retain { mutableStateOf<Map<Uri, Pair<DriveViewModel.Conflict, String>>>(emptyMap()) }
    // Names in each destination before any answer, and the same with the kept-both names suggested so far.
    var namesThere by retain { mutableStateOf<Map<String, Set<String>>>(emptyMap()) }
    var claimed by retain { mutableStateOf<Map<String, Set<String>>>(emptyMap()) }
    var renames by retain { mutableStateOf<Map<Uri, String>>(emptyMap()) }
    // The screen left for good (not a rotation): its open question is answered Skip, and one that comes later isn't asked,
    // so the pick still says what became of its other files.
    val gone = retain { java.util.concurrent.atomic.AtomicBoolean(false) }
    androidx.compose.runtime.retain.RetainedEffect(Unit) { onRetire { gone.set(true); model.uploadAnswered(skipped(clashes)) } }
    fun ask(found: List<DriveViewModel.Clash>, names: Map<String, Set<String>>) {
        if (found.isEmpty()) return
        found.first().pick.hold()
        if (gone.get()) return model.uploadAnswered(skipped(found))
        // A question still open gives way to this one, its files skipped.
        model.uploadAnswered(skipped(clashes))
        clashes = found; answers = emptyMap(); namesThere = names; claimed = names; renames = emptyMap()
    }
    fun here() = AddingTo(folderId, model.uploadPlace(folderId, opened), folderName)
    /*
     * The note is used once. Without one (it outlives the app's stop, so only a second answer, or one to a screen Android forgot,
     * has none) nothing says whose folder was meant, and never is it the one on screen now.
     */
    fun MutableState<AddingTo?>.take() = value.also { value = null }
    fun nameOf(to: AddingTo) = to.name ?: folderName.takeIf { to.folder == folderId } ?: model.folderName(to.folder, to.place)
    fun startUpload(uris: List<Uri>, to: AddingTo?) {
        if (uris.isEmpty()) return
        if (to == null) model.notify(NOTHING_ADDED) else model.intoFolder(to.folder) { into -> model.uploadPicked(uris, into, nameOf(to), to.place, fromPhotos, ::ask) }
    }
    val filesInto = rememberAddingTo()
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { startUpload(it, filesInto.take()) }
    // A picked folder comes in whole, as on the web: its folders merge with any of the same name
    // already there, at every depth, and each file whose name is taken in its folder gets the same question.
    val folderInto = rememberAddingTo()
    val folderPicker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocumentTree()) { tree ->
        val to = folderInto.take()
        if (tree != null) if (to == null) model.notify(NOTHING_ADDED) else model.intoFolder(to.folder) { into -> model.uploadFolder(tree, into, nameOf(to), to.place, ::ask) }
    }
    val photosInto = rememberAddingTo()
    val photos = rememberLauncherForActivityResult(ActivityResultContracts.PickMultipleVisualMedia()) { startUpload(it, photosInto.take()) }
    var photoFile by rememberSaveable { mutableStateOf<String?>(null) }
    val photoInto = rememberAddingTo()
    val camera = rememberLauncherForActivityResult(ActivityResultContracts.TakePicture()) { saved ->
        val file = photoFile?.let { File(it) }
        photoFile = null
        val from = model.currentVault
        val to = photoInto.take()
        if (!saved || file == null || file.length() == 0L) file?.delete()
        // The only copy there is: a row offers it.
        else if (to == null) model.leaveTaken(file, from)
        else model.intoFolder(to.folder, dropped = { model.leaveTaken(file, from) }) { model.uploadTaken(file, it, to.place) }
    }
    // HushOS holds the camera permission (for scanning a recovery kit), and Android refuses the
    // camera app to an app that holds it but hasn't been granted it: so Take photo asks first.
    lateinit var openCamera: () -> Unit
    val cameraAllowed = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) openCamera() else model.notify("Allow camera access to take a photo.")
    }
    fun takePhoto() {
        photoInto.value = here()
        if (androidx.core.content.ContextCompat.checkSelfPermission(context, android.Manifest.permission.CAMERA) != android.content.pm.PackageManager.PERMISSION_GRANTED) {
            cameraAllowed.launch(android.Manifest.permission.CAMERA)
            return
        }
        openCamera()
    }
    openCamera = {
        scope.launch {
            if (!withContext(Dispatchers.IO) { com.hushos.app.data.TransferQueue.roomToCapture(context) }) return@launch model.notify(com.hushos.app.data.TransferQueue.NO_CAPTURE_ROOM)
            val stamp = java.time.LocalDateTime.now().format(java.time.format.DateTimeFormatter.ofPattern("yyyy-MM-dd HH.mm.ss"))
            val file = com.hushos.app.data.TransferQueue.capture(context, "Photo $stamp.jpg").also { it.parentFile?.mkdirs() }
            photoFile = file.path
            runCatching { camera.launch(androidx.core.content.FileProvider.getUriForFile(context, "${context.packageName}.shared", file)) }
                .onFailure { photoFile = null; file.delete(); model.notify("This phone has no camera app.") }
        }
    }
    // Scan document: Google's scanner (Play services draws it and needs no camera permission of
    // ours) finds the page edges, straightens and cleans each page and hands back one PDF.
    val activity = LocalActivity.current
    val scanInto = rememberAddingTo()
    // One scan at a time, from the press until its result.
    val scanning = remember { java.util.concurrent.atomic.AtomicBoolean(false) }
    val scanner = rememberLauncherForActivityResult(ActivityResultContracts.StartIntentSenderForResult()) { result ->
        val pdf = GmsDocumentScanningResult.fromActivityResultIntent(result.data)?.pdf
        val to = scanInto.take()
        scanning.set(false)
        if (result.resultCode == android.app.Activity.RESULT_OK && pdf != null) model.uploadScan(pdf.uri, to?.folder, to?.place ?: UploadPlace.OWN)
    }
    // Play services may take a while to ready the scanner; by then this screen (and its launcher) may be gone.
    val shown = remember { java.util.concurrent.atomic.AtomicBoolean(true) }
    androidx.compose.runtime.DisposableEffect(Unit) { shown.set(true); onDispose { shown.set(false) } }
    fun scan() {
        if (activity == null || folderId == null) return
        // Phones without Google's services (some de-Googled ones) have no scanner to open.
        if (GoogleApiAvailability.getInstance().isGooglePlayServicesAvailable(context) != ConnectionResult.SUCCESS) {
            model.notify("This phone can’t scan. Choose Take photo instead.")
            return
        }
        val options = GmsDocumentScannerOptions.Builder()
            .setScannerMode(GmsDocumentScannerOptions.SCANNER_MODE_FULL)
            .setGalleryImportAllowed(false)
            .setResultFormats(GmsDocumentScannerOptions.RESULT_FORMAT_PDF)
            .build()
        if (!scanning.compareAndSet(false, true)) return
        // Where Scan was pressed: Files may show another folder once the scanner is ready.
        val pressed = here()
        // The first scan may wait for Play services to fetch the scanner; a failure there says so.
        GmsDocumentScanning.getClient(options).getStartScanIntent(activity)
            .addOnSuccessListener { sender ->
                if (!shown.get()) return@addOnSuccessListener
                scanInto.value = pressed
                com.hushos.app.data.account.AppLock.goingOut()
                runCatching { scanner.launch(IntentSenderRequest.Builder(sender).build()) }
                    .onFailure { scanInto.value = null; scanning.set(false); model.notify("Couldn’t open the scanner. Try again.") }
            }
            .addOnFailureListener { scanning.set(false); if (shown.get()) model.notify("Couldn’t open the scanner. Try again.") }
            .addOnCanceledListener { scanning.set(false) }
    }

    clashes.firstOrNull { it.uri !in answers }?.let { asked ->
        val left = clashes.filter { it.uri !in answers && it != asked }
        ClashDialog(asked, left, asked.folderName,
            cancel = { model.uploadAnswered(skipped(clashes)); clashes = emptyList(); answers = emptyMap() },
        ) { choice, forAll ->
            // Keep both takes the next free name in that folder, so two copies never get the same one.
            val free = HashMap<String, FreeNames>()
            val names = HashMap<String, MutableSet<String>>()
            var given = answers
            for (clash in listOf(asked) + if (forAll) left else emptyList()) {
                var name = clash.name
                if (choice == DriveViewModel.Conflict.KEEP_BOTH) {
                    name = free.getOrPut(clash.folderId) { FreeNames(claimed[clash.folderId].orEmpty().toList()) }.next(clash.name)
                    names.getOrPut(clash.folderId, ::HashSet).add(UploadNames.key(name))
                }
                given = given + (clash.uri to (choice to name))
            }
            claimed = claimed + names.mapValues { (folder, more) -> claimed[folder].orEmpty() + more }
            answers = given
            if (clashes.all { it.uri in given }) {
                val keep = clashes.filter { given.getValue(it.uri).first == DriveViewModel.Conflict.KEEP_BOTH }
                if (keep.isEmpty()) {
                    model.uploadAnswered(clashes.map { it to given.getValue(it.uri) })
                    clashes = emptyList()
                    answers = emptyMap()
                } else renames = keep.associate { it.uri to given.getValue(it.uri).second }
            }
        }
    }
    if (renames.isNotEmpty()) {
        KeepBothDialog(
            clashes.filter { it.uri in renames }.map { KeepEntry(it.uri, it.name, it.folderId, it.folderName) }, renames, namesThere,
            edit = { uri, name -> renames = renames + (uri to name) },
            upload = {
                model.uploadAnswered(clashes.map { clash ->
                    val answer = answers.getValue(clash.uri)
                    clash to (answer.first to (renames[clash.uri]?.trim() ?: answer.second))
                })
                renames = emptyMap(); clashes = emptyList(); answers = emptyMap()
            },
            // Back returns to the questions, from the first file.
            back = { renames = emptyMap(); answers = emptyMap(); claimed = namesThere },
        )
    }
    newFolder?.let { draft ->
        AlertDialog(
            onDismissRequest = { newFolder = null },
            title = { Text("New folder") },
            text = {
                Column {
                    val clash = UploadNames.key(draft.trim()) in taken
                    OutlinedTextField(value = draft, onValueChange = { newFolder = it }, singleLine = true, label = { Text("Name") }, isError = clash,
                        supportingText = if (clash) ({ Text("“${draft.trim()}” is already in this folder. Try another name.") }) else null)
                }
            },
            confirmButton = { TextButton(enabled = draft.isNotBlank() && UploadNames.key(draft.trim()) !in taken, onClick = { model.intoFolder(folderId) { model.createFolder(draft.trim(), it) }; newFolder = null }) { Text("Create") } },
            dismissButton = { TextButton(onClick = { newFolder = null }) { Text("Cancel") } },
        )
    }
    return Adder(
        pickFiles = { filesInto.value = here(); picker.launch(arrayOf("*/*")) },
        pickFolder = { folderInto.value = here(); folderPicker.launch(null) },
        pickPhotos = { photosInto.value = here(); photos.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageAndVideo)) },
        takePhoto = ::takePhoto,
        scan = ::scan,
        newFolder = { newFolder = "" },
    )
}

/*
 * The + button, Files' and Home's, and its menu: a sheet like a file's own, in the iPhone's order (Upload files, Upload
 * folder, Upload photos, Take photo, Scan document, New folder), then Paste when the clipboard can go here. `lift` raises
 * the button over a paste bar; it also rises over the notice and transfer bars at the foot.
 */
@Composable
fun AddButton(open: Boolean, onOpen: (Boolean) -> Unit, add: Adder, paste: Pair<String, () -> Unit>? = null, lift: Dp = 0.dp, newFolder: Boolean = true) {
    val alpine = Alpine.colors
    val shape = RoundedCornerShape(16.dp)
    // Over the paste bar and over the notice and transfer bars at the foot, moving as they come and go.
    val rise by androidx.compose.animation.core.animateDpAsState(lift + LocalFootBars.current, label = "fab lift")
    FloatingActionButton(
        onClick = { onOpen(true) }, shape = shape, containerColor = alpine.tint, contentColor = alpine.onTint,
        // High contrast has no shadows: the button gets a solid edge instead.
        elevation = if (alpine.high) FloatingActionButtonDefaults.elevation(0.dp, 0.dp, 0.dp, 0.dp) else FloatingActionButtonDefaults.elevation(),
        modifier = Modifier.padding(bottom = rise).then(if (alpine.high) Modifier.border(2.dp, alpine.edge, shape) else Modifier),
    ) { Icon(Icons.Outlined.Add, "Add") }
    if (!open) return
    val pick = { action: () -> Unit -> { onOpen(false); action() } }
    Sheet(onDismissRequest = { onOpen(false) }) {
        Column(Modifier.verticalScroll(rememberScrollState()).padding(bottom = AlpineSpace.S4)) {
            SheetRow("Upload files", Icons.Outlined.UploadFile, onClick = pick(add.pickFiles))
            // Upload folder and New folder make folders: only where the folder's capabilities take one (`newFolder`).
            if (newFolder) SheetRow("Upload folder", Icons.Outlined.DriveFolderUpload, onClick = pick(add.pickFolder))
            SheetRow("Upload photos", Icons.Outlined.PhotoLibrary, onClick = pick(add.pickPhotos))
            SheetRow("Take photo", Icons.Outlined.PhotoCamera, onClick = pick(add.takePhoto))
            SheetRow("Scan document", Icons.Outlined.DocumentScanner, onClick = pick(add.scan))
            if (newFolder) SheetRow("New folder", Icons.Outlined.CreateNewFolder, onClick = pick(add.newFolder))
            paste?.let { (text, onPaste) ->
                SheetDivider()
                SheetRow(text, Icons.Outlined.ContentPaste, onClick = pick(onPaste))
            }
        }
    }
}

/* Every one of `clashes` answered Skip: the questions were cancelled. */
private fun skipped(clashes: List<DriveViewModel.Clash>) = clashes.map { it to (DriveViewModel.Conflict.SKIP to it.name) }

/* One file to keep both of: its name now and the folder it is going to. */
private class KeepEntry(val uri: Uri, val original: String, val folderId: String, val folderName: String)

/*
 * Keep both: each file gets the name it will carry, suggested free and editable. A name can't be
 * empty, already in its folder, or given to another file going to the same folder. Upload is
 * offered once every name is usable; Back returns to the questions.
 */
@Composable
private fun KeepBothDialog(entries: List<KeepEntry>, names: Map<Uri, String>, taken: Map<String, Set<String>>, edit: (Uri, String) -> Unit, upload: () -> Unit, back: () -> Unit) {
    fun problem(entry: KeepEntry): String? {
        val name = names[entry.uri].orEmpty().trim()
        if (name.isEmpty()) return "Enter a name."
        if (UploadNames.key(name) in taken[entry.folderId].orEmpty()) return "“$name” is already here too. Try another name."
        val twice = entries.any { it.uri != entry.uri && it.folderId == entry.folderId && UploadNames.key(names[it.uri].orEmpty().trim()) == UploadNames.key(name) }
        return if (twice) "Another file going here has this name." else null
    }
    val folders = entries.map { it.folderId }.distinct().size
    AlertDialog(
        onDismissRequest = back,
        title = { Text("Keep both") },
        text = {
            Column(Modifier.verticalScroll(androidx.compose.foundation.rememberScrollState())) {
                for (entry in entries) {
                    val problem = problem(entry)
                    OutlinedTextField(
                        value = names[entry.uri].orEmpty(), onValueChange = { edit(entry.uri, it) }, singleLine = true, isError = problem != null,
                        label = { Text(if (folders > 1) "Was ${entry.original}, in “${entry.folderName}”" else "Was ${entry.original}") },
                        supportingText = problem?.let { { Text(it) } }, modifier = Modifier.padding(top = 12.dp),
                    )
                }
            }
        },
        confirmButton = { TextButton(enabled = entries.none { problem(it) != null }, onClick = upload) { Text("Upload") } },
        dismissButton = { TextButton(onClick = back) { Text("Back") } },
    )
}

/* One name clash: Replace, Keep both (the next step has the name) or Skip, and whether to do the same for the rest. */
@Composable
private fun ClashDialog(clash: DriveViewModel.Clash, others: List<DriveViewModel.Clash>, folderName: String, cancel: () -> Unit, decide: (DriveViewModel.Conflict, Boolean) -> Unit) {
    // Saved, so a fold or a rotation keeps the answer being given (the choice and the box, no names).
    var choice by rememberSaveable(clash.uri) { mutableStateOf(DriveViewModel.Conflict.REPLACE) }
    var same by rememberSaveable(clash.uri) { mutableStateOf(true) }
    val options = listOf(
        DriveViewModel.Conflict.REPLACE to "Replace",
        DriveViewModel.Conflict.KEEP_BOTH to "Keep both",
        DriveViewModel.Conflict.SKIP to "Skip",
    )
    AlertDialog(
        onDismissRequest = cancel,
        title = { Text("“${clash.name}” is already here") },
        text = {
            Column {
                // Which folder, as the web says it: a folder upload asks about files at every depth.
                Text("In “$folderName”", modifier = Modifier.padding(bottom = 8.dp))
                for ((value, label) in options) Row(
                    Modifier.fillMaxWidth().selectable(selected = choice == value, role = Role.RadioButton) { choice = value }.padding(vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    RadioButton(selected = choice == value, onClick = null)
                    Text(label, style = MaterialTheme.typography.bodyLarge, fontWeight = if (choice == value) FontWeight.Medium else null, modifier = Modifier.padding(start = 12.dp))
                }
                if (others.isNotEmpty()) {
                    HorizontalDivider(Modifier.padding(vertical = 8.dp), color = Alpine.colors.divider)
                    Row(Modifier.fillMaxWidth().toggleable(value = same, role = Role.Checkbox) { same = it }.padding(vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                        Checkbox(checked = same, onCheckedChange = null)
                        Column(Modifier.padding(start = 12.dp)) {
                            Text(if (others.size == 1) "Do the same for 1 other" else "Do the same for ${others.size} others", style = MaterialTheme.typography.bodyLarge)
                            Text(names(others.map { it.name }), style = MaterialTheme.typography.bodyMedium, color = Alpine.colors.inkMuted, maxLines = 2)
                        }
                    }
                }
            }
        },
        confirmButton = { TextButton(onClick = { decide(choice, others.isNotEmpty() && same) }) { Text("Continue") } },
        dismissButton = { TextButton(onClick = cancel) { Text("Cancel") } },
    )
}

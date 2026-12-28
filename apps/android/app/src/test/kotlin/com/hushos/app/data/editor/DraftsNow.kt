package com.hushos.app.data.editor

import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.Vault
import com.hushos.core.Draft

/* Written by an editor that opened just now. */
fun DraftStore.write(draft: Draft, place: DraftPlace, key: ByteArray) = write(draft, place, key, generation)
fun DraftStore.writePicture(work: PictureWork, bytes: ByteArray, place: DraftPlace, key: ByteArray) = writePicture(work, bytes, place, key, generation)
fun Vault.writeDraft(store: DraftStore, draft: Draft, file: Opened) = writeDraft(store, draft, file, store.generation)

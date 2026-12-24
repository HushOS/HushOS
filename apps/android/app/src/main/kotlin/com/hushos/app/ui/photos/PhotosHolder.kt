package com.hushos.app.ui.photos

import com.hushos.app.data.photos.closePhotos
import com.hushos.app.data.photos.keepPhotos
import com.hushos.app.data.photos.photoKeeper
import com.hushos.app.data.transfers.rethrowIfCancelled
import com.hushos.app.data.vault.Vault
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/*
 * This account's photos as the app holds them: the keeper of their index while the server has Photos switched on. One vault's
 * at a time; a session's end takes them with it. On the main thread.
 */
class PhotosHolder(private val scope: CoroutineScope) {
    private var of: Vault? = null
    /* Followed again while the server was still asked: another time then, if it doesn't answer. */
    private var again = false

    /* As soon as the vault's drive is open, and whenever the server was reached: asks it once, and again after a time it didn't answer. */
    fun follow(vault: Vault) {
        if (of === vault) { again = true; return }
        of = vault
        again = false
        scope.launch {
            val answered = withContext(Dispatchers.IO) {
                try {
                    vault.keepPhotos(scope)
                    true
                } catch (error: Exception) {
                    error.rethrowIfCancelled()
                    false
                }
            }
            // Left while it asked.
            if (of !== vault) vault.closePhotos() else if (!answered) {
                of = null
                if (again) follow(vault)
            }
        }
    }

    /* Another session, or none. */
    fun leave(vault: Vault?) {
        of = null
        vault?.closePhotos()
    }

    /* The app leaves the screen, and may be stopped there. */
    fun keepNow(vault: Vault?) { vault?.photoKeeper?.let { scope.launch { it.keepNow() } } }
}

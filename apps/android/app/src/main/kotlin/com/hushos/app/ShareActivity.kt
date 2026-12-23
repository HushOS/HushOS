package com.hushos.app

import android.content.Context
import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import com.hushos.app.ui.Appearance
import com.hushos.app.ui.HushOSTheme
import com.hushos.app.ui.drive.SaveToHushOS
import com.hushos.app.ui.drive.SaveViewModel

/* Save to HushOS in the share sheet: a sheet over the sending app, closed once the files are queued. */
class ShareActivity : ComponentActivity() {
    private val model: SaveViewModel by viewModels()

    override fun attachBaseContext(newBase: Context) {
        super.attachBaseContext(newBase)
        Appearance.attach(this)
    }

    override fun onResume() {
        super.onResume()
        Appearance.follow(this)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        model.start(intent)
        setContent {
            HushOSTheme(ground = false) {
                SaveToHushOS(model, close = ::finish, openApp = {
                    startActivity(Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                    finish()
                })
            }
        }
    }
}

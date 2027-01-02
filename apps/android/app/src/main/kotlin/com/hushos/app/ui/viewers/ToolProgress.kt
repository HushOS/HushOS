package com.hushos.app.ui.viewers

import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import com.hushos.app.data.transfers.MakingRoom

/*
 * What a tool's sheet says of its run: how far it is (`line`, null before anything is counted; `fraction` null where that can't be told),
 * or that its drive makes room first, also where nothing was counted yet.
 */
@Composable
internal fun ToolProgress(makingRoom: Boolean, line: String?, fraction: Float?) {
    if (makingRoom) Text(MakingRoom.WORDS) else if (line != null) Text(line)
    if (line == null) return
    if (fraction != null) LinearProgressIndicator(progress = { fraction }, modifier = Modifier.fillMaxWidth())
    else LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
}

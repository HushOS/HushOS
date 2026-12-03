package com.hushos.app.data.editor

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.hushos.core.CropPick
import com.hushos.core.EditSpot
import com.hushos.core.ImageEditOp
import com.hushos.core.MarkHandle
import com.hushos.core.imageCropDragged
import com.hushos.core.imageCropGrabbed
import com.hushos.core.imageCropPicked
import com.hushos.core.imageCropReleased
import com.hushos.core.imageCropShifted
import com.hushos.core.imageCropStarted
import com.hushos.core.imageCropSwapped
import com.hushos.core.imageCropTyped

/*
 * A crop while its box is chosen (docs/editing-design.md, "As built: a crop's shape"; the web's edit-crop.ts): the ratio picked
 * or typed, the shape a keyboard's Shift holds, and the box a finger drags. Every rule is the core's (image_crop.rs); this holds
 * its one value for the screen, in the editor's session, so a rotation keeps it. Points and boxes are the picture's
 * full-resolution pixels.
 */
class ImageCropping(width: Int, height: Int) {
    /* The picture's, width by height. */
    val size = width to height
    private val width = width.toUInt()
    private val height = height.toUInt()
    var now by mutableStateOf(imageCropStarted(this.width, this.height)); private set
    /* Whether Shift is down: a ratio let go of for Free finds it held. */
    private var shifted = false

    fun pick(ratio: CropPick) { now = imageCropPicked(width, height, now, ratio) }

    fun type(across: String = now.across, down: String = now.down) { now = imageCropTyped(width, height, now, across, down) }

    fun swap() { now = imageCropSwapped(width, height, now) }

    fun shift(down: Boolean) {
        shifted = down
        now = imageCropShifted(width, height, now, down)
    }

    /* A finger on the box or a corner. */
    fun grab(handle: MarkHandle, x: Double, y: Double) {
        shift(shifted)
        now = imageCropGrabbed(now, handle, EditSpot(x, y))
    }

    fun drag(x: Double, y: Double) { now = imageCropDragged(width, height, now, EditSpot(x, y)) }

    fun release() { now = imageCropReleased(now) }

    /* The operation it ends as; none for the whole picture. */
    val operation: ImageEditOp?
        get() = now.area.run {
            if (left == 0u && top == 0u && width == this@ImageCropping.width && height == this@ImageCropping.height) null
            else ImageEditOp.Crop(left, top, width, height)
        }
}

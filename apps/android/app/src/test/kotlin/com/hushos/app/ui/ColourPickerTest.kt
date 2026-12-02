package com.hushos.app.ui

import org.junit.Assert.assertEquals
import org.junit.Test

/*
 * The colour picker's own numbers (ColourPicker.kt). What a person picks is a 24-bit colour; the knobs are where its hue, saturation
 * and brightness put them.
 */
class ColourPickerTest {
    /* A colour typed or picked elsewhere and shown on the knobs is that colour, to the bit. Fails if opening the picker changes it. */
    @Test fun everyColourIsItselfOnTheKnobs() {
        val some = (0u..255u step 5).flatMap { r -> (0u..255u step 5).flatMap { g -> (0u..255u step 5).map { b -> r shl 16 or (g shl 8) or b } } }
        for (colour in some) assertEquals("%06x".format(colour.toInt()), "%06x".format(Hsv.of(colour).colour.toInt()))
        assertEquals(Hsv(0f, 1f, 1f), Hsv.of(0xFF0000u))
        assertEquals(Hsv(120f, 1f, 1f), Hsv.of(0x00FF00u))
        assertEquals(Hsv(240f, 1f, 1f), Hsv.of(0x0000FFu))
        assertEquals(0xFF00FFu, Hsv(300f, 1f, 1f).colour)
        // Both ends of the strip are red.
        assertEquals(0xFF0000u, Hsv(359.99f, 1f, 1f).colour)
    }

    /* Dragged to white, grey or black and back, a blue is a blue again. Fails if the hue falls back to red where a colour has none. */
    @Test fun aGreyKeepsTheHueItCameFrom() {
        val blue = Hsv(210f, 0.8f, 0.9f)
        for (grey in listOf(0xFFFFFFu, 0x808080u)) assertEquals(210f to 0f, Hsv.of(grey, blue).let { it.hue to it.saturation })
        assertEquals(Hsv(210f, 0.8f, 0f), Hsv.of(0u, blue))
        assertEquals(0f, Hsv.of(0x808080u).hue)
    }
}

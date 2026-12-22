package com.hushos.app.data.account

import com.hushos.app.data.vault.KitScan
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/* A kit is read back only when it is one; a stray file or a short phrase is refused before any word is used. */
class RecoveryKitTextTest {
    private val phrase = "abandon ability able about above absent absorb abstract absurd abuse access accident account accuse achieve acid acoustic acquire across act action actor actress actual"
    private val words = phrase.split(" ")

    /* The kit as the web and this app write it (apps/web/src/lib/account/recovery-kit.ts kitText). */
    private fun kit(line: String = phrase, newline: String = "\n") = listOf(
        "HushOS recovery kit", "Saved 2026-10-05", "", "YOUR ACCOUNT", "Email:       maya@example.com", "",
        "YOUR RECOVERY PHRASE (24 words, in this order)", " 1. abandon       2. ability", "",
        "The same phrase on one line, for pasting:", line, "", "FOR RECOVERY TOOLS", "{}",
    ).joinToString(newline)

    @Test
    fun aKitFileGivesItsTwentyFourWords() {
        assertEquals(words, RecoveryKitText.phraseFromKit(kit()))
        // Saved on Windows, or with the phrase line spaced oddly or in capitals.
        assertEquals(words, RecoveryKitText.phraseFromKit(kit(newline = "\r\n")))
        assertEquals(words, RecoveryKitText.phraseFromKit(kit("  " + phrase.uppercase().replace(" ", "   \t") + "  ")))
    }

    @Test
    fun aStrayFileIsRefused() {
        assertNull(RecoveryKitText.phraseFromKit("Shopping list\nmilk eggs bread"))
        assertNull(RecoveryKitText.phraseFromKit(phrase)) // the words alone aren't a kit file
        assertNull(RecoveryKitText.phraseFromKit(kit(words.dropLast(1).joinToString(" "))))
        assertNull(RecoveryKitText.phraseFromKit(kit("$phrase extra")))
        assertNull(RecoveryKitText.phraseFromKit(kit(phrase.replace("abandon", "aband0n"))))
        assertNull(RecoveryKitText.phraseFromKit("HushOS recovery kit\nno phrase line here"))
    }

    /* Someone locked out has one kit: a damaged word in it is theirs to put right, not a reason to call it no kit. */
    @Test
    fun aDamagedKitStillGivesItsLineAndAnotherFileDoesNot() {
        val damaged = phrase.replaceFirst("abandon", "aband0n")
        assertEquals(damaged, RecoveryKitText.lineFromKit(kit(damaged)))
        assertEquals("Word 1, “aband0n”, isn’t a recovery word.", TypedPhrase(damaged).refusal())
        val short = words.dropLast(1).joinToString(" ")
        assertEquals(short, RecoveryKitText.lineFromKit(kit(short)))
        // Saved by an editor on Windows, which marks the file's start.
        assertEquals(damaged, RecoveryKitText.lineFromKit("\uFEFF" + kit(damaged, "\r\n")))
        assertNull(RecoveryKitText.lineFromKit(phrase))
        assertNull(RecoveryKitText.lineFromKit("Shopping list\nThe same phrase on one line, for pasting:\n$phrase"))
        assertNull(RecoveryKitText.lineFromKit("HushOS recovery kit\nno phrase line here"))
        assertNull(RecoveryKitText.lineFromKit(kit("")))
        assertNull(RecoveryKitText.lineFromKit("HushOS recovery kit\nThe same phrase on one line, for pasting:"))
    }

    @Test
    fun aScannedCodeMayHoldTheKitOrJustTheWords() {
        assertEquals(words, RecoveryKitText.phraseFromScan(kit()))
        assertEquals(words, RecoveryKitText.phraseFromScan(phrase.replace(" ", "\n")))
        assertNull(RecoveryKitText.phraseFromScan("https://hushos.com/s/abc#def"))
        // The web's printed code holds exactly the 24 words; one short or one over is not a phrase.
        assertNull(RecoveryKitText.phraseFromScan(words.drop(1).joinToString(" ")))
        assertNull(RecoveryKitText.phraseFromScan((words + "abandon").joinToString(" ")))
    }

    @Test
    fun typingCompletesFromTheWordList() {
        val list = File("src/main/res/raw/bip39_english.txt").readLines().filter { it.isNotBlank() }
        assertEquals(listOf("abandon", "ability", "able", "about"), RecoveryKitText.complete("ab", list))
        assertEquals(listOf("zoo"), RecoveryKitText.complete("ZOO", list))
        assertEquals(emptyList<String>(), RecoveryKitText.complete(" ", list))
    }
}

/*
 * What the word box says, with the core's own list and checksum. A word called right that isn't sends someone who is
 * locked out to look for another kit; a right one called wrong keeps them out.
 */
class TypedPhraseTest {
    // The BIP-39 reference phrase for 32 bytes of 0x7f: a real one, so its checksum holds.
    private val real = "legal winner thank year wave sausage worth useful legal winner thank year wave sausage worth useful legal winner thank year wave sausage worth title"

    @Test
    fun aWrongWordIsNamedByItsPlaceAndNothingIsCalledRight() {
        val typed = real.replaceFirst("sausage", "sausge")
        val phrase = TypedPhrase(typed)
        assertEquals("Word 6, “sausge”, isn’t a recovery word.", phrase.problem(null))
        assertEquals(phrase.problem(null), phrase.refusal())
        assertEquals(23, phrase.known)
        assertEquals(false, phrase.valid)
        assertEquals(listOf("sausge"), phrase.wrong(null).map(typed::substring))
        assertEquals("Words 1 and 6 aren’t recovery words.", TypedPhrase(typed.replaceFirst("legal", "legl")).problem(null))
        assertEquals("Words 1, 2, 3 and 21 more aren’t recovery words.", TypedPhrase(List(24) { "zz" }.joinToString(" ")).problem(null))
    }

    @Test
    fun theRightWordsInTheWrongOrderAreRefusedBeforeAnythingIsSent() {
        val phrase = TypedPhrase(real.replaceFirst("winner thank", "thank winner"))
        assertEquals(24, phrase.known)
        assertEquals(false, phrase.valid)
        assertEquals(TypedPhrase.MIXED_UP, phrase.problem(null))
        assertEquals(TypedPhrase.MIXED_UP, phrase.refusal())
    }

    @Test
    fun spacesCapitalsAccentsAndTheKitsNumbersAreForgiven() {
        val words = real.split(" ")
        for (typed in listOf(
            "  " + real.replace(" ", "  \n ") + " ", real.uppercase(), real.replace("e", "é"),
            words.mapIndexed { i, word -> "${i + 1}. $word" }.joinToString("   "), words.joinToString(","),
        )) {
            val phrase = TypedPhrase(typed)
            assertNull(typed, phrase.refusal())
            assertTrue(typed, phrase.valid)
            // What goes to the reset is the 24 words, and the core still reads them as the same phrase.
            assertEquals(24, phrase.words.size)
            assertTrue(typed, TypedPhrase(phrase.words.joinToString(" ")).valid)
        }
    }

    @Test
    fun aWordIsNotCalledWrongWhileItMayStillBecomeOne() {
        assertNull(TypedPhrase("legal winn").problem(10))
        // Left there, or with the cursor in another word, it is finished, and wrong.
        assertEquals("Word 2, “winn”, isn’t a recovery word.", TypedPhrase("legal winn").problem(null))
        assertEquals("Word 2, “winn”, isn’t a recovery word.", TypedPhrase("legal winn").problem(2))
        // No word starts like this one: wrong at once.
        assertEquals("Word 2, “wimn”, isn’t a recovery word.", TypedPhrase("legal wimn").problem(10))
        // 24 real words whose last, "act", may be on its way to "action": no verdict on the whole yet.
        val almost = real.substringBeforeLast(" ") + " act"
        assertNull(TypedPhrase(almost).problem(almost.length))
        assertEquals(TypedPhrase.MIXED_UP, TypedPhrase(almost).problem(null))
    }

    @Test
    fun aWordOfferedReplacesTheOneAtTheCursorAndNoOther() {
        val list = File("src/main/res/raw/bip39_english.txt").readLines().filter { it.isNotBlank() }
        val phrase = TypedPhrase("legal  wint thank")
        assertEquals(listOf("winter"), phrase.completions(11, list))
        assertEquals("legal  winter thank" to 14, phrase.completed("winter", 11))
        // A whole word, before a word, and a selection: nothing to offer.
        assertEquals(emptyList<String>(), phrase.completions(5, list))
        assertEquals(emptyList<String>(), phrase.completions(6, list))
        assertEquals(emptyList<String>(), phrase.completions(null, list))
        // A word whole already is not offered as itself, only the longer ones that start with it.
        assertEquals(listOf("action", "actor", "actress"), TypedPhrase("legal act").completions(9, list))
        // Between commas too: the words round it stay.
        val commas = TypedPhrase("winn,thank,year")
        assertEquals(listOf("winner"), commas.completions(4, list))
        assertEquals("winner ,thank,year", commas.completed("winner", 4).first)
        assertEquals(listOf("winner", "thank", "year"), TypedPhrase(commas.completed("winner", 4).first).words)
    }

    @Test
    fun missingWordsAreCountedOnResetAndTooManyAtOnce() {
        val short = TypedPhrase(real.substringBeforeLast(" "))
        assertNull(short.problem(null))
        assertEquals("1 word missing.", short.refusal())
        assertEquals("24 words missing.", TypedPhrase(" ").refusal())
        assertEquals("Too many words. A recovery phrase has 24.", TypedPhrase("$real zoo").problem(null))
    }
}

/* A QR code holding the words, as a camera frame's brightness plane, reads back as the phrase; any other code does not. */
class KitScanTest {
    private val phrase = "abandon ability able about above absent absorb abstract absurd abuse access accident account accuse achieve acid acoustic acquire across act action actor actress actual"

    private fun frame(text: String, size: Int = 400): ByteArray {
        val matrix = com.google.zxing.qrcode.QRCodeWriter().encode(text, com.google.zxing.BarcodeFormat.QR_CODE, size, size)
        return ByteArray(size * size) { i -> if (matrix.get(i % size, i / size)) 0 else 255.toByte() }
    }

    @Test
    fun aCodeOfTheWordsGivesThePhrase() {
        assertEquals(phrase.split(" "), KitScan.phrase(frame(phrase), 400, 400))
    }

    @Test
    fun anotherCodeOrABlankFrameGivesNothing() {
        assertNull(KitScan.phrase(frame("https://hushos.com/s/abc#def"), 400, 400))
        assertNull(KitScan.phrase(ByteArray(400 * 400) { 200.toByte() }, 400, 400))
    }
}

/*
 * Another device's approval request, as the approving phone's camera sees it: every real one reads.
 * ZXing's usual reader alone misses about one code in seventy of these (it takes data for a finder
 * square), clean or not; these fail on that and hold the fallback to every one.
 */
class ApprovalScanTest {
    /* A request's code as every client draws it: `hushos-approve:` and 48 bytes, level H, square modules. */
    private fun request(random: java.util.Random): String {
        val bytes = ByteArray(48).also(random::nextBytes)
        return "hushos-approve:" + java.util.Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)
    }

    private fun matrix(text: String) = com.google.zxing.qrcode.encoder.Encoder.encode(text, com.google.zxing.qrcode.decoder.ErrorCorrectionLevel.H).matrix

    /* Codes drawn `unit` pixels a module, side by side, with four modules of white round each, on a white frame. */
    private fun drawn(texts: List<String>, unit: Int = 8): Triple<ByteArray, Int, Int> {
        val codes = texts.map(::matrix)
        val width = codes.sumOf { (it.width + 8) * unit }
        val height = codes.maxOf { (it.height + 8) * unit }
        val pixels = ByteArray(width * height) { 255.toByte() }
        var left = 0
        for (code in codes) {
            for (y in 0 until code.height) for (x in 0 until code.width) if (code.get(x, y).toInt() == 1) {
                for (dy in 0 until unit) for (dx in 0 until unit) pixels[((y + 4) * unit + dy) * width + left + (x + 4) * unit + dx] = 0
            }
            left += (code.width + 8) * unit
        }
        return Triple(pixels, width, height)
    }

    /* As a camera frame: 640 × 480, grey round it, the picture scaled, turned and smoothed by bilinear sampling. */
    private fun camera(picture: Triple<ByteArray, Int, Int>, scale: Double, turn: Double): ByteArray {
        val (pixels, width, height) = picture
        val cos = kotlin.math.cos(turn)
        val sin = kotlin.math.sin(turn)
        return ByteArray(640 * 480) { i ->
            val fx = (i % 640) - 320.0
            val fy = (i / 640) - 240.0
            val x = (cos * fx + sin * fy) / scale + width / 2.0
            val y = (-sin * fx + cos * fy) / scale + height / 2.0
            if (x < 0 || y < 0 || x >= width - 1 || y >= height - 1) return@ByteArray 170.toByte()
            val x0 = x.toInt()
            val y0 = y.toInt()
            fun at(px: Int, py: Int) = pixels[py * width + px].toInt() and 0xff
            val top = at(x0, y0) * (1 - (x - x0)) + at(x0 + 1, y0) * (x - x0)
            val bottom = at(x0, y0 + 1) * (1 - (x - x0)) + at(x0 + 1, y0 + 1) * (x - x0)
            (top * (1 - (y - y0)) + bottom * (y - y0)).toInt().toByte()
        }
    }

    private fun approval(text: String) = text.startsWith("hushos-approve:")

    @Test
    fun everyRealRequestReadsCleanAndThroughACamera() {
        val random = java.util.Random(7)
        val missed = (0 until 300).map { request(random) }.flatMap { text ->
            val picture = drawn(listOf(text))
            listOfNotNull(
                "clean $text".takeIf { KitScan.decode(picture.first, picture.second, picture.third, accept = ::approval) != text },
                "camera $text".takeIf { KitScan.decode(camera(picture, 0.85, 0.12), 640, 480, accept = ::approval) != text },
            )
        }
        assertEquals(emptyList<String>(), missed)
    }

    @Test
    fun theRequestIsFoundBesideAnotherCode() {
        val text = request(java.util.Random(3))
        val (pixels, width, height) = drawn(listOf("https://hushos.com/s/5f0c2a9e-4b7d-4c1e-9a3b-2d8e6f1a7c40#k=abc", text), unit = 6)
        assertEquals(text, KitScan.decode(pixels, width, height, accept = ::approval))
        // Asked for something no code in the frame holds: nothing.
        assertNull(KitScan.decode(pixels, width, height) { it == "something else" })
    }
}

/*
 * The second read's caps (`KitScan.MOST_FINDERS`, `KitScan.MOST_SETS`): without them a sheet of
 * labels, or a screen tiled with finder squares, holds the camera thread for seconds or runs it out
 * of memory. Measured on clean frames, so the counts are exact: lifting either cap fails these.
 */
class KitScanCapTest {
    /* Small codes ("label-0", "label-1", …) tiled on a 640 × 480 frame, `unit` pixels a module, as many as fit. */
    private fun labels(count: Int, unit: Int): Pair<ByteArray, Int> {
        val pixels = ByteArray(640 * 480) { 255.toByte() }
        var left = 4
        var top = 4
        var placed = 0
        for (index in 0 until count) {
            val code = com.google.zxing.qrcode.encoder.Encoder.encode("label-$index", com.google.zxing.qrcode.decoder.ErrorCorrectionLevel.L).matrix
            val side = (code.width + 4) * unit
            if (left + side > 640) {
                left = 4
                top += side
            }
            if (top + side > 480) break
            for (y in 0 until code.height) for (x in 0 until code.width) if (code.get(x, y).toInt() == 1) {
                for (dy in 0 until unit) for (dx in 0 until unit) pixels[(top + (y + 2) * unit + dy) * 640 + left + (x + 2) * unit + dx] = 0
            }
            left += side
            placed++
        }
        return pixels to placed
    }

    @Test
    fun aFrameOfManyCodesIsNotReadCodeByCode() {
        val (pixels, placed) = labels(15, 3)
        assertTrue("under the finder cap", placed * 3 < KitScan.MOST_FINDERS)
        var asks = 0
        assertNull(KitScan.decode(pixels, 640, 480) { asks++; false })
        // Every set tried would decode and offer each of the 15 codes; the first sets hold only a few.
        assertTrue("asked $asks times for $placed codes", asks < placed)
    }

    @Test
    fun aFrameWithMoreFindersThanTheCapGetsNoSecondRead() {
        val (pixels, placed) = labels(63, 2)
        assertTrue("over the finder cap", placed * 3 > KitScan.MOST_FINDERS)
        var asks = 0
        assertNull(KitScan.decode(pixels, 640, 480) { asks++; false })
        // Only the usual reader's code is offered: the finder search stops before any set is made.
        assertEquals(1, asks)
    }
}

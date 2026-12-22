package com.hushos.app.data.account

import com.hushos.core.recoveryPhraseRead

/*
 * Reading a recovery kit back, as the web's apps/web/src/lib/account/recovery-kit.ts does: a kit
 * file this app or the web saved (the phrase is on the line after "The same phrase on one
 * line"), or a scanned code holding the kit's text or just the 24 words. Anything that
 * isn't one is refused before a word of it is used.
 */
object RecoveryKitText {
    const val WORDS = 24

    /* The words someone typed or pasted: lower case, any spacing, nothing empty. */
    fun wordsOf(text: String): List<String> = text.trim().lowercase().split(Regex("\\s+")).filter { it.isNotEmpty() }

    private fun valid(words: List<String>) = words.size == WORDS && words.all { it.matches(Regex("^[a-z]+$")) }

    /* The phrase from a kit file: refused unless it starts as a kit does and the phrase line holds 24 plain words. */
    fun phraseFromKit(text: String): List<String>? {
        if (!text.trimStart().startsWith("HushOS recovery kit")) return null
        val lines = text.split(Regex("\\r?\\n"))
        val at = lines.indexOfFirst { it.startsWith("The same phrase on one line") }
        val words = if (at >= 0) lines.getOrNull(at + 1)?.let(::wordsOf).orEmpty() else emptyList()
        return words.takeIf(::valid)
    }

    /* What a scanned code holds: the kit's text, or the 24 words on their own. */
    fun phraseFromScan(text: String): List<String>? = phraseFromKit(text) ?: wordsOf(text).takeIf(::valid)

    /* Words that start with what is being typed, for completion; `wordlist` is BIP-39 English. */
    fun complete(prefix: String, wordlist: List<String>, limit: Int = 4): List<String> {
        val start = prefix.trim().lowercase()
        if (start.isEmpty()) return emptyList()
        return wordlist.filter { it.startsWith(start) }.take(limit)
    }
}

/*
 * The 24 words as someone types them, read by the core's own list (`recovery_phrase_read`), and what to say about
 * them, in the iPhone's words (HushOSKit TypedPhrase). Read on this phone; never sent, logged or saved.
 */
class TypedPhrase(private val text: String) {
    private val reading = recoveryPhraseRead(text)

    /* How many recovery words there are so far: a misspelt one isn't one. */
    val known: Int get() = reading.words.count { it.known }

    /* Whether these are 24 recovery words in an order that can be a phrase: only then are they called right. */
    val valid: Boolean get() = reading.valid

    /* The words alone, for the reset: the kit's numbers and stray commas left out. */
    val words: List<String> get() = reading.words.map { text.substring(it.start.toInt(), it.end.toInt()) }

    /* Whether the word at `cursor` may be the start of a longer one: no verdict on it yet. */
    private fun unfinished(index: Int, cursor: Int?): Boolean =
        cursor != null && reading.words[index].let { it.begins && cursor in it.start.toInt()..it.end.toInt() }

    private fun wrongAt(cursor: Int?): List<Int> = reading.words.indices.filter { !reading.words[it].known && !unfinished(it, cursor) }

    /* Where the words that aren't recovery words are. `cursor`: where someone is typing, null when nobody is. */
    fun wrong(cursor: Int?): List<IntRange> = wrongAt(cursor).map { reading.words[it].start.toInt() until reading.words[it].end.toInt() }

    /* What is wrong already, while typing; null when nothing is. */
    fun problem(cursor: Int?): String? {
        val wrong = wrongAt(cursor)
        return when {
            wrong.size == 1 -> "Word ${wrong[0] + 1}, “${short(words[wrong[0]])}”, isn’t a recovery word."
            wrong.size > 1 -> "Words ${numbers(wrong.map { it + 1 })} aren’t recovery words."
            reading.words.size > RecoveryKitText.WORDS -> TOO_MANY
            reading.words.size < RecoveryKitText.WORDS || valid || reading.words.indices.any { unfinished(it, cursor) } -> null
            else -> MIXED_UP
        }
    }

    /* Why these can't be used, once Reset password is pressed; null when they can. */
    fun refusal(): String? {
        val missing = RecoveryKitText.WORDS - reading.words.size
        return problem(null) ?: if (missing > 0) "$missing ${if (missing == 1) "word" else "words"} missing." else null
    }

    companion object {
        const val TOO_MANY = "Too many words. A recovery phrase has ${RecoveryKitText.WORDS}."
        const val MIXED_UP = "One word is wrong or out of order. Check them against your kit."

        /* A run of letters someone pasted is not a line of text to fill the screen with. */
        private fun short(word: String) = if (word.length > 20) word.take(20) + "…" else word

        /* "3 and 13", "3, 13 and 20", "1, 2, 3 and 9 more". */
        private fun numbers(wrong: List<Int>): String =
            if (wrong.size <= 4) wrong.dropLast(1).joinToString(", ") + " and " + wrong.last()
            else wrong.take(3).joinToString(", ") + " and ${wrong.size - 3} more"
    }
}

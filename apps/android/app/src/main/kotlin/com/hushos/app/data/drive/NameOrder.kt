package com.hushos.app.data.drive

import android.icu.text.CollationKey
import android.icu.text.Collator
import android.icu.text.RuleBasedCollator
import com.hushos.app.data.vault.Opened
import java.util.Locale

/*
 * The order names are listed in: as the phone's own language sorts them, capitals apart, and numbers by their value ("a2"
 * before "a10"), which is what the web (Intl.Collator, numeric) and iPhone do. Lists are sorted as they are drawn, and one
 * comparison by a collator is slow, so a row's place is worked out once (`Opened.nameKey`) and compared as bytes after that.
 */
object NameOrder {
    /* A name's place under the collator it was made with: another language's says nothing. */
    class Key(val collator: Collator, val key: CollationKey)

    @Volatile private var made: Pair<Locale, Collator>? = null

    /* Frozen: safe to use from every thread at once. */
    private fun collator(): Collator {
        val locale = Locale.getDefault()
        made?.let { if (it.first == locale) return it.second }
        val collator = Collator.getInstance(locale)
        collator.strength = Collator.SECONDARY
        (collator as? RuleBasedCollator)?.numericCollation = true
        return collator.freeze().also { made = locale to it }
    }

    private fun key(item: Opened, collator: Collator): CollationKey =
        (item.nameKey?.takeIf { it.collator === collator } ?: Key(collator, collator.getCollationKey(item.name)).also { item.nameKey = it }).key

    /* A row's place made now rather than at its first sort. */
    fun place(item: Opened) { key(item, collator()) }

    /* Plain names (what is kept on this phone, by its records). */
    val names: Comparator<String> get() = collator().let { c -> Comparator { a, b -> c.compare(a, b) } }

    /* Rows by name; the id keeps two of one name in place. One language for the whole of a sort. */
    val byName: Comparator<Opened> get() = collator().let { c -> Comparator<Opened> { a, b -> key(a, c).compareTo(key(b, c)) }.thenBy { it.id } }

    /* A folder's rows, a search's hits: folders first, then by name. */
    val rows: Comparator<Opened> get() = compareBy<Opened> { !it.isFolder }.then(byName)
}

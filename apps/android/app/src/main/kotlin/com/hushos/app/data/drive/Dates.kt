package com.hushos.app.data.drive

private const val DAY = 86_400_000L

/*
 * A date the server or a file's metadata says, in milliseconds since 1970; null for what is no date. The server's own form is read
 * by hand: a drive is read again at each start, two dates for each item, and `Instant.parse` takes many times as long.
 */
internal fun millisOf(text: String): Long? = serverMillis(text) ?: runCatching { java.time.Instant.parse(text).toEpochMilli() }.getOrNull()

/* `2026-12-24T09:30:00.000Z`, to the letter, of a day there is; null for any other. */
private fun serverMillis(text: String): Long? {
    if (text.length != FORM.length) return null
    for (i in FORM.indices) if (if (FORM[i] == '0') text[i] !in '0'..'9' else text[i] != FORM[i]) return null
    fun number(from: Int, to: Int): Int { var n = 0; for (i in from until to) n = n * 10 + (text[i] - '0'); return n }
    val (hour, minute, second) = Triple(number(11, 13), number(14, 16), number(17, 19))
    if (hour > 23 || minute > 59 || second > 59) return null
    val day = try { java.time.LocalDate.of(number(0, 4), number(5, 7), number(8, 10)) } catch (_: java.time.DateTimeException) { return null }
    return day.toEpochDay() * DAY + hour * 3_600_000L + minute * 60_000L + second * 1_000L + number(20, 23)
}

private const val FORM = "0000-00-00T00:00:00.000Z"

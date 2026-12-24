package com.hushos.app.data.drive

import org.junit.Assert.assertEquals
import org.junit.Test
import java.time.Instant

class DatesTest {
    /*
     * A date is the same moment whichever way it is read: the lists and Recent sort by it. Fails if the short way of reading the
     * server's form is a day or an hour off somewhere, or takes a day there isn't.
     */
    @Test
    fun aDateIsTheMomentItSays() {
        for (text in listOf("2026-12-24T09:30:05.007Z", "2024-02-29T23:59:59.999Z", "2000-02-29T00:00:00.000Z", "1970-01-01T00:00:00.000Z", "1969-12-31T23:59:59.999Z",
            "2026-12-24T09:30:05Z", "2026-12-24T09:30:05.123456Z", "2026-12-24T24:00:00.000Z")) assertEquals(text, Instant.parse(text).toEpochMilli(), millisOf(text))
        for (text in listOf("2026-02-30T09:30:05.007Z", "2026-13-01T09:30:05.007Z", "2026-12-24T09:60:05.007Z", "yesterday", "")) assertEquals(text, null, millisOf(text))
    }
}

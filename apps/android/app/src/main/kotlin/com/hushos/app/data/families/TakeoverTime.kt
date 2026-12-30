package com.hushos.app.data.families

import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

/* When a stand-in can take over, in this phone's own time zone: "27 January" on the family's page, "27 January, 14:05" in a notice. */
object TakeoverTime {
    private val DAY = DateTimeFormatter.ofPattern("d MMMM", Locale.UK)
    private val MOMENT = DateTimeFormatter.ofPattern("d MMMM, HH:mm", Locale.UK)

    fun day(at: Long, zone: ZoneId = ZoneId.systemDefault()): String = DAY.format(Instant.ofEpochMilli(at).atZone(zone))
    fun moment(at: Long, zone: ZoneId = ZoneId.systemDefault()): String = MOMENT.format(Instant.ofEpochMilli(at).atZone(zone))
}

/* A notice about a family's take-over arrived while the app runs: the lists it read before say nothing of it (Here.news). */
object TakeoverPushes {
    private val news = kotlinx.coroutines.flow.MutableSharedFlow<String>(extraBufferCapacity = 8)
    val arrivals: kotlinx.coroutines.flow.SharedFlow<String> get() = news
    fun arrived(groupId: String) { news.tryEmit(groupId) }
}

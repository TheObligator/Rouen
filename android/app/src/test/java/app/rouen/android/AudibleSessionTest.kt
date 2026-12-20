package app.rouen.android

import org.junit.Assert.*
import org.junit.Test

class AudibleSessionTest {
    private val song = LastTrack("Song", "Artist", "Album", 200000, 8000, occurrence = "1")
    @Test fun resumedStreamAndLateServerClock() {
        val a = AudibleSession()
        a.worker = "first"
        a.open(8, 0)
        a.label(song, 0, 10)
        assertEquals(119157L, a.label(song.copy(position = 123000), 111157, 120000).position)
        assertNull(a.rendered(111157, 119999))
        a.worker = "second"
        assertNull(a.rendered(111157, 120001))
        a.open(8, 110000)
        assertNull(a.rendered(1, 120002))
        assertEquals(110001L, a.stream(1))
    }
    @Test fun handoffOffsetsAndRepeat() {
        for (offset in listOf(-1200L, 1200L)) {
            val a = AudibleSession()
            a.open(9, 300)
            a.label(song, 2000 + offset, 5, true)
            assertEquals(9000L, a.rendered(3000 + offset, 6)!!.position)
            assertEquals(0L, a.label(song.copy(position = 0, occurrence = "2"), 9000, 10).position)
            assertEquals(15L, a.rendered(9015, 11)!!.position)
            a.select(AudibleSession.Source.LOCAL)
            assertNull(a.rendered(9016, 12))
        }
    }
    @Test fun startupAndUserPausesDoNotCountAsStalls() {
        val a = AudibleSession()
        val events = mutableListOf<String>()
        listOf("buffering","playing","buffering","buffering","playing","paused","buffering").forEachIndexed { i, s ->
            a.health(s, 4000, i * 100L) { events.add(it) }
        }
        assertEquals(listOf("Rebuffer 200 ms, ended playing","Minimum playing reserve 4000 ms"), events)
    }
}

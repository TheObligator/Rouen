package app.rouen.android

import org.junit.Assert.assertEquals
import org.junit.Test

class SongCreditTest {
    @Test fun carDisplayLine() {
        assertEquals("Bon Iver · Bon Iver, Bon Iver", songLine("Bon Iver", "Bon Iver, Bon Iver"))
        assertEquals("Artist", songLine("Artist", " "))
        assertEquals("Album", songLine("", "Album"))
        assertEquals("Artist", songLine("Artist", "Artist"))
        assertEquals(null, songLine("", ""))
    }
}

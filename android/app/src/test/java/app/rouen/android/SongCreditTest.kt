package app.rouen.android

import org.junit.Assert.assertEquals
import org.junit.Test

class SongCreditTest {
    @Test fun shortNamesPreferTheBoundaryBetweenCredits() {
        assertEquals("Miles\u00a0Davis\u00a0· Kind\u00a0of\u00a0Blue", songLine("Miles Davis", "Kind of Blue"))
    }

    @Test fun longCreditsAllowWholeWordsToMoveOnEitherSide() {
        assertEquals("The Rolling Stones\u00a0· Let It Bleed (Deluxe Edition)",
            songLine("The\tRolling\u00a0Stones", "Let It Bleed\n(Deluxe Edition)"))
    }

    @Test fun punctuationInsideNamesAndSingleLineFallback() {
        assertEquals("AC/\u2060DC\u00a0· In\u00a0Utero", songLine("AC/DC", "In Utero"))
        assertEquals("Jay-\u2060Z\u00a0· 4:44", songLine("Jay-Z", "4:44"))
        assertEquals("Sigur\u00a0Rós", songLine(" Sigur Rós ", "Sigur\nRós"))
        assertEquals("東京事変", songLine("東京事変", ""))
    }

    @Test fun carDisplayLine() {
        assertEquals("Bon\u00a0Iver\u00a0· Bon Iver, Bon Iver", songLine("Bon Iver", "Bon Iver, Bon Iver"))
        assertEquals("Artist", songLine("Artist", " "))
        assertEquals("Album", songLine("", "Album"))
        assertEquals("Artist", songLine("Artist", "Artist"))
        assertEquals(null, songLine("", ""))
    }
}

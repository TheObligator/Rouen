package app.rouen.android

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class GoingBackTest {
    private fun now(state: String = "loading", seek: Any? = JSONObject.NULL, title: Any? = "Guitarmass") = JSONObject()
        .put("state", state).put("title", title).put("artist", "Band").put("album", "Album").put("length", 398)
        .put("seek", seek).put("image_key", "art").put("queue_item_id", "41")

    @Test fun aSongRoonStartsAgainIsPlayedFromItsBeginning() {
        val landing = GoingBack.landing(now())!!
        assertEquals(LastTrack("Guitarmass", "Band", "Album", 398000, 0, "art", "41"), landing.track)
        assertEquals(0L, landing.now.progress.positionMs)
        assertNotNull(GoingBack.landing(now("playing", 1)))
    }

    @Test fun nothingSoundsForAPausedZoneAnUnnamedSongOrOneAlreadyUnderWay() {
        assertNull(GoingBack.landing(now("paused", 0)))
        assertNull(GoingBack.landing(now("stopped")))
        assertNull(GoingBack.landing(now(title = JSONObject.NULL)))
        assertNull(GoingBack.landing(now("playing", 119)))
    }

    @Test fun theSongIsHeldOnceForTheStopThatFollowsAndDroppedByANewStream() {
        val back = GoingBack()
        val landing = GoingBack.landing(now())!!
        back.hold(landing, 100)
        assertSame(landing, back.take(500))
        assertNull(back.take(501))
        back.hold(landing, 1000)
        assertNull("a stop from something later", back.take(4000))
        back.hold(landing, 5000)
        back.clear()
        assertNull(back.take(5001))
    }

    @Test fun aSongWaitingForTheStopIsForgottenByTheNextPressOrAPause() {
        // The owner's phone, 2026-12-29: pressed again at 334 ms, and the old stream stopped at 440 ms.
        val back = GoingBack()
        val landing = GoingBack.landing(now())!!
        back.hold(landing, 194)
        back.drop()
        assertNull(back.take(440))
        // What Roon chose before stays known: its copy may be the one playing.
        back.starts(landing)
        back.drop()
        assertTrue(back.chosen(landing.track))
    }

    @Test fun aRefusedSecondPressLeavesTheSongTheFirstOneLandedOn() {
        // A zone that hangs on the first Previous refuses the second: the phone still has a song to play.
        val back = GoingBack()
        val landing = GoingBack.landing(now())!!
        back.landed(landing, 400)
        back.drop()
        assertSame(landing, back.refused(3700))
        assertNull("once", back.refused(3800))
        back.landed(landing, 400)
        assertNull("too long ago", back.refused(20000))
        for (end in listOf<(GoingBack) -> Unit>({ it.cancel() }, { it.clear() }, { it.starts(landing) })) {
            back.landed(landing, 400)
            end(back)
            assertNull(back.refused(500))
        }
    }

    @Test fun onlyTheSongRoonChoseCanGoOnWithoutRoon() {
        val back = GoingBack()
        val landing = GoingBack.landing(now())!!
        assertFalse(back.chosen(landing.track))
        back.starts(landing)
        assertTrue(back.chosen(landing.track.copy(position = 30000)))
        assertFalse(back.chosen(landing.track.copy(title = "Other")))
        assertFalse(back.chosen(null))
        back.clear()
        assertFalse(back.chosen(landing.track))
    }
}

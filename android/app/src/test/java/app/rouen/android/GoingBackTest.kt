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

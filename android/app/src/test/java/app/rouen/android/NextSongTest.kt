package app.rouen.android

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class NextSongTest {
    private val next = NextSong()
    private val one = LastTrack("One", "Artist", "Album", 180000, 170000)
    private val two = LastTrack("Two", "Artist", "Album", 230000, 0)
    private fun report(position: Long = 170000, session: Int = 25, state: String = "playing") =
        JSONObject().put("session", session).put("state", state).put("position", position)
    private fun info(session: Int = 25, start: Long = 180025) =
        JSONObject().put("session", session).put("boundary", 180025).put("start", start)
    @Test fun earlyRoonTitleUsesTheDecodedEndEvenWithAStaleTrackClock() {
        val tail = one.copy(position = 180000)
        val announced = two.copy(position = 13000)
        assertTrue(next.defer(25, tail, announced, 0, 890738))
        assertFalse(next.report(report(877738), 0))
        assertFalse(next.report(report(877738, state = "buffering"), 16000))
        assertTrue(next.defer(25, tail, announced, 17000))
        assertFalse(next.report(report(890737), 29000))
        assertNull(next.bufferedNext(25, 0, 890737, 950000))
        assertTrue(next.report(report(890774), 29037))
        assertEquals(36L, next.elapsed(890774))
    }

    @Test fun nearEndDoesNotHoldTheTitleForFiveSeconds() {
        assertTrue(next.defer(25, one.copy(position = 179700), two, 100))
        assertFalse(next.report(report(179700), 100))
        assertFalse(next.report(report(179700, state = "paused"), 7100))
        assertTrue(next.report(report(180000), 7400))
    }

    @Test fun delayedDecoderInformationStillAppliesWhileOldSongIsAudible() {
        val request = arm()
        assertFalse(next.report(report(175000), 5100))
        assertNotNull(next.accept(request, info(), 0, 5200))
        assertTrue(next.report(report(180025), 10125))
    }

    private fun arm(): Long {
        assertTrue(next.defer(25, one, two, 100))
        val body = report()
        assertFalse(next.report(body, 100))
        assertTrue(body.getBoolean("cache_next"))
        return body.getLong("cache_request")
    }

    @Test fun continuousAudioUsesStreamOriginAndHoldsOldSongUntilItsLastSample() {
        val token = arm()
        val again = report()
        next.report(again, 200)
        assertFalse(again.has("cache_next"))
        assertEquals(NextSong.Entry(two, "25", 120025), next.accept(token, info(), 60000, 400))
        assertTrue(next.defer(25, one, two, 7300))
        assertFalse(next.report(report(180024), 9300))
        assertTrue(next.report(report(180025), 9301))
        assertFalse(next.report(report(180026), 9302))
        assertNull(next.accept(token, info(), 60000, 9303))
        assertFalse(next.defer(25, one, two, 9304))
    }

    @Test fun nextUsesOnlyConfirmedBufferedAudioFromThisSession() {
        val token = arm()
        assertNull(next.bufferedNext(25, 60000, 110000, 150000))
        next.accept(token, info(), 60000, 200)
        assertNull(next.bufferedNext(26, 60000, 110000, 150000))
        assertNull(next.bufferedNext(25, 60000, 110000, 120000))
        assertEquals(120025L, next.bufferedNext(25, 60000, 110000, 150000))
        assertFalse(next.takeCrossing(25, 180024))
        assertFalse(next.takeCrossing(26, 180025))
        assertTrue(next.takeCrossing(25, 180025))
        assertFalse(next.takeCrossing(25, 180026))
        assertNull(next.bufferedNext(25, 60000, 120025, 150000))
        assertFalse(next.preloadedNext(25, 26))
        next.clear()
        assertNull(next.bufferedNext(25, 60000, 110000, 150000))
    }

    @Test fun aLongPauseDoesNotAdvanceTheCurrentSong() {
        val token = arm()
        assertNotNull(next.accept(token, info(), 0, 200))
        assertFalse(next.report(report(state = "paused"), 90000))
        assertTrue(next.defer(25, one, two, 91000))
        val resumed = report()
        assertFalse(next.report(resumed, 92000))
        assertFalse(resumed.has("cache_next"))
        assertTrue(next.report(report(180025), 102000))
    }

    @Test fun titleAfterTheItemChangedIsNeverHeldAgainstTheOldSong() {
        arm()
        next.itemChanged(26)
        assertFalse(next.defer(26, one, one, 100))
        assertFalse(next.defer(26, one, two, 200))
        assertFalse(next.waiting)
        assertTrue(next.defer(26, two.copy(position = 221000), one.copy(position = 0), 210000))
    }

    @Test fun timingAloneCanChangeDisplayButCannotWriteTheCache() {
        val token = arm()
        assertNull(next.accept(token, info().put("timingOnly", true), 0, 200))
        assertNull(next.snapshot(500))
        assertNull(next.bufferedNext(25, 0, 170000, 178000))
        assertFalse(next.report(report(180024), 9500))
        assertTrue(next.report(report(180025), 9501))
    }

    @Test fun aQueuedItemUsesItsOwnDecoderAndRechecksTheSnapshot() {
        val token = arm()
        val item = next.accept(token, info(26, 0), 0, 200)
        assertNotNull(item)
        assertNull(next.snapshot(201))
        assertEquals(item, next.snapshot(2200))
        assertFalse(next.report(report(180025), 10200))
        assertFalse(next.entering(25))
        assertTrue(next.entering(26))
        assertFalse(next.entering(27))
        next.clear()
        assertNull(next.snapshot(15000))
    }

    @Test fun separatePreloadStartsAtZeroAndInvalidOffsetsAreRejected() {
        val token = arm()
        assertNull(next.accept(token, info(26), 60000, 200))
        assertNull(next.accept(token, info(25, 0), 60000, 200))
        assertNull(next.accept(token, info(), 180025, 200))
        assertEquals(NextSong.Entry(two, "26", 0), next.accept(token, info(26, 0), 60000, 250))
        assertFalse(next.preloadedNext(25, 27))
        assertTrue(next.preloadedNext(25, 26))
        assertNull(next.bufferedNext(25, 60000, 110000, 150000))
    }

    @Test fun staleOrReorderedResponsesCannotWriteTheNextSlot() {
        val token = arm()
        assertTrue(next.defer(25, one, two.copy(album = "Another album"), 300))
        assertNull(next.accept(token, info(), 0, 301))
        next.clear()
        val second = arm()
        next.clear()
        assertNull(next.accept(second, info(), 0, 302))
        val third = arm()
        assertFalse(next.defer(25, one, one, 310))
        assertNull(next.accept(third, info(), 0, 311))
    }

    @Test fun noSpeculationOnSeekOrWrongSessionAndNoIndefiniteWaitForOlderServers() {
        assertFalse(next.defer(25, one.copy(position = 0), two, 0))
        assertFalse(next.defer(25, one, two.copy(position = 10000), 0))
        assertFalse(next.defer(25, one, two.copy(album = ""), 0))
        val token = arm()
        for (body in listOf(report(session = 26), report(state = "paused"))) {
            assertFalse(next.report(body, 3000))
            assertFalse(body.has("cache_next"))
        }
        assertTrue(next.report(report(180000), 5100))
        assertNull(next.accept(token, info(), 0, 5101))
        assertFalse(next.defer(25, one, two, 5102))
    }
}

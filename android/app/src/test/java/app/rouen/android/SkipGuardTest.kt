package app.rouen.android

import org.junit.Assert.*
import org.junit.Test

class SkipGuardTest {
    @Test fun earlyTitleAndReopeningSameSongAreNotConfirmedNext() {
        val pending = guard.begin("next", "a", 25, 0)
        assertNull(guard.playing("b", 25))
        assertNull(guard.playing("a", 26))
        assertSame(pending, guard.playing("b", 26))
    }

    @Test fun previousDuringBufferingRequiresAnAcceptedSameTrackRestart() {
        val first = guard.begin("previous", "b", 1, 0)!!
        assertNull(guard.begin("previous", "b", 2, 500))
        first.accepted = true
        assertNull(guard.begin("previous", "b", 1, 820))
        assertNull(guard.begin("previous", "a", 2, 850))
        assertNull(guard.begin("previous", null, 2, 900))
        assertNotNull(guard.begin("previous", "b", 2, 945))
        assertTrue(first.cancelled)
        assertNull(guard.begin("previous", "b", 2, 1000))
    }

    private val guard = SkipGuard()

    @Test fun repeatedTapWhileWaitingDoesNotSkipTheFollowingSong() {
        val first = guard.begin("next", "a", 25, 0)!!
        first.accepted = true
        assertNull(guard.playing("a", 25))
        assertNull(guard.begin("next", "b", 26, 23400))
        assertSame(first, guard.playing("b", 26))
        assertNotNull(guard.begin("next", "b", 26, 23401))
    }

    @Test fun unknownReplyHasBoundedWaitAndRetryGetsANewOperation() {
        val old = guard.begin("next", "a", 1, 0)!!
        assertNull(guard.begin("next", "a", 1, 8000))
        val retry = guard.begin("next", "a", 1, 12000)!!
        assertNotEquals(old.operation, retry.operation)
        assertTrue(old.cancelled)
    }

    @Test fun continuousStreamAndRestartingTheSameSong() {
        val next = guard.begin("next", "a", 1, 0)
        assertNull(guard.playing(null, 1))
        assertSame(next, guard.playing("b", 1, crossedBoundary = true))
        val previous = guard.begin("previous", "b", 1, 200)
        assertSame(previous, guard.playing("b", 2))
        val local = guard.begin("next", null, 2, 300)
        assertSame(local, guard.playing(null, 2, crossedBoundary = true))
    }

    @Test fun rejectionDirectionChangeAndExpiryCannotReleaseANewerRequest() {
        val first = guard.begin("next", "a", 1, 0)!!
        assertTrue(first.sendable(100))
        assertFalse(first.sendable(3000))
        val other = guard.begin("previous", "a", 1, 200)!!
        assertFalse(first.sendable(201))
        guard.clear(first)
        assertNull(guard.begin("previous", "a", 1, 201))
        guard.clear(other)
        assertNotNull(guard.begin("previous", "a", 1, 202))
        assertNotNull(guard.begin("previous", "a", 1, 30202))
    }

    private fun landedOn(track: String) = org.json.JSONObject().put("controls", org.json.JSONObject().put("track", track))

    @Test fun aSecondPreviousPressedBeforeTheAnswerGoesBackOneMoreOnceRoonShowsTheFirst() {
        // The owner's phone, 2026-12-29: pressed twice 334 ms apart, and the second was dropped.
        val first = guard.begin("previous", "b", 78, 0)!!
        assertNull(guard.begin("previous", "b", 78, 334))
        assertNull("not before Roon answers", guard.next(first, 78, 340))
        first.land(landedOn("b"))
        val second = guard.next(first, 78, 400)!!
        assertEquals("b", second.track)
        assertTrue(first.cancelled)
        assertNull("two presses are two steps", guard.next(second, 78, 500))
        second.land(landedOn("a"))
        assertNull(guard.next(second, 78, 600))
    }

    @Test fun eachPreviousIsAskedOfTheSongTheLastOneLandedOn() {
        val first = guard.begin("previous", "c", 1, 0)!!
        repeat(2) { assertNull(guard.begin("previous", "c", 1, 100)) }
        first.land(landedOn("b"))
        val second = guard.next(first, 1, 300)!!
        assertEquals("b", second.track)
        second.land(landedOn("a"))
        assertEquals("a", guard.next(second, 1, 600)!!.track)
        // Answered already: the next press goes at once, without waiting for a stream.
        val other = SkipGuard()
        other.begin("previous", "c", 1, 0)!!.land(landedOn("c"))
        assertEquals("c", other.begin("previous", "c", 1, 700)!!.track)
    }

    @Test fun aWaitingPreviousOutlivesTheNewStreamThatStartsBeforeRoonsAnswer() {
        val first = guard.begin("previous", "b", 5, 0)!!
        assertNull(guard.begin("previous", "b", 5, 334))
        assertNull("the second press is still owed", guard.playing("b", 6))
        assertFalse(first.cancelled)
        first.land(landedOn("b"))
        assertEquals("b", guard.next(first, 6, 900)!!.track)
    }

    @Test fun aPreviousRoonAnsweredButNeverOpenedDoesNotLockTheButton() {
        guard.begin("previous", "b", 5, 0)!!.land(landedOn("b"))
        assertEquals("b", guard.begin("previous", "b", null, 9000)!!.track)
    }

    @Test fun aWaitingPreviousIsDroppedWhenTheFirstFailsComesLateOrIsReplaced() {
        val refused = guard.begin("previous", "b", 1, 0)!!
        assertNull(guard.begin("previous", "b", 1, 300))
        guard.clear(refused)
        assertNull(guard.next(refused, 1, 400))
        val late = guard.begin("previous", "b", 1, 1000)!!
        assertNull(guard.begin("previous", "b", 1, 1300))
        late.land(landedOn("b"))
        assertNull(guard.next(late, 1, 6000))
        val stopped = SkipGuard()
        val first = stopped.begin("previous", "b", 1, 0)!!
        assertNull(stopped.begin("previous", "b", 1, 300))
        stopped.begin("next", "b", 1, 400)
        first.land(landedOn("b"))
        assertNull(stopped.next(first, 1, 500))
    }
}

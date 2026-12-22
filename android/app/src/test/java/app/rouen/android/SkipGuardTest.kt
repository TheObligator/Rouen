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
}

package app.rouen.android

import org.junit.Assert.*
import org.junit.Test

class CachePlaybackTest {
    @Test fun onlyBridgeReportedEmptyStreamsWhileCacheIsAudible() {
        assertTrue(CachePlayback.bridgeStop(true, false, true))
        assertFalse(CachePlayback.bridgeStop(false, false, true))
        assertFalse(CachePlayback.bridgeStop(true, true, true))
        assertFalse(CachePlayback.bridgeStop(true, false, false))
    }

    @Test fun lostPlayRequiresSameIdleQueueAndOnlyRetriesOnce() {
        val retry = CachedPlayRetry()
        val song = LastTrack("Sky", "Artist", "Album", 191000, 39293, occurrence = "1")
        retry.arm(song, 0)
        assertTrue(retry.take(4200, song))
        assertFalse(retry.take(4300, song))
        for (other in listOf(null, song.copy(occurrence = "2"), song.copy(position = 0))) {
            retry.arm(song, 0)
            assertFalse(retry.take(4200, other))
        }
        retry.arm(song, 0)
        assertFalse(retry.take(15000, song))
        retry.arm(song, 0)
        retry.cancel()
        assertFalse(retry.take(4200, song))
    }

    @Test fun focusLossAcrossDeadlineWithoutWorkerStop() {
        val retry = CachedPlayRetry()
        val song = LastTrack("Sky", "Artist", "Album", 369000, 71864, occurrence = "1")
        retry.arm(song, 0)
        assertTrue(retry.deferCheck(true, 5000))
        assertFalse(retry.deferCheck(false, 9191))
        assertTrue(retry.needsCheck(9191))
        assertTrue(retry.take(9400, song))
        assertFalse(retry.take(9500, song))
        retry.arm(song, 0)
        retry.cancel()
        assertFalse(retry.deferCheck(true, 5000))
        assertFalse(retry.take(9400, song))
    }

    @Test fun suspendedResumeSurvivesTwoFlushesUntilVerifiedOnce() {
        val retry = CachedPlayRetry()
        val song = LastTrack("Sky", "Artist", "Album", 306000, 109000, occurrence = "1")
        retry.arm(song, 0)
        assertTrue(retry.needsCheck(2000))
        retry.workerStop(true, 2537, 5000)
        retry.workerStop(true, 3907, 5000)
        assertTrue(retry.needsCheck(5100))
        assertTrue(retry.take(5200, song))
        assertFalse(retry.needsCheck(5300))
        assertFalse(retry.take(5300, song))
        for ((audible, at) in listOf(false to 2500L, true to 5000L)) {
            retry.arm(song, 0)
            retry.workerStop(audible, at, 5000)
            assertFalse(retry.needsCheck(5100))
            assertFalse(retry.take(5200, song))
        }
    }

    @Test fun oldStreamStopOnlySparesPendingPreviewBeforeDeadline() {
        assertTrue(CachePlayback.pendingJoin(true, 800, 15000))
        assertFalse(CachePlayback.pendingJoin(false, 800, 15000))
        assertFalse(CachePlayback.pendingJoin(true, 15000, 15000))
        assertFalse(CachePlayback.pendingJoin(true, 800, 0))
    }

    @Test fun movingStartupClockDoesNotInterruptCachedAudio() {
        assertTrue(CachePlayback.awaitingSeek(112955, 0, 0))
        assertTrue(CachePlayback.awaitingSeek(112955, 4200, 3900))
        assertTrue(CachePlayback.awaitingSeek(112955, 7000, 8000))
        assertFalse(CachePlayback.awaitingSeek(112955, 112000, 4100))
        assertFalse(CachePlayback.awaitingSeek(112955, 58000, 4100))
        assertFalse(CachePlayback.awaitingSeek(0, 0, 0))
    }

    @Test fun exhaustedClipContinuesFromHeardPositionWithinStream() {
        assertEquals(132927L, CachePlayback.restoreOffset(112955, 19972, 0, 0))
        assertEquals(19972L, CachePlayback.restoreOffset(112955, 19972, 112955, 0))
        assertEquals(500L, CachePlayback.restoreOffset(112955, 0, 113000, 500))
    }

    @Test fun completedLookupCannotOverridePauseTrackChangeSeekOrRecovery() {
        assertTrue(CachePlayback.stillStalled(true,true,true,0,500))
        assertFalse(CachePlayback.stillStalled(false,true,true,0,0))
        assertFalse(CachePlayback.stillStalled(true,false,true,0,0))
        assertFalse(CachePlayback.stillStalled(true,true,false,0,0))
        assertFalse(CachePlayback.stillStalled(true,true,true,300,300))
        assertFalse(CachePlayback.stillStalled(true,true,true,0,-3000))
    }

    @Test fun deadlinesOnlyCancelSilentRequests() {
        for (deadline in listOf(5000L, 12000L, 20000L)) {
            assertFalse(CachePlayback.expire(deadline + 1, deadline, true))
            assertTrue(CachePlayback.expire(deadline + 1, deadline, false))
            assertFalse(CachePlayback.expire(deadline - 1, deadline, false))
        }
    }

    @Test fun completeTrackStaysLocalUntilTheBoundary() {
        assertTrue(CachePlayback.keepLocal(180000, 180000, true, true))
        assertTrue(CachePlayback.keepLocal(12000, 11980, true, true))
        assertTrue(CachePlayback.keepLocal(250, 250, true, true))
        assertFalse(CachePlayback.keepLocal(0, 0, true, true))
        assertFalse(CachePlayback.keepLocal(180000, 12000, true, true))
    }

    @Test fun aSlowDecoderOrMissingSampleDoesNotInterruptPlayableCache() {
        assertTrue(CachePlayback.keepLocal(180000, 12000, true, false))
        assertTrue(CachePlayback.keepLocal(180000, 12000, false, true))
        assertFalse(CachePlayback.keepLocal(180000, 0, true, false))
    }

    @Test fun aLaterStopOfTheSameSkipLeavesTheSongPreviousChosePlaying() {
        // Roon sends two to four stops for one skip, and can open the stream seconds later.
        val until = 10_000L   // the copy started at 0, between two of them
        assertFalse(CachePlayback.holdChosen(chosen = true, audible = true, now = 400, until = until))
        assertFalse(CachePlayback.holdChosen(chosen = true, audible = true, now = 3_500, until = until))
        // Long after, a stop is either Roon opening the song at last, or meant.
        assertTrue(CachePlayback.holdChosen(chosen = true, audible = true, now = 30_000, until = 0))
        assertFalse(CachePlayback.holdChosen(chosen = false, audible = true, now = 30_000, until = 0))
        assertFalse(CachePlayback.holdChosen(chosen = true, audible = false, now = 30_000, until = 0))
    }
}

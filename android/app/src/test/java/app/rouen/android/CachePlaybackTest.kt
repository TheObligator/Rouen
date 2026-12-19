package app.rouen.android

import org.junit.Assert.*
import org.junit.Test

class CachePlaybackTest {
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
}

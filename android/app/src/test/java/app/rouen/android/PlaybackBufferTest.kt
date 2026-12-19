package app.rouen.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PlaybackBufferTest {
    @Test fun quietLiveEdgeIsNormalUntilPlaybackIsAtRisk() {
        assertFalse(PlaybackBuffer.starving(true, false, 11_000))
        assertFalse(PlaybackBuffer.starving(true, false, 3_000))
        assertTrue(PlaybackBuffer.starving(true, false, 2_999))
        assertTrue(PlaybackBuffer.starving(true, true, 6_000))
        assertFalse(PlaybackBuffer.starving(false, true, 0))
    }

    @Test fun chooseThresholdAtPlaybackTimeEvenIfTheRouteChanged() {
        var home = false
        val buffer = PlaybackBuffer { home }
        assertEquals(2_000, buffer.requiredMs(false))
        assertEquals(3_000, buffer.requiredMs(true))
        home = true
        assertEquals(750, buffer.requiredMs(false))
        assertEquals(1_500, buffer.requiredMs(true))
        home = false
        assertEquals(3_000, buffer.requiredMs(true))
    }
}

package app.rouen.android

import kotlin.random.Random
import org.junit.Assert.*
import org.junit.Test

class PcmJoinTest {
    @Test fun exactFrameDespiteNonPacketOffsetAndGainChange() {
        for (rate in listOf(44100, 48000, 96000)) {
            val rng = Random(rate)
            val signal = FloatArray(rate * 3) { rng.nextFloat() - .5f }
            val at = rate + 317
            val tail = signal.copyOfRange(at - rate / 4, at)
            val incoming = FloatArray(signal.size) { signal[it] * .7f + rng.nextFloat() * .0003f }
            assertEquals(at, PcmJoin.cut(tail, incoming, rate))
            val cut = PcmJoin.cut(tail, signal, rate)!!
            assertArrayEquals(signal, signal.copyOf(at) + signal.copyOfRange(cut, signal.size), 0f)
        }
    }

    @Test fun aRepeatedBeatSilenceOrDifferentRecordingCannotAuthorizeACut() {
        val rng = Random(99)
        val bar = FloatArray(24000) { rng.nextFloat() - .5f }
        val tail = bar.copyOfRange(0, 12000)
        assertNull(PcmJoin.cut(tail, bar + bar, 48000))
        assertNull(PcmJoin.cut(FloatArray(12000), FloatArray(48000), 48000))
        assertNull(PcmJoin.cut(tail, bar.reversedArray(), 48000))
    }

    @Test fun prepareBeforePlaybackRunsDryAndKeepRetryingTheStagedSession() {
        assertTrue(CoverPolicy.prepare(true, true, 2900, false))
        assertFalse(CoverPolicy.prepare(false, true, 1000, true))
        assertFalse(CoverPolicy.prepare(true, true, 10000, false))
        assertFalse(CoverPolicy.prepare(true, false, 1200, false))
        assertTrue(CoverPolicy.prepare(true, false, 0, true))
        assertEquals("49", CoverPolicy.retry(null, true, 49))
        assertNull(CoverPolicy.retry(null, false, 49))
        assertEquals("50", CoverPolicy.retry(50, true, 49))
    }
}

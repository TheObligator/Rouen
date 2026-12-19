package app.rouen.android

import kotlin.random.Random
import org.junit.Assert.*
import org.junit.Test

class ResumeAlignmentTest {
    private val clip = Random(25).let { r -> ShortArray(26000) { r.nextInt(-8000, 8000).toShort() } }

    @Test fun resumeAheadOfPhoneWaitsUntilTheSameMusicIsAudible() {
        // Session 24 paused at 526.239, session 25 starts at 542.220 in the same audio.
        val clipStart = 522200
        val start = 526239 - clipStart
        val liveAt = 542220 - clipStart
        val live = ShortArray(1000) { (clip[liveAt + it] * 0.85 + it % 19).toInt().toShort() }
        val origin = ResumeAlignment.origin(clip, live, start.toLong())!!
        assertEquals(-15981L, origin)
        assertTrue(ResumeAlignment.timeout(origin) > -origin)
        assertEquals(12000L, ResumeAlignment.timeout(0L))
        assertNull(ResumeAlignment.target(7589, origin))
        assertNull(ResumeAlignment.target(12000, origin))
        assertEquals(0L, ResumeAlignment.target(15981, origin))
        assertEquals(350L, ResumeAlignment.target(16331, origin))
    }

    @Test fun aLiveStartBeforeThePauseUsesThePreRoll() {
        val origin = ResumeAlignment.origin(clip, clip.copyOfRange(2600, 3600), 4000)!!
        assertEquals(1400L, origin)
        assertEquals(2500L, ResumeAlignment.target(1100, origin))
    }

    @Test fun ignoreSilenceRepetitionDifferentAudioAndIncompleteSamples() {
        assertNull(ResumeAlignment.origin(clip, ShortArray(1000), 4000))
        val phrase = clip.copyOfRange(4000, 5000)
        assertNull(ResumeAlignment.origin(clip + phrase, phrase, 4000))
        assertNull(ResumeAlignment.origin(clip, phrase.reversedArray(), 4000))
        assertNull(ResumeAlignment.origin(clip, phrase.copyOf(300), 4000))
    }
}

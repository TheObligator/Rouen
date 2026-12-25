package app.rouen.android

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class FocusInterruptionTest {
    private val focus = FocusInterruption<Any>()
    private val player = Any()

    @Test fun overlappingInterruptionsResumeOnce() {
        assertTrue(focus.begin(player, 2, true))
        assertFalse(focus.begin(player, 2, false))
        assertTrue(focus.matches(player, 2))
        assertTrue(focus.consume(player, 2))
        assertFalse(focus.consume(player, 2))
    }

    @Test fun alreadyPausedOrCancelledStaysPaused() {
        assertFalse(focus.begin(player, 2, false))
        assertFalse(focus.consume(player, 2))
        focus.begin(player, 2, true)
        focus.clear()
        assertFalse(focus.consume(player, 2))
    }

    @Test fun changedDecoderOrQueueItemCannotResume() {
        focus.begin(player, 2, true)
        assertFalse(focus.consume(Any(), 2))
        focus.begin(player, 2, true)
        assertFalse(focus.consume(player, 3))
    }
}

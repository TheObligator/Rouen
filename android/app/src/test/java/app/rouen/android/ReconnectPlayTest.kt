package app.rouen.android

import org.junit.Assert.*
import org.junit.Test

class ReconnectPlayTest {
    @Test fun aTapIsConsumedOnlyOnceOnTheOriginalSession() {
        val request = ReconnectPlay()
        request.hold("home", 3, 1000)
        assertTrue(request.consume("home", 3, 1050))
        assertFalse(request.consume("home", 3, 1051))
        request.hold("home", 3, 2000)
        assertFalse(request.consume("other", 3, 2100))
        assertFalse(request.pending)
        request.hold("home", 3, 3000)
        assertFalse(request.consume("home", 4, 3100))
        assertFalse(request.pending)
    }

    @Test fun repeatedPressesCannotExtendTheDeadlineOrReviveACancelledPlay() {
        val request = ReconnectPlay()
        request.hold("home", 2, 1000)
        request.hold("home", 2, 12000)
        assertFalse(request.expired(12999))
        assertTrue(request.expired(13000))
        assertFalse(request.consume("home", 2, 13000))
        request.hold("home", 2, 15000)
        request.cancel()
        assertFalse(request.consume("home", 2, 15001))
    }
}

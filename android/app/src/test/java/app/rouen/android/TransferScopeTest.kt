package app.rouen.android

import org.junit.Assert.*
import org.junit.Test

class TransferScopeTest {
    @Test fun routeSwitchInterruptsOnlyOutstandingOldRequests() {
        val tasks = mutableListOf<Runnable>()
        val scope = TransferScope { tasks.add(it) }
        val cancelled = mutableListOf<Int>()
        val blocked = scope.begin { cancelled.add(1) }
        assertTrue(scope.begin { cancelled.add(2) }.finish())
        scope.invalidate()
        val fresh = scope.begin { cancelled.add(3) }
        assertTrue(blocked.stale)
        assertFalse(blocked.finish())
        tasks.forEach { it.run() }
        assertEquals(listOf(1), cancelled)
        assertTrue(fresh.finish())
    }
}

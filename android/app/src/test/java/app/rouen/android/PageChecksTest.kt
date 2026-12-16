package app.rouen.android

import org.junit.Assert.*
import org.junit.Test
import java.io.IOException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit

class PageChecksTest {
    private val checks = PageChecks()
    private val key = PageChecks.Source("server", "base", 1L, "session")
    private val ok = Api.Reply(200,
        """{"version":"v1","files":[{"path":"a","bytes":1,"sha256":"${PageStore.sha(byteArrayOf(1))}"}]}""", "tag")

    @Test fun aLaterLoadAlwaysRevalidatesAndOnlyAcceptsItsOwn304() {
        val first = checks.check(key, 1000, { true }) { assertNull(it); ok }
        assertNotNull(first)
        assertSame(first, checks.check(key, 1000, { true }) { assertEquals("tag", it); Api.Reply(304, "") })
        assertNull(checks.check(key, 1000, { true }) { throw IOException() })
        for (other in listOf(key.copy(server = "other"), key.copy(base = "away"),
            key.copy(generation = 2), key.copy(loginHash = "new"))) {
            checks.check(key, 1000, { true }) { ok }
            assertNull(checks.check(other, 1000, { true }) { assertNull(it); Api.Reply(304, "") })
        }
        assertNull(checks.check(key, 1000, { true }) { Api.Reply(401, "") })
        assertNull(checks.check(key, 1000, { true }) { Api.Reply(200, "bad") })
    }

    @Test fun overlappingRequestsShareOnlyTheSameGeneration() {
        val pool = Executors.newSingleThreadExecutor()
        val started = CountDownLatch(1)
        val release = CountDownLatch(1)
        try {
            val first = pool.submit<PageChecks.Answer?> {
                checks.check(key, 1000, { false }) {
                    started.countDown()
                    assertTrue(release.await(5, TimeUnit.SECONDS))
                    ok
                }
            }
            assertTrue(started.await(3, TimeUnit.SECONDS))
            assertNull(checks.check(key, 10, { true }) { error("second manifest request") })
            val second = checks.check(key.copy(generation = 2), 1000, { true }) { ok }
            assertNotNull(second)
            release.countDown()
            assertNull(first.get(3, TimeUnit.SECONDS))
            assertSame(second, checks.latest)
        } finally { release.countDown(); pool.shutdownNow() }
    }

    @Test fun foregroundAndBackgroundReceiveTheSameCheckedListing() {
        val second = FutureTask { checks.check(key, 3000, { true }) { error("duplicated the request") } }
        val waiter = Thread(second)
        val first = checks.check(key, 3000, { true }) {
            waiter.start()
            // Only this request can put the new thread into a timed wait.
            val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(2)
            while (waiter.state != Thread.State.TIMED_WAITING && !second.isDone && System.nanoTime() < deadline) {
                Thread.sleep(1)
            }
            ok
        }
        assertNotNull(first)
        assertSame(first, second.get(3, TimeUnit.SECONDS))
    }
}

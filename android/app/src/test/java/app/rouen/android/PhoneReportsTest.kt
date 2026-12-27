package app.rouen.android

import org.junit.Assert.*
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

class PhoneReportsTest {
    @Test fun pausedControlsHoldAnIndependentForwardUntilSuccessOrFailure() {
        var held = 0
        val channel = PhoneReports({ held++; AutoCloseable { held-- } }, { 0L }, {})
        try {
            assertEquals(1, channel.withForward { held })
            assertEquals(0, held)
            val failure = runCatching {
                channel.withForward { assertEquals(1, held); throw java.net.SocketTimeoutException() }
            }
            assertTrue(failure.exceptionOrNull() is java.net.SocketTimeoutException)
            assertEquals(0, held)
            assertEquals(42, PhoneReports(null).withForward { 42 })
        } finally {
            channel.close()
        }
    }

    @Test fun blockedReportKeepsOnlyNewestAndReleasesTheForwardAfterPause() {
        val first = CountDownLatch(1)
        val unblock = CountDownLatch(1)
        val sent = mutableListOf<Int>()
        val closed = CountDownLatch(1)
        val paused = CountDownLatch(1)
        var opens = 0
        val channel = PhoneReports({ opens++; AutoCloseable { closed.countDown() } }, { 0L }, {})
        try {
            channel.offer(true) { first.countDown(); unblock.await(3, TimeUnit.SECONDS); sent.add(1) }
            assertTrue(first.await(2, TimeUnit.SECONDS))
            channel.offer(true) { sent.add(2) }
            channel.offer(true) { sent.add(3); paused.countDown() }
            unblock.countDown()
            assertTrue(paused.await(2, TimeUnit.SECONDS))
            assertEquals(1, opens)
            assertEquals(1L, closed.count)
            channel.offer(false) {}
            assertTrue(closed.await(2, TimeUnit.SECONDS))
            assertEquals(listOf(1, 3), sent)
        } finally {
            unblock.countDown()
            channel.close()
        }
    }

    @Test fun disconnectClosesTheForwardAndReportsRecoverWithABoundedTimeout() {
        val closed = CountDownLatch(1)
        val log = mutableListOf<String>()
        var now = 0L
        val channel = PhoneReports({ AutoCloseable { closed.countDown() } }, { now }, log::add)
        channel.offer(true) { timeout ->
            now += timeout
            throw java.net.SocketTimeoutException()
        }
        assertTrue(closed.await(2, TimeUnit.SECONDS))
        val recovered = CountDownLatch(1)
        channel.offer(true) { timeout -> if (timeout in 1000..3000) recovered.countDown() }
        assertTrue(recovered.await(2, TimeUnit.SECONDS))
        channel.close()
        assertTrue(log.any { "SocketTimeoutException" in it })
    }
}

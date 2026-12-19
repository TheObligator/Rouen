package app.rouen.android

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

class NowWatchTest {
    private val track = "a".repeat(64)
    private val first = JSONObject("""{"watch":true,"controls":{"track":"$track"},"title":"A","image_key":"same","state":"playing","seek":0}""")
    private val second = JSONObject("""{"watch":true,"title":"B","image_key":"same"}""")

    @Test fun immediateWatchAfterOldTitleWithResetSeekReturnsTheNewSong() {
        val calls = mutableListOf<String>()
        val watch = NowWatch { after -> calls.add(after); second }
        try {
            assertSame(second, watch.next(first))
            assertEquals(listOf(track), calls)
            assertSame(second, watch.next(second))
            assertEquals("-", calls.last())
        } finally { watch.close() }
    }

    @Test fun aNewStreamCanBypassAnOutstandingRequestAndDiscardItsLateReply() {
        val started = CountDownLatch(1)
        val release = CountDownLatch(1)
        val watch = NowWatch { after ->
            if (after == track) {
                started.countDown()
                release.await(3, TimeUnit.SECONDS)
                first
            } else second
        }
        val result = java.util.concurrent.FutureTask { watch.next(first) }
        try {
            Thread(result).start()
            assertTrue(started.await(1, TimeUnit.SECONDS))
            watch.refresh()
            assertNull(result.get(1, TimeUnit.SECONDS))
            release.countDown()
            assertSame(second, watch.next(second))
        } finally { release.countDown(); watch.close() }
    }

    @Test fun noWatchAgainstAnOlderServer() {
        var called = false
        val watch = NowWatch { called = true; second }
        try {
            watch.refresh()
            assertNull(watch.next(first.put("watch", false)))
            assertFalse(called)
        } finally { watch.close() }
    }
}

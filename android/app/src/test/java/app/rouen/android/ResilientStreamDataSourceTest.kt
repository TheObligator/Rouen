package app.rouen.android

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Assert.assertThrows
import org.junit.Test
import java.io.IOException
import java.net.SocketTimeoutException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

class ResilientStreamDataSourceTest {

    @Test fun originalBytesReopenOnlyInTheSameWorkerAndRepresentation() {
        val buffer = ResumeBuffer()
        buffer.reset("first")
        val url = "audio?device_id=phone&session=8"
        val offsets = mutableListOf<Long>()
        fun engine() = ResilientStreamEngine({ it }, { request ->
            offsets.add(request.position)
            FakeConn("server", if (request.position == 0L) 200 else 206,
                ArrayDeque(listOf(if (request.position == 0L) byteArrayOf(1,2) else byteArrayOf(3,4))))
        }, original = buffer::original, clock = { 1L })
        fun open(uri: String): ByteArray {
            val e = engine()
            e.open(StreamRequest(uri, 0))
            try { return readAll(e) } finally { e.close() }
        }
        assertArrayEquals(byteArrayOf(1,2), open(url))
        assertArrayEquals(byteArrayOf(1,2,3,4), open(url))
        assertArrayEquals(byteArrayOf(1,2), open("$url&from=35"))
        buffer.reset("replacement")
        assertArrayEquals(byteArrayOf(1,2), open(url))
        assertEquals(listOf(0L,2L,0L,0L), offsets)
    }

    @Test fun aConflictingRangeNeverEntersTheDecoder() {
        val e = ResilientStreamEngine({ it }, {
            FakeConn("server", 206, ArrayDeque(listOf(byteArrayOf(1))),
                mapOf("Content-Range" to listOf("bytes 7-8/9")))
        }, clock = { 10L })
        assertThrows(java.net.ProtocolException::class.java) { e.open(StreamRequest("audio", 6)) }
    }

    @Test fun virtualNetworkLossResumesAfterFiveFifteenAndThirtySeconds() {
        for (outage in listOf(5000L, 15000L, 30000L)) {
            var time = 1L
            var start = 0L
            val offsets = mutableListOf<Long>()
            val audio = ByteArray(64) { it.toByte() }
            val engine = ResilientStreamEngine({ it }, { req ->
                offsets.add(req.position)
                if (req.position == 0L) FakeConn("wifi", 200, ArrayDeque(listOf(audio.copyOfRange(0, 30),
                    Step { start = time; throw IOException("offline") })))
                else {
                    if (time - start < outage) throw IOException("offline")
                    FakeConn("mobile", 206, ArrayDeque(listOf(audio.copyOfRange(req.position.toInt(), audio.size))))
                }
            }, clock = { time += 1000; time })
            engine.open(StreamRequest("audio?session=42", 0))
            try {
                assertArrayEquals(audio, readAll(engine))
                assertTrue(time - start >= outage)
                assertTrue(offsets.drop(1).all { it == 30L })
            } finally { engine.close() }
        }
    }

    @Test fun quietEncoderWaitsForGrowthOrRouteAndKeepsTheByteCursor() {
        for (changed in listOf(false, true)) {
            val guard = StreamGuard({ 100L }, {})
            val atEdge = CountDownLatch(1)
            val offsets = java.util.concurrent.CopyOnWriteArrayList<Long>()
            val engine = ResilientStreamEngine({ it }, { req ->
                offsets.add(req.position)
                if (req.position == 0L) FakeConn("old", 200, ArrayDeque(listOf(byteArrayOf(1), SocketTimeoutException()))) { atEdge.countDown() }
                else FakeConn("new", 206, ArrayDeque(listOf(byteArrayOf(2))))
            }, guard, clock = { 100L })
            engine.open(StreamRequest("audio?session=8", 0))
            val bytes = ByteArray(2)
            assertEquals(1, engine.read(bytes, 0, 1))
            guard.update("8", 1, false)
            val task = java.util.concurrent.FutureTask { engine.read(bytes, 1, 1) }
            Thread(task).start()
            try {
                assertTrue(atEdge.await(1, TimeUnit.SECONDS))
                guard.update("7", 2, false)
                assertThrows(java.util.concurrent.TimeoutException::class.java) { task.get(80, TimeUnit.MILLISECONDS) }
                if (changed) guard.nudgeAll("mobile") else guard.update("8", 2, false)
                assertEquals(1, task.get(2, TimeUnit.SECONDS))
                assertEquals(listOf(0L, 1L), offsets)
                assertArrayEquals(byteArrayOf(1, 2), bytes)
            } finally { engine.close() }
        }
    }

    @Test fun nudgeCanInterruptTheWaitForHeaders() {
        val entered = CountDownLatch(1)
        val closed = CountDownLatch(1)
        val calls = AtomicInteger()
        val engine = ResilientStreamEngine({ it }, { req ->
            if (calls.incrementAndGet() == 1) {
                req.onOpening!!.invoke { closed.countDown() }
                entered.countDown()
                assertTrue(closed.await(2, TimeUnit.SECONDS))
                throw IOException("route gone")
            }
            FakeConn("mobile", 206, ArrayDeque(listOf(byteArrayOf(3))))
        }, clock = { 100L })
        val open = java.util.concurrent.FutureTask { engine.open(StreamRequest("wifi", 123)) }
        Thread(open).start()
        assertTrue(entered.await(1, TimeUnit.SECONDS))
        engine.nudge()
        open.get(3, TimeUnit.SECONDS)
        assertEquals(2, calls.get())
        assertEquals("mobile", engine.lastUri)
        engine.close()
    }

    @Test fun networkSwitchDuringOpenRejectsLateSuccess() {
        val stale = FakeConn("old", 200, ArrayDeque(listOf(byteArrayOf(1))))
        val fresh = FakeConn("new", 200, ArrayDeque(listOf(byteArrayOf(2))))
        var first = true
        lateinit var engine: ResilientStreamEngine
        engine = ResilientStreamEngine({ it }, {
            if (first) { first = false; engine.nudge(); stale } else fresh
        }, clock = { 100L })
        engine.open(StreamRequest("audio", 0))
        val bytes = ByteArray(1)
        assertEquals(1, engine.read(bytes, 0, 1))
        assertArrayEquals(byteArrayOf(2), bytes)
        assertTrue(stale.closed)
        engine.close()
    }

    private fun interface Step { fun run(): Int }

    private class FakeConn(
        override val uri: String,
        override val responseCode: Int,
        private val chunks: ArrayDeque<Any>,
        override val responseHeaders: Map<String, List<String>> = emptyMap(),
        override val contentLength: Long = -1L,
        private val onClose: () -> Unit = {}
    ) : StreamConnection {
        @Volatile var closed = false

        override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
            if (closed) throw IOException("Socket closed")
            val next = chunks.removeFirstOrNull() ?: return -1
            return when (next) {
                is ByteArray -> {
                    val n = minOf(length, next.size)
                    next.copyInto(buffer, offset, 0, n)
                    if (n < next.size) chunks.addFirst(next.copyOfRange(n, next.size))
                    n
                }
                is Throwable -> throw next
                is Step -> next.run()
                else -> -1
            }
        }

        override fun closeQuietly() {
            closed = true
            onClose()
        }
    }

    private fun readAll(engine: ResilientStreamEngine): ByteArray {
        val out = ArrayList<Byte>()
        val buf = ByteArray(16)
        while (true) {
            val n = engine.read(buf, 0, buf.size)
            if (n < 0) break
            for (i in 0 until n) out.add(buf[i])
        }
        return out.toByteArray()
    }

    @Test
    fun stoppedSessionWithNoBytesIsNotAPlayableEndOrRetryableExtractorInput() {
        val engine = ResilientStreamEngine({ it }, { FakeConn(it.uri, 200, ArrayDeque()) }, clock = { 1L })
        engine.open(StreamRequest("http://localhost/api/phone/audio?session=1", 0))
        try {
            engine.read(ByteArray(16), 0, 16)
            fail("an empty session should fail permanently")
        } catch (expected: java.io.FileNotFoundException) {
            assertTrue(expected.message.orEmpty().contains("empty"))
        } finally {
            engine.close()
        }
    }

    @Test
    fun midStreamErrorReconnectsAtExactByteOffsetWithoutLosingBytes() {
        val positions = mutableListOf<Long>()
        val full = "0123456789abcdefghij".toByteArray()
        val calls = AtomicInteger(0)
        val engine = ResilientStreamEngine(
            resolveRequest = { it },
            opener = { req ->
                positions.add(req.position)
                when (calls.getAndIncrement()) {
                    0 -> FakeConn(
                        req.uri, 200,
                        ArrayDeque(listOf(full.copyOfRange(0, 7), IOException("connection reset")))
                    )
                    else -> FakeConn(
                        req.uri, 206,
                        ArrayDeque(listOf(full.copyOfRange(req.position.toInt(), full.size)))
                    )
                }
            },
            clock = { System.currentTimeMillis() }
        )
        engine.open(StreamRequest("http://10.0.0.1:3399/api/phone/audio?device_id=a&session=1", 0))
        val got = readAll(engine)
        engine.close()

        assertArrayEquals(full, got)
        assertEquals(listOf(0L, 7L), positions)
    }

    @Test
    fun routeChangeNudgeReconnectsImmediatelyOnNewHostAtExactOffset() {
        val guard = StreamGuard(clock = { System.currentTimeMillis() }, log = {})
        val host = AtomicReference("http://10.0.0.1:3399")
        val seenUris = mutableListOf<String>()
        val blocked = CountDownLatch(1)
        val unblocked = CountDownLatch(1)
        val part1 = "first-chunk".toByteArray()
        val part2 = "-second-chunk".toByteArray()
        val calls = AtomicInteger(0)

        val engine = ResilientStreamEngine(
            resolveRequest = { req ->
                val path = req.uri.substring(req.uri.indexOf("/api/"))
                req.copy(uri = host.get() + path)
            },
            opener = { req ->
                seenUris.add("${req.uri}@${req.position}")
                if (calls.getAndIncrement() == 0) {
                    FakeConn(
                        req.uri, 200,
                        ArrayDeque(listOf(
                            part1,
                            Step {
                                blocked.countDown()
                                unblocked.await(3, TimeUnit.SECONDS)
                                throw IOException("Socket closed")
                            }
                        )),
                        onClose = { unblocked.countDown() }
                    )
                } else {
                    FakeConn(req.uri, 206, ArrayDeque(listOf(part2)))
                }
            },
            guard = guard,
            clock = { System.currentTimeMillis() }
        )

        var result: ByteArray? = null
        val reader = Thread {
            engine.open(StreamRequest("http://10.0.0.1:3399/api/phone/audio?device_id=a&session=2", 0))
            result = readAll(engine)
            engine.close()
        }
        reader.start()
        assertTrue(blocked.await(3, TimeUnit.SECONDS))
        host.set("http://127.0.0.1:34510")
        guard.nudgeAll("switched to tailscale")
        reader.join(3_000)

        assertArrayEquals(part1 + part2, result)
        assertEquals(
            listOf(
                "http://10.0.0.1:3399/api/phone/audio?device_id=a&session=2@0",
                "http://127.0.0.1:34510/api/phone/audio?device_id=a&session=2@${part1.size}"
            ),
            seenUris
        )
    }

    @Test
    fun idleLiveEdgeTimeoutsDoNotExhaustRecoveryBudget() {
        var now = 0L
        val calls = AtomicInteger(0)
        val engine = ResilientStreamEngine(
            resolveRequest = { it },
            opener = { req ->
                when (calls.getAndIncrement()) {
                    0 -> FakeConn(req.uri, 200, ArrayDeque(listOf("abc".toByteArray(), SocketTimeoutException("idle"))))
                    1 -> FakeConn(req.uri, 206, ArrayDeque(listOf(SocketTimeoutException("idle again"))))
                    else -> FakeConn(req.uri, 206, ArrayDeque(listOf("def".toByteArray())))
                }
            },
            isStarving = { false },
            clock = { now += 25_000L; now },
            maxRecoveryWindowMs = 10_000L
        )
        engine.open(StreamRequest("http://10.0.0.1:3399/api/phone/audio?device_id=a&session=3", 0))
        val got = readAll(engine)
        engine.close()

        assertEquals("abcdef", String(got))
        assertEquals(3, calls.get())
    }

    @Test
    fun http200OnReconnectSkipsDeliveredPrefixCleanly() {
        val full = "hello-world-stream".toByteArray()
        val calls = AtomicInteger(0)
        val engine = ResilientStreamEngine(
            resolveRequest = { it },
            opener = { req ->
                if (calls.getAndIncrement() == 0) {
                    FakeConn(req.uri, 200, ArrayDeque(listOf(full.copyOfRange(0, 6), IOException("drop"))))
                } else {
                    FakeConn(req.uri, 200, ArrayDeque(listOf(full)))
                }
            },
            clock = { System.currentTimeMillis() }
        )
        engine.open(StreamRequest("http://10.0.0.1:3399/api/phone/audio?device_id=a&session=4", 0))
        val got = readAll(engine)
        engine.close()

        assertArrayEquals(full, got)
    }

    @Test
    fun http416AtExactDeliveredSizeEndsCleanly() {
        val part = "finished-data".toByteArray()
        val calls = AtomicInteger(0)
        val engine = ResilientStreamEngine(
            resolveRequest = { it },
            opener = { req ->
                if (calls.getAndIncrement() == 0) {
                    FakeConn(req.uri, 200, ArrayDeque(listOf(part, IOException("eof reset"))))
                } else {
                    FakeConn(
                        req.uri, 416, ArrayDeque(),
                        responseHeaders = mapOf("Content-Range" to listOf("bytes */${part.size}"))
                    )
                }
            },
            clock = { System.currentTimeMillis() }
        )
        engine.open(StreamRequest("http://10.0.0.1:3399/api/phone/audio?device_id=a&session=5", 0))
        val got = readAll(engine)
        engine.close()

        assertArrayEquals(part, got)
    }

    @Test
    fun http404FailsImmediatelyWithoutRetry() {
        val calls = AtomicInteger(0)
        val engine = ResilientStreamEngine(
            resolveRequest = { it },
            opener = { req ->
                calls.incrementAndGet()
                FakeConn(req.uri, 404, ArrayDeque())
            },
            clock = { System.currentTimeMillis() }
        )
        try {
            engine.open(StreamRequest("http://10.0.0.1:3399/api/phone/audio?device_id=a&session=99", 0))
            fail("expected 404 to throw immediately")
        } catch (e: StreamHttpException) {
            assertEquals(404, e.responseCode)
            assertEquals(1, calls.get())
        } finally {
            engine.close()
        }
    }

    @Test
    fun stallWatchdogNudgesHungReadAndResumesAtExactOffset() {
        var now = 1_000L
        val guard = StreamGuard(clock = { now }, log = {})
        val blocked = CountDownLatch(1)
        val unblocked = CountDownLatch(1)
        val calls = AtomicInteger(0)
        val part1 = "before-stall".toByteArray()
        val part2 = "-after-stall".toByteArray()

        val engine = ResilientStreamEngine(
            resolveRequest = { it },
            opener = { req ->
                if (calls.getAndIncrement() == 0) {
                    FakeConn(
                        req.uri, 200,
                        ArrayDeque(listOf(
                            part1,
                            Step {
                                blocked.countDown()
                                unblocked.await(3, TimeUnit.SECONDS)
                                throw IOException("Socket closed")
                            }
                        )),
                        onClose = { unblocked.countDown() }
                    )
                } else {
                    FakeConn(req.uri, 206, ArrayDeque(listOf(part2)))
                }
            },
            guard = guard,
            clock = { now }
        )

        var result: ByteArray? = null
        val reader = Thread {
            engine.open(StreamRequest("http://10.0.0.1:3399/api/phone/audio?device_id=a&session=7", 0))
            result = readAll(engine)
            engine.close()
        }
        reader.start()
        assertTrue(blocked.await(3, TimeUnit.SECONDS))
        now = 4_000L
        assertEquals(false, guard.nudgeStalled(6_000L, now))
        assertFalse(guard.nudgeStalled(2500L, now, "8", true))
        assertTrue(guard.nudgeStalled(2500L, now, "7", true))
        reader.join(3_000)

        assertArrayEquals(part1 + part2, result)
    }
}

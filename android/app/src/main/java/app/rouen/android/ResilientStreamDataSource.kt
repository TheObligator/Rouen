package app.rouen.android

import android.net.Uri
import androidx.media3.common.C
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.BaseDataSource
import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.HttpDataSource
import androidx.media3.datasource.HttpUtil
import java.io.EOFException
import java.io.IOException
import java.io.InputStream
import java.io.InterruptedIOException
import java.net.HttpURLConnection
import java.net.SocketTimeoutException
import java.net.URL
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger

internal data class StreamRequest(
    val uri: String,
    val position: Long,
    val headers: Map<String, String> = emptyMap()
) {
    // Only attached to this resolved attempt, never copied to retries.
    var onOpening: ((() -> Unit) -> Unit)? = null
}

/** One HTTP connection attempt for [ResilientStreamEngine], swappable in JVM unit tests. */
internal interface StreamConnection {
    val responseCode: Int
    val responseHeaders: Map<String, List<String>>
    val contentLength: Long
    val uri: String
    fun read(buffer: ByteArray, offset: Int, length: Int): Int
    fun closeQuietly()
}

internal class HttpStreamConnection(
    override val uri: String,
    private val conn: HttpURLConnection,
    override val responseCode: Int,
    override val responseHeaders: Map<String, List<String>>,
    override val contentLength: Long,
    private val input: InputStream?
) : StreamConnection {
    override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
        val stream = input ?: return -1
        val n = stream.read(buffer, offset, length)
        return if (n < 0) -1 else n
    }

    override fun closeQuietly() {
        runCatching { input?.close() }
        runCatching { conn.disconnect() }
    }

    companion object {
        fun open(req: StreamRequest, userAgent: String, connectTimeoutMs: Int, readTimeoutMs: Int): StreamConnection {
            val conn = URL(req.uri).openConnection() as HttpURLConnection
            conn.connectTimeout = connectTimeoutMs
            conn.readTimeout = readTimeoutMs
            conn.useCaches = false
            conn.instanceFollowRedirects = true
            conn.requestMethod = "GET"
            conn.setRequestProperty("User-Agent", userAgent)
            conn.setRequestProperty("Accept-Encoding", "identity")
            for ((k, v) in req.headers) conn.setRequestProperty(k, v)
            if (req.position > 0) conn.setRequestProperty("Range", "bytes=${req.position}-")
            try {
                req.onOpening?.invoke { conn.disconnect() }
                val code = conn.responseCode
                val headers = conn.headerFields ?: emptyMap()
                val contentLength = conn.contentLengthLong
                val input = if (code in 200..299) conn.inputStream else null
                return HttpStreamConnection(req.uri, conn, code, headers, contentLength, input)
            } catch (e: IOException) {
                runCatching { conn.disconnect() }
                throw e
            }
        }
    }
}

internal class StreamHttpException(
    val responseCode: Int,
    val responseHeaders: Map<String, List<String>>
) : IOException("HTTP $responseCode")

/**
 * Tracks active live-audio streams so route switches or stalls can break a wedged socket
 * without disturbing Media3's extractor or already-buffered audio.
 */
internal class StreamGuard(
    private val clock: () -> Long = { android.os.SystemClock.elapsedRealtime() },
    private val log: (String) -> Unit = { AppLog.line("NET", it) }
) {
    private val active = CopyOnWriteArraySet<ResilientStreamEngine>()

    fun update(session: String, committed: Long, terminal: Boolean) {
        for (stream in active) stream.update(session, committed, terminal)
    }

    fun attach(stream: ResilientStreamEngine) { active.add(stream) }
    fun detach(stream: ResilientStreamEngine) { active.remove(stream) }

    /** Reconnect every open live stream immediately (e.g. home ↔ away route change). */
    fun nudgeAll(reason: String) {
        if (active.isEmpty()) return
        log("reconnecting active audio stream ($reason)")
        for (stream in active) stream.nudge()
    }

    /** Wake any stream waiting quietly at the live edge while paused. */
    fun wakePaused() {
        for (stream in active) stream.wake()
    }

    /**
     * While playback is starving or low on buffer, break any stream whose blocking read has
     * delivered zero bytes for [stallMs] so it immediately reconnects at its exact byte offset.
     */
    fun nudgeStalled(stallMs: Long, nowMs: Long = clock(), session: String? = null, readOnly: Boolean = false): Boolean {
        var nudged = false
        for (stream in active) {
            if (stream.nudgeIfStalled(stallMs, nowMs, session, readOnly)) nudged = true
        }
        return nudged
    }
}

/**
 * Pure JVM byte-accurate reconnecting stream engine for Rouen's growing `/api/phone/audio` streams.
 *
 * Media3's ProgressiveMediaPeriod defers retries on unknown-length streams until the sample
 * queue drains and then resets playback to byte 0. Recovering below the extractor keeps
 * buffered samples intact and resumes from the exact delivered byte offset via `Range: bytes=N-`.
 */
internal class ResilientStreamEngine(
    private val resolveRequest: (StreamRequest) -> StreamRequest,
    private val opener: (StreamRequest) -> StreamConnection,
    private val guard: StreamGuard? = null,
    private val isPaused: () -> Boolean = { false },
    private val isStarving: () -> Boolean = { false },
    private val clock: () -> Long = { android.os.SystemClock.elapsedRealtime() },
    private val maxRecoveryWindowMs: Long = MAX_RECOVERY_WINDOW_MS,
    private val original: ((String) -> OriginalRange?)? = null
) {
    private var prefix: OriginalRange? = null
    private val wakeLock = Object()
    private val nudgeCount = AtomicInteger(0)
    @Volatile private var closed = false
    @Volatile private var active: StreamConnection? = null
    @Volatile private var opening: (() -> Unit)? = null
    private fun interruptOpening() {
        val cancel = opening ?: return
        disconnectWork.execute { runCatching { cancel() } }
    }
    @Volatile private var readStartedAt = 0L
    @Volatile private var lastNudgedAt = 0L

    private var initialRequest: StreamRequest? = null
    @Volatile private var sessionId: String? = null
    @Volatile private var bytesDelivered = 0L
    var lastUri: String? = null
        private set
    var lastHeaders: Map<String, List<String>> = emptyMap()
        private set

    @Volatile private var edge: Edge? = null
    private data class Edge(val committed: Long, val at: Long)
    fun update(session: String, committed: Long, terminal: Boolean) {
        if (sessionId != session) return
        edge = if (terminal || committed < 0 || initialRequest?.uri?.contains("from=") == true) null
            else Edge(committed, clock())
        wake()
    }

    private fun caughtUp(): Boolean {
        val sample = edge ?: return false
        return bytesDelivered > 0 && sample.committed == bytesDelivered &&
            clock() - sample.at in 0..5000 && !isStarving()
    }

    fun nudge() {
        edge = null
        nudgeCount.incrementAndGet()
        lastNudgedAt = clock()
        interruptOpening()
        val conn = active
        if (conn != null) disconnectWork.execute { conn.closeQuietly() }
        synchronized(wakeLock) { wakeLock.notifyAll() }
    }

    fun wake() {
        synchronized(wakeLock) { wakeLock.notifyAll() }
    }

    fun nudgeIfStalled(stallMs: Long, nowMs: Long, session: String?, readOnly: Boolean): Boolean {
        val started = readStartedAt
        // Early recovery must not repeatedly cancel a slow connection attempt or a separate preload.
        if (readOnly && (active == null || caughtUp())) return false
        if (session != null && sessionId != session) return false
        if (closed || started <= 0L || nowMs - started < stallMs) return false
        if (lastNudgedAt > 0L && nowMs - lastNudgedAt < stallMs) return false
        nudge()
        return true
    }

    fun open(req: StreamRequest): Long {
        edge = null
        initialRequest = req
        prefix = original?.invoke(req.uri.substringAfter('?', ""))
        sessionId = req.uri.substringAfter('?', "").split('&').firstOrNull { it.startsWith("session=") }?.substringAfter('=')
        bytesDelivered = req.position
        closed = false
        readStartedAt = 0L
        lastNudgedAt = 0L
        guard?.attach(this)
        try {
            if (prefix?.contains(req.position) == true) return -1L
            return connectWithRetry(initial = true)
        } catch (e: IOException) {
            guard?.detach(this)
            closeActive()
            throw e
        }
    }

    fun read(buffer: ByteArray, offset: Int, length: Int): Int {
        if (length == 0) return 0
        var consecutiveFailures = 0
        var firstFailureAt = 0L
        while (!closed) {
            val token = nudgeCount.get()
            var conn = active
            if (conn == null) {
                val cached = prefix?.read(bytesDelivered, buffer, offset, length) ?: 0
                if (cached > 0) {
                    bytesDelivered += cached
                    return cached
                }
                val res = connectWithRetry(initial = false)
                if (res == EOF_MARKER) return -1
                conn = active ?: return -1
            }
            readStartedAt = clock()
            val n = try {
                conn.read(buffer, offset, length)
            } catch (e: IOException) {
                readStartedAt = 0L
                closeActive()
                if (closed || Thread.currentThread().isInterrupted) throw e
                if (token != nudgeCount.get()) {
                    consecutiveFailures = 0
                    firstFailureAt = 0L
                    continue
                }
                if (e is SocketTimeoutException && !isStarving()) {
                    // Caught up at the live edge: quietly wait while paused, or refresh the connection.
                    if (isPaused()) sleepWakeable(PAUSED_RECHECK_MS, whilePaused = true)
                    else if (caughtUp()) sleepWakeable(15000L, atEdge = true)
                    continue
                }
                val now = clock()
                if (firstFailureAt == 0L) firstFailureAt = now
                consecutiveFailures++
                if (now - firstFailureAt >= maxRecoveryWindowMs) throw e
                sleepWakeable(backoffMs(consecutiveFailures))
                continue
            } finally {
                readStartedAt = 0L
            }

            if (n > 0) {
                prefix?.append(bytesDelivered, buffer, offset, n)
                bytesDelivered += n
                return n
            }
            if (n < 0) {
                closeActive()
                if (token != nudgeCount.get() && !closed) continue
                // Media3 treats a missing file as permanent. Feeding an extractor an
                // empty session instead makes it reopen the retired URL in a loop.
                if (bytesDelivered == 0L) throw java.io.FileNotFoundException("Rouen session ended empty")
                return -1
            }
        }
        throw InterruptedIOException("Stream closed")
    }

    fun close() {
        closed = true
        interruptOpening()
        guard?.detach(this)
        synchronized(wakeLock) { wakeLock.notifyAll() }
        closeActive()
    }

    private fun connectWithRetry(initial: Boolean): Long {
        val baseReq = initialRequest ?: throw IOException("Stream not opened")
        var failures = 0
        var firstFailureAt = 0L
        while (!closed) {
            val targetPos = bytesDelivered
            val token = nudgeCount.get()
            val req = resolveRequest(baseReq.copy(position = targetPos))
            fun checkRoute() {
                if (closed || token != nudgeCount.get()) throw InterruptedIOException("Superseded stream connection")
            }
            req.onOpening = { cancel -> opening = cancel; checkRoute() }
            readStartedAt = clock()
            try {
                checkRoute()
                val conn = opener(req)
                active = conn
                opening = null
                checkRoute()
                val code = conn.responseCode
                lastUri = conn.uri
                lastHeaders = conn.responseHeaders
                if (code == 416) {
                    val range = headerValue(conn.responseHeaders, "Content-Range")
                    val docSize = parseContentRangeTotal(range)
                    closeActive()
                    if (docSize == targetPos) {
                        return if (initial) 0L else EOF_MARKER
                    }
                    throw StreamHttpException(code, conn.responseHeaders)
                }
                if (code !in 200..299) {
                    val headers = conn.responseHeaders
                    closeActive()
                    throw StreamHttpException(code, headers)
                }
                // Growing worker streams omit the final range. A completed
                // representation that declares a different cursor is unsafe.
                if (code == 206) {
                    val range = headerValue(conn.responseHeaders, "Content-Range")
                    if (range != null && range.substringBefore('-').substringAfter("bytes ").toLongOrNull() != targetPos)
                        throw java.net.ProtocolException("Unexpected audio range")
                }
                if (code == 200 && targetPos > 0) {
                    skipFully(conn, targetPos)
                }
                checkRoute()
                if (initial) {
                    val len = conn.contentLength
                    return if (len >= 0 && (code == 200 && targetPos == 0L || code == 206)) len else -1L
                }
                return 0L
            } catch (e: IOException) {
                closeActive()
                if (closed || Thread.currentThread().isInterrupted) throw e
                if (token != nudgeCount.get()) continue
                if (e is java.net.ProtocolException || e is StreamHttpException && e.responseCode in FATAL_CODES) throw e
                val now = clock()
                if (firstFailureAt == 0L) firstFailureAt = now
                failures++
                val window = if (initial) INITIAL_RECOVERY_WINDOW_MS else maxRecoveryWindowMs
                if (now - firstFailureAt >= window) throw e
                opening = null
                readStartedAt = 0L
                sleepWakeable(backoffMs(failures))
            } finally {
                opening = null
                readStartedAt = 0L
                req.onOpening = null
            }
        }
        throw InterruptedIOException("Stream closed")
    }

    private fun skipFully(conn: StreamConnection, toSkip: Long) {
        var remaining = toSkip
        val scratch = ByteArray(16 * 1024)
        while (remaining > 0) {
            if (closed) throw InterruptedIOException("Stream closed")
            val n = conn.read(scratch, 0, minOf(remaining, scratch.size.toLong()).toInt())
            if (n < 0) throw EOFException("Unexpected EOF while skipping to $toSkip")
            remaining -= n
        }
    }

    private fun closeActive() {
        val conn = active
        active = null
        conn?.closeQuietly()
    }

    private fun sleepWakeable(ms: Long, whilePaused: Boolean = false, atEdge: Boolean = false) {
        if (ms <= 0L || closed) return
        val token = nudgeCount.get()
        val end = clock() + ms
        synchronized(wakeLock) {
            while (!closed && nudgeCount.get() == token) {
                if (whilePaused && !isPaused()) break
                if (atEdge && !caughtUp()) break
                val left = end - clock()
                if (left <= 0L) break
                try {
                    wakeLock.wait(minOf(left, 500L))
                } catch (_: InterruptedException) {
                    Thread.currentThread().interrupt()
                    return
                }
            }
        }
    }

    private fun headerValue(headers: Map<String, List<String>>, name: String): String? =
        headers.entries.firstOrNull { name.equals(it.key, ignoreCase = true) }?.value?.firstOrNull()

    companion object {
        private const val EOF_MARKER = -2L
        private const val INITIAL_RECOVERY_WINDOW_MS = 12_000L
        private const val MAX_RECOVERY_WINDOW_MS = 45_000L
        private const val PAUSED_RECHECK_MS = 15_000L
        private val FATAL_CODES = setOf(400, 401, 403, 404, 410, 416)
        private val disconnectWork = Executors.newCachedThreadPool { r ->
            Thread(r, "rouen-stream-close").apply { isDaemon = true }
        }

        internal fun backoffMs(failures: Int): Long =
            minOf(3_000L, 250L * (1L shl minOf((failures - 1).coerceAtLeast(0), 4)))

        internal fun parseContentRangeTotal(header: String?): Long {
            if (header.isNullOrBlank()) return -1L
            val slash = header.lastIndexOf('/')
            if (slash < 0 || slash + 1 >= header.length) return -1L
            return header.substring(slash + 1).trim().toLongOrNull() ?: -1L
        }
    }
}

/** Media3 DataSource adapter over [ResilientStreamEngine]. */
@UnstableApi
internal class ResilientStreamDataSource(
    private val resolveSpec: (DataSpec) -> DataSpec,
    private val opener: (StreamRequest) -> StreamConnection,
    guard: StreamGuard? = null,
    isPaused: () -> Boolean = { false },
    isStarving: () -> Boolean = { false },
    original: ((String) -> OriginalRange?)? = null
) : BaseDataSource(/* isNetwork = */ true) {

    private var initialSpec: DataSpec? = null
    private var opened = false

    private val engine = ResilientStreamEngine(
        resolveRequest = { req ->
            val base = initialSpec ?: DataSpec(Uri.parse(req.uri))
            val spec = resolveSpec(base.buildUpon().setPosition(req.position).setLength(C.LENGTH_UNSET.toLong()).build())
            StreamRequest(spec.uri.toString(), spec.position, spec.httpRequestHeaders)
        },
        opener = opener,
        guard = guard,
        isPaused = isPaused,
        isStarving = isStarving,
        original = original
    )

    override fun open(dataSpec: DataSpec): Long {
        initialSpec = dataSpec
        transferInitializing(dataSpec)
        try {
            val len = engine.open(StreamRequest(dataSpec.uri.toString(), dataSpec.position, dataSpec.httpRequestHeaders))
            opened = true
            transferStarted(dataSpec)
            return if (len >= 0) len else C.LENGTH_UNSET.toLong()
        } catch (e: StreamHttpException) {
            throw HttpDataSource.InvalidResponseCodeException(e.responseCode, null, null, e.responseHeaders, dataSpec, ByteArray(0))
        }
    }

    override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
        val n = try {
            engine.read(buffer, offset, length)
        } catch (e: StreamHttpException) {
            val spec = initialSpec ?: DataSpec(Uri.EMPTY)
            throw HttpDataSource.InvalidResponseCodeException(e.responseCode, null, null, e.responseHeaders, spec, ByteArray(0))
        }
        if (n < 0) return C.RESULT_END_OF_INPUT
        if (n > 0) bytesTransferred(n)
        return n
    }

    override fun getUri(): Uri? = engine.lastUri?.let { Uri.parse(it) } ?: initialSpec?.uri

    override fun getResponseHeaders(): Map<String, List<String>> = engine.lastHeaders

    override fun close() {
        engine.close()
        if (opened) {
            opened = false
            transferEnded()
        }
    }
}

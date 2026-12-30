package app.rouen.android

import android.util.Log
import android.os.SystemClock
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.Semaphore
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/**
 * The phone's API, version 1 (dev/design/android-app.md §4.10), as the app speaks it:
 *
 *  - `POST /api/phone/hello` on start, again after any 409 (or a 401: logged in since), and at
 *    once when the quality in use changes ([qualityChanged]); its
 *    answer goes to [Host.onHello] (Rouen's tailnet address, `away_address`, is kept from it);
 *  - the commands long poll, `GET /api/phone/commands?after=<seq>&wait=25000`, whose ops go to
 *    [Host.onCommand] in order;
 *  - `POST /api/phone/state`, only the newest report ever sent ([report]);
 *  - `POST /api/phone/control` for the phone's own buttons ([control]);
 *  - `GET /api/phone/now` on a track change or five-second heartbeat, with its cover, to [Host.onNow].
 *
 * A 401 means the WebView has not logged in yet: the link waits and tries again, and never
 * fails because of it. Rouen not answering at all goes to [Host.onUnreachable], so the way to it
 * is looked at again ([Away]). Each part runs on its own thread; nothing here touches the player.
 */
class PhoneLink(
    private val api: Api,
    private val deviceId: String,
    private val name: String,
    /** The quality to ask for, read at each hello (home's or away's, PlayerService). */
    private val quality: () -> String,
    private val host: Host
) {
    interface Host {
        /** One command, in order. Called on the link's thread. */
        fun onCommand(source: PhoneLink, cmd: JSONObject)
        /** Another service now owns this phone's Roon stream. */
        fun onReplaced(previous: PhoneLink)
        /** Is a session open (the now-playing poll runs only then)? */
        fun sessionOpen(): Boolean
        /** Publish timing immediately. The returned callback adds the cover if it is still loading. */
        fun onNow(owner: PhoneLink, generation: Long, now: JSONObject, art: ByteArray?): (ByteArray) -> Unit
        /** Hello's answer (`away_address`, `away` among it). Called on the link's thread. */
        fun onHello(source: PhoneLink, answer: JSONObject)
        /** Rouen did not answer at [Api.base] (nothing there, or no network). Called on the link's thread. */
        fun onUnreachable()
        fun onPlayout(source: PhoneLink, session: String, info: JSONObject)
        /** Confirmed segment boundary in response to a recent playback report. */
        fun onNextAudio(source: PhoneLink, request: Long, info: JSONObject)
        /** Roon took a Previous, and [now] is the song it chose. Called on the link's thread. */
        fun onWentBack(source: PhoneLink, request: SkipGuard.Request, now: JSONObject)
        /** One of the phone's own buttons ([op]) could not be sent: Rouen did not answer. Called on the link's thread. */
        fun onControlLost(source: PhoneLink, op: String, disconnected: Boolean = false)
    }

    private val linkId = java.util.UUID.randomUUID().toString().replace("-", "")
    private fun identify(body: JSONObject = JSONObject()) = body.put("device_id", deviceId).put("link_id", linkId)

    @Volatile private var running = true
    @Volatile private var needHello = true
    @Volatile private var after = 0L
    @Volatile private var epoch = ""
    private val frames = PhoneFrames()
    private val registration = java.util.concurrent.atomic.AtomicLong()
    private fun epochQuery() = if (epoch.isBlank()) "" else "&epoch=" + epoch
    fun sampleToken() = sampleGeneration.get()

    fun routeChanged() {
        api.requests.invalidate()
        streamOpened()
        retryNow()
        qualityChanged()
    }
    /** The quality the last hello asked for (null: none yet). */
    @Volatile private var sentQuality: String? = null
    private val pendingSeek = AtomicReference<JSONObject?>(null)
    private val reports = PhoneReports.forRoute(api.base, host as? android.content.Context)
    // Keep transport serialized. A library setting or seek must not occupy its queue.
    private val settings: ExecutorService = Executors.newSingleThreadExecutor { r -> Thread(r, "phone-media").apply { isDaemon = true } }
    private val controls: ExecutorService = Executors.newSingleThreadExecutor { r -> Thread(r, "phone-control").apply { isDaemon = true } }
    private val housekeeping: ExecutorService = Executors.newSingleThreadExecutor { r -> Thread(r, "phone-bg").apply { isDaemon = true } }
    private val catchups = Executors.newSingleThreadExecutor { r -> Thread(r, "phone-catchup").apply { isDaemon = true } }
    private val commandThread = Thread({ commandLoop() }, "phone-commands").apply { isDaemon = true }
    private val covers = Executors.newSingleThreadExecutor()
    @Volatile private var cover: Pair<String, ByteArray>? = null
    private val loading = AtomicReference<String?>(null)
    @Volatile private var contact = 0L
    @Volatile private var fast = false
    fun recent(now: Long) = running && !needHello && contact > 0 && now - contact < 30000
    fun canResume() = running && !needHello && fast

    // Recheck an existing poll without letting an obsolete service reclaim the phone.
    fun verifySession() {
        retryNow()
        if (running && !needHello) submit(housekeeping) { if (running && !needHello && !hello(true)) needHello = true }
    }

    internal fun resume(track: LastTrack, valid: () -> Boolean, done: (Boolean, Boolean) -> Unit) {
        submit(housekeeping) {
            if (!canResume() || !valid()) { done(false, true); return@submit }
            val body = identify().put("title",track.title).put("artist",track.artist).put("album",track.album)
                .put("image",track.image).put("position",track.position)
            val reply = runCatching { reports.withForward { api.post("/api/phone/resume-play", body, 20000) } }.getOrNull()
            val verdict = ResumeReply.read(reply)
            done(verdict == ResumeReply.ACCEPTED, verdict == ResumeReply.REFRESH)
        }
    }
    private val watch = NowWatch(::readNow)
    private val retry = Semaphore(0)

    /** A car can connect before the network. Wake a retry without starting another poller. */
    fun retryNow() { if (retry.availablePermits() == 0) retry.release() }
    private val nowThread = Thread({ nowLoop() }, "phone-now").apply { isDaemon = true }

    fun start() {
        commandThread.start()
        nowThread.start()
    }

    fun stop() {
        running = false
        api.requests.invalidate()
        commandThread.interrupt()
        nowThread.interrupt()
        watch.close()
        covers.shutdownNow()
        reports.close()
        settings.shutdownNow()
        controls.shutdownNow()
        housekeeping.shutdownNow()
        catchups.shutdownNow()
    }

    /** The last report the app's log was told (its state, session and error), so it says each change once. */
    @Volatile private var lastReported = ""

    /** Send [state] (without device_id) as the newest report; an older one not yet sent is dropped. */
    fun report(state: JSONObject) {
        if (!running) return
        val sig = state.optString("state") + "/" + state.optLong("session") + "/" + state.optString("error")
        if (sig != lastReported) {
            lastReported = sig
            AppLog.line("LINK", "report: ${state.optString("state")}, session ${state.optLong("session")}, at ${state.optLong("position")} ms, " +
                "buffered to ${state.optLong("buffered")} ms" + (state.optString("error").takeIf { it.isNotEmpty() }?.let { " — $it" } ?: ""),
                anomaly = state.has("error"))
        }
        val report = PhoneFrames.Report(state, registration.get(), sampleToken(), epoch)
        val phase = state.optString("state")
        reports.offer(phase == "playing" || phase == "buffering") { timeout ->
            val (body, token, sample, worker) = report
            if (!running || token != registration.get() || worker != epoch) return@offer
            val cursor = after
            identify(body).put("after", cursor).put("events", body.optString("state") == "playing")
            if (worker.isNotBlank()) body.put("epoch", worker)
            val r = api.post("/api/phone/state", body, timeout)
            if (token != registration.get() || !running) return@offer
            if (r.code == 200) {
                contact = SystemClock.elapsedRealtime()
                val reply = r.json()
                if (reply == null || (reply.has("epoch") && reply.optString("epoch") != epoch)) return@offer
                if (reply.has("commands")) take(reply, token)
                if (token != registration.get() || sample != sampleToken()) return@offer
                reply.optJSONObject("playout")?.let { host.onPlayout(this, body.optString("session"), it) }
                // The ack is a command cursor, never proof the new audio is playing.
                // Keep the separate watch for paused phones, pinned workers and failed posts.
                if (body.optBoolean("events")) frames.metadata(reply, cursor, after, contact)?.let { showNow(it, sample) }
                if (reply.optBoolean("recovering")) catchUp(cursor)
                if (running && body.has("cache_request")) reply.optJSONObject("next_audio")?.let {
                    host.onNextAudio(this, body.getLong("cache_request"), it)
                }
            }
            if (r.code == 409) needHello = true
        }
    }

    // The old long poll can be stranded on the previous network. Cover the
    // recovery stop/open pair with a bounded check. take() deduplicates by seq.
    private fun catchUp(cursor: Long) = submit(catchups) {
        val token = registration.get()
        var since = cursor
        repeat(3) {
            if (!running || needHello) return@submit
            val r = api.get("/api/phone/commands?device_id=$deviceId&link_id=$linkId&after=$since&wait=1500${epochQuery()}", 3000)
            if (!running || r.code != 200) return@submit
            val j = r.json() ?: return@submit
            take(j, token)
            val commands = j.optJSONArray("commands") ?: return@submit
            if (commands.length() == 0 || (0 until commands.length()).any { commands.optJSONObject(it)?.optString("op") == "open" }) return@submit
            since = after
        }
    }

    /** A track-specific action is never replayed on a new connection. Refresh even on rejection. */
    fun media(action: JSONObject) {
        if (!running) return
        if (action.optString("op") == "seek") {
            val had = pendingSeek.getAndSet(action) != null
            if (had) return
            submit(settings) {
                val latest = pendingSeek.getAndSet(null) ?: return@submit
                try {
                    val r = api.post("/api/phone/media", identify(latest), REQUEST_MS)
                    if (r.code != 200) Log.w(TAG, "media command: HTTP ${r.code}")
                } finally {
                    watch.refresh()
                }
            }
            return
        }
        submit(settings) {
            try {
                val r = api.post("/api/phone/media", identify(action), REQUEST_MS)
                if (r.code != 200) Log.w(TAG, "media command: HTTP ${r.code}")
            } finally {
                watch.refresh()
            }
        }
    }

    /** Never replay a skip after reconnecting. A lost response may already have changed the queue. */
    internal fun skip(request: SkipGuard.Request, rejected: (Boolean) -> Unit) {
        pendingSeek.set(null)
        submit(controls) {
            if (!running || request.cancelled) return@submit
            if (!request.sendable(SystemClock.elapsedRealtime())) {
                rejected(false)
                return@submit
            }
            val cursor = after
            val body = identify().put("op", request.op).put("operation", request.operation)
            ResumeTrace.record("Dispatch ${request.operation} after ${SystemClock.elapsedRealtime() - request.started} ms")
            request.track?.let { body.put("track", it) }
            try {
                val r = api.post("/api/phone/control", body, 5000)
                val ms = SystemClock.elapsedRealtime() - request.started
                ResumeTrace.record("${request.op} HTTP ${r.code} after $ms ms")
                if (!running) return@submit
                val now = r.json()?.optJSONObject("now")
                if (r.code == 200) request.land(now)
                now?.let { host.onWentBack(this, request, it) }
                if (r.code != 200) {
                    val changed = r.code == 409 && r.json()?.optBoolean("changed") == true
                    if (r.code == 409 && !changed) verifySession()
                    rejected(changed)
                    if (!changed) return@submit
                }
            } catch (e: IOException) {
                if (!running) return@submit
                ResumeTrace.record("${request.op} reply lost: ${e.javaClass.simpleName}")
                host.onUnreachable()
                submit(catchups) {
                    val ask = identify().put("op", "outcome").put("operation", request.operation)
                    val reply = runCatching {
                        reports.withForward { api.post("/api/phone/control", ask, 2000).json() }
                    }.onFailure { ResumeTrace.record("Skip outcome check failed: ${it.javaClass.simpleName}") }.getOrNull()
                    val outcome = reply?.optString("outcome") ?: "unknown"
                    ResumeTrace.record("Skip ${request.operation} resolved as $outcome")
                    if (running && !request.cancelled) {
                        if (outcome == "rejected") rejected(false)
                        else if (outcome == "accepted") request.land(reply?.optJSONObject("now"))?.let { host.onWentBack(this, request, it) }
                        else if (outcome == "pending") request.accepted = true
                    }
                }
            }
            watch.refresh()
            catchUp(cursor)
        }
    }

    /** One of the phone's own buttons, asked of Roon: play, pause, playpause, stop. */
    fun control(op: String) {
        if (!running) return
        if (op == "pause" || op == "stop") ResumeTrace.record("Phone sending $op to Roon")
        AppLog.line("LINK", "the phone's button: $op, asked of Roon")
        submit(controls) {
            val body = identify().put("op", op)
            try {
                var r = api.post("/api/phone/control", body, REQUEST_MS)
                if (r.code == 409 && hello()) r = api.post("/api/phone/control", body, REQUEST_MS)
                if (op == "play") ResumeTrace.record("Play HTTP ${r.code}")
                if (r.code != 200) {
                    Log.w(TAG, "control $op: HTTP ${r.code}")
                    AppLog.line("LINK", "Roon refused $op: HTTP ${r.code}", anomaly = true)
                    if (running && (op == "play" || op == "pause" || op == "stop")) host.onControlLost(this, op)
                }
            } catch (e: IOException) {
                AppLog.line("LINK", "$op not sent: Rouen didn't answer (${e.javaClass.simpleName})", anomaly = true)
                if (running) { host.onControlLost(this, op, disconnected = true); host.onUnreachable() }
            }
        }
    }

    /**
     * The quality setting changed: hello again now, when it differs from the one Rouen has (Rouen
     * applies it from the next session Roon starts). Not waiting for the long poll to come back.
     */
    fun qualityChanged() {
        if (!running || sentQuality == null || quality() == sentQuality) return
        submit(housekeeping) { if (!hello()) needHello = true }
    }

    private fun submit(pool: ExecutorService, job: () -> Unit) {
        try {
            pool.execute {
                try {
                    if (pool !== controls) job()
                    else if (running) reports.withForward { if (running) job() }
                } catch (e: IOException) {
                    Log.w(TAG, "Rouen unreachable: ${e.message}")
                }
            }
        } catch (e: RejectedExecutionException) {
            // The link has stopped (the service is ending): there is no one left to send this for.
        }
    }

    /** Hello: (re)starts this phone's player in Rouen. False when Rouen did not take it. */
    @Synchronized
    private fun hello(verify: Boolean = false): Boolean {
        if (!running) return false
        val q = quality()
        val body = helloBody(identify(), name, q, verify)
        val r = reports.withForward { api.post("/api/phone/hello", body, REQUEST_MS) }
        if (r.code == 410 && running) { stop(); host.onReplaced(this); return false }
        if (r.code != 200) {
            Log.i(TAG, "hello: HTTP ${r.code}" + if (r.code == 401) " (not logged in yet)" else "")
            AppLog.line("LINK", "hello refused: HTTP ${r.code}" + if (r.code == 401) " (not logged in yet)" else if (r.code == 503) " (Rouen has no Roon Core)" else "", anomaly = r.code != 401)
            return false
        }
        val j = r.json() ?: return false
        if (!running) return false
        contact = SystemClock.elapsedRealtime()
        if (j.optBoolean("phone_play")) api.phonePlay = true
        fast = j.optBoolean("resume_play")
        epoch = j.optString("epoch")
        registration.incrementAndGet()
        sampleGeneration.incrementAndGet()
        frames.reset()
        after = j.optLong("seq", 0L)
        needHello = false
        sentQuality = q
        Log.i(TAG, "hello: ${j.optString("zone_name")}, seq $after")
        AppLog.line("LINK", "hello: quality $q, seq $after, Rouen sees this phone " + (if (j.optBoolean("away")) "away (over the tailnet)" else "at home") +
            ", Rouen's tailnet address ${if (j.isNull("away_address")) "none" else "given"}" +
            (j.optJSONObject("open")?.let { ", playing session ${it.optLong("session")} to it" } ?: ""))
        if (running) host.onHello(this, j)
        // A session Roon is already playing to this phone (the app restarted mid-album): picked up again. Marked as
        // Rouen's own memory of it, not Roon starting it now: it doesn't take the player from the phone's own play.
        j.optJSONObject("open")?.let { if (running) host.onCommand(this, it.put("replay", true).put("zone", j.optJSONObject("zone"))) }
        return true
    }

    private fun commandLoop() {
        while (running) {
            try {
                if (needHello && !hello()) { nap(RETRY_MS); continue }
                retry.drainPermits()
                val token = registration.get()
                val r = api.get("/api/phone/commands?device_id=$deviceId&link_id=$linkId&after=$after&wait=$WAIT_MS${epochQuery()}", WAIT_MS + 10_000)
                if (token != registration.get()) continue
                if (!running) return
                when (r.code) {
                    200 -> { contact = SystemClock.elapsedRealtime(); take(r.json(), token) }
                    410 -> {
                        AppLog.line("LINK", "Another player took over this phone")
                        stop()
                        host.onReplaced(this)
                    }
                    409 -> { AppLog.line("LINK", "Rouen asks for hello again (it restarted, or forgot this phone)"); needHello = true }
                    401 -> { needHello = true; nap(RETRY_MS) }
                    else -> nap(RETRY_MS)
                }
            } catch (e: IOException) {
                if (running) host.onUnreachable()
                nap(RETRY_MS)
            } catch (e: RuntimeException) {
                // Never let the poll die over one bad answer: say so in the log and carry on.
                Log.w(TAG, "commands", e)
                AppLog.line("LINK", "commands: ${e.javaClass.simpleName}: ${e.message}", anomaly = true)
                nap(RETRY_MS)
            }
        }
    }

    /** The answer's commands, in order, each once; then the answer's seq is where the next poll starts. */
    @Synchronized private fun take(j: JSONObject?, token: Long) {
        if (j == null || token != registration.get()) return
        var last = after
        val cmds = j.optJSONArray("commands")
        if (cmds != null) {
            for (i in 0 until cmds.length()) {
                val c = cmds.optJSONObject(i) ?: continue
                val seq = c.optLong("seq", 0L)
                if (seq != 0L && seq <= last) continue
                if (!running) return
                AppLog.line("LINK", "command ${c.optString("op")}, seq $seq" +
                    (if (c.has("session")) ", session ${c.optLong("session")}" else "") +
                    (if (c.has("play")) if (c.optBoolean("play", true)) ", play" else ", paused" else "") +
                    (if (c.has("gain")) ", gain ${c.optDouble("gain")}" else ""))
                host.onCommand(this, c)
                if (seq > last) last = seq
            }
        }
        after = if (j.has("seq")) maxOf(last, j.optLong("seq", last)) else last
    }

    private val sampleGeneration = java.util.concurrent.atomic.AtomicLong()
    fun streamOpened() {
        frames.reset()
        sampleGeneration.incrementAndGet()
        watch.refresh()
    }

    fun reconcileSkip() {
        // Read the outstanding commands without replaying the current session.
        watch.refresh()
        catchUp(after)
    }

    private fun readNow(after: String? = null): JSONObject? {
        if (!running) return null
        val path = "/api/phone/now?device_id=$deviceId&link_id=$linkId&watch=1" + (after?.let { "&after=$it" } ?: "")
        return try {
            val r = api.get(path, REQUEST_MS)
            if (r.code == 200) r.json() else null
        } catch (e: IOException) {
            Log.w(TAG, "now: ${e.message}")
            null
        }
    }

    private fun nowLoop() {
        var answer: JSONObject? = null
        var generation = sampleGeneration.get()
        try {
            while (running) {
                if (!host.sessionOpen() || frames.active(SystemClock.elapsedRealtime())) {
                    answer = watch.next(null, idle = true)
                    continue
                }
                if (generation != sampleGeneration.get()) answer = null
                generation = sampleGeneration.get()
                val sample = answer ?: readNow()
                if (!running) return
                if (generation != sampleGeneration.get()) {
                    answer = null
                    continue
                }
                if (frames.active(SystemClock.elapsedRealtime())) { answer = null; continue }
                if (sample != null && host.sessionOpen()) showNow(sample, generation)
                answer = watch.next(sample)
            }
        } catch (_: InterruptedException) {
            // stop() interrupts the wait and shuts down the watch worker.
        }
    }

    private fun showNow(j: JSONObject, generation: Long) {
        if (generation != sampleToken() || !running) return
        val key = if (j.isNull("image_key")) "" else j.optString("image_key", "")
        val lastArt = cover?.takeIf { it.first == key }?.second
        val updateCover = host.onNow(this, generation, j, lastArt)
        if (key.isNotEmpty() && lastArt == null && loading.getAndSet(key) != key) submit(covers) {
            try {
                if (!running || loading.get() != key) return@submit
                PageImages.cover(api, key, 512, IMAGE_MS)?.let {
                    cover = key to it
                    if (running) updateCover(it)
                }
            } finally { loading.compareAndSet(key, null) }
        }
    }

    private fun nap(ms: Long) {
        try {
            retry.tryAcquire(ms, TimeUnit.MILLISECONDS)
        } catch (e: InterruptedException) {
            // Interrupted by stop(): the loop checks `running` next and ends.
        }
    }

    companion object {
        // Both APKs share this source. Report the package actually running the player.
        internal fun helloBody(body: JSONObject, name: String, quality: String, verify: Boolean): JSONObject =
            body.put("name", name).put("quality", quality).put("startup", true)
                .put("android", JSONObject().put("package_name", BuildConfig.APPLICATION_ID)
                    .put("version", BuildConfig.VERSION_NAME).put("version_code", BuildConfig.VERSION_CODE))
                .apply { if (verify) put("verify", true) }

        private const val TAG = "RouenLink"
        private const val WAIT_MS = 25_000
        private const val REQUEST_MS = 10_000
        private const val IMAGE_MS = 15_000
        private const val RETRY_MS = 5_000L
    }
}

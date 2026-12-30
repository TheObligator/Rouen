package app.rouen.android

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.os.Handler
import android.os.Looper
import android.webkit.CookieManager
import org.json.JSONException
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.util.concurrent.Executors

/**
 * Downloads albums from Rouen to the phone, one at a time (dev/design/android-app.md §4.19, v1.9.72-t28), as
 * Mandarin's DownloadWorker does: the album's tracks from Rouen (GET /api/phone/album), each track in turn
 * (GET /api/phone/album/file), each to a .part file first that resumes where it stopped, taking its name only when
 * whole, then its cover. A cover that doesn't come stops nothing, and is asked for again when the app is next opened
 * ([DownloadPlan.steps], v1.9.72-t31). Wi-Fi only by default; on mobile data it waits for Wi-Fi. When Rouen can't be
 * reached it tries again a minute later. It runs while the app's process does; an album left part way goes on when
 * the app is next opened ([resumeAll], from MainActivity).
 *
 * Only Rouen's own files: an album Rouen can't find in /music (TIDAL, Qobuz) is refused there, and says so here.
 */
object Downloader {
    /** Called on the main thread whenever an album's state moves: the page hears (MainActivity). */
    @Volatile var changed: (() -> Unit)? = null

    /** The app, for the downloads' notification ([DownloadService]); kept by the first call that has it. */
    @Volatile private var app: Context? = null
    /** One download at a time; a removal doesn't wait behind them ([DownloadLine], v1.9.72-t30). */
    private val line = DownloadLine(Executors.newSingleThreadScheduledExecutor { r -> Thread(r, "rouen-downloads").apply { isDaemon = true } },
        busy = { if (!PlaybackBridge.standalone) app?.let { DownloadService.hold(it) } },
        idle = { if (!PlaybackBridge.standalone) app?.let { DownloadService.release(it) } })
    private val main = Handler(Looper.getMainLooper())
    private val queued = LinkedHashSet<String>()
    @Volatile private var watching = false

    private open class Refused(message: String) : Exception(message)
    /** Rouen hasn't the album in /music (TIDAL, Qobuz): not one to keep, even as "not downloaded" (v1.9.72-t30). */
    private class NotLocal(message: String) : Refused(message)

    private val optional = TransferScope()
    internal fun preempt() = optional.invalidate()

    enum class LiveReserve { BUSY, WARMING, READY }

    /** Live playback reserve state, updated by PlayerService so background caching never starves live audio. */
    @Volatile internal var liveReserve: () -> LiveReserve = { LiveReserve.READY }

    private fun waitForLiveReserve(stale: () -> Boolean): Boolean {
        while (!stale()) {
            if (liveReserve() == LiveReserve.READY) return true
            try {
                Thread.sleep(250)
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
                return false
            }
        }
        return false
    }

    @Volatile private var generation = 0L
    private var retryAfter = 0L
    private var requested: LastTrack? = null
    private var route: Api? = null
    private var requestedZone = ""
    private var waitingForEnd = false

    /** Reuse the existing transfer line and give the queue priority over filling the album. */
    @Synchronized internal fun cacheCurrent(c: Context, api: Api, song: LastTrack, zone: String, bufferedToEnd: Boolean) {
        if (song.album.isBlank() || song.artist.isBlank() || song.title.isBlank()) return
        val wifiOnly = Prefs.choice(c, PhoneChoices.DOWNLOAD_WIFI_ONLY) as Boolean
        if (wifiOnly && metered(c)) return
        if (route === api && song.matches(requested) &&
            (song.occurrence.isEmpty() || requested?.occurrence == song.occurrence) && (zone.isBlank() || zone == requestedZone) &&
            android.os.SystemClock.elapsedRealtime() < retryAfter && !(waitingForEnd && bufferedToEnd)) return
        waitingForEnd = false
        route = api
        requested = song
        requestedZone = zone
        retryAfter = Long.MAX_VALUE
        preempt()
        val token = ++generation
        val context = c.applicationContext
        app = context
        val key = DownloadPlan.cacheKey(api.server, song.album, song.artist)
        line.run(key) {
            var checkNetwork = 0L
            fun stale(): Boolean {
                if (token != generation || Prefs.server(context) != api.server || synchronized(queued) { queued.isNotEmpty() }) return true
                val now = android.os.SystemClock.elapsedRealtime()
                if (wifiOnly && now >= checkNetwork) {
                    if (metered(context)) return true
                    checkNetwork = now + 1000
                }
                return false
            }
            val root = DownloadStore.cacheRoot(context)
            val albums = mutableMapOf<String, DownloadStore.Album?>()
            fun albumFor(t: LastTrack): DownloadStore.Album? {
                val id = DownloadPlan.cacheKey(api.server, t.album, t.artist)
                if (id in albums) return albums[id]
                albums[id] = null
                if (DownloadStore.find(context, DownloadPlan.key(t.album, t.artist))?.state == "done") return null
                val dir = File(root, id)
                val prior = DownloadStore.read(dir)
                if (prior != null && prior.key == id && prior.state == "done" &&
                    prior.tracks.all { File(dir, it.file).length() > 0 } && DownloadStore.resumeTrack(prior, t) != null)
                    return prior.also { albums[id] = it }
                val draft = DownloadStore.Album(id, t.album, t.artist, t.image, "opus", "downloading",
                    emptyList(), "", System.currentTimeMillis(), dir)
                val album = tracksOf(context, api, draft)
                if (stale()) return null
                if (prior == null || prior.key != id || prior.tracks.map { it.title to it.length } !=
                    album.tracks.map { it.title to it.length } || prior.imageKey != t.image) dir.deleteRecursively()
                DownloadStore.save(album)
                albums[id] = album
                return album
            }
            fun ensure(a: DownloadStore.Album, track: DownloadStore.Track): Boolean =
                File(a.dir, track.file).length() > 0 || fetchAutomatic(api, a, track, ::stale)
            fun prioritize(t: LastTrack): Boolean {
                if (!waitForLiveReserve(::stale)) return false
                return try {
                    if (DownloadStore.resumeFile(context, api.server, t, false) != null) return true
                    val album = albumFor(t) ?: return false
                    val track = DownloadStore.resumeTrack(album, t) ?: return false
                    ensure(album, track)
                } catch (_: NotLocal) {
                    false
                } catch (e: Exception) {
                    AppLog.line("DOWNLOAD", "Queue track unavailable: ${e.javaClass.simpleName}")
                    false
                }
            }
            try {
                // Never spend bandwidth on queue files while the current
                // track is still incomplete. A stream can fill between polls.
                val complete = prioritize(song)
                ResumeTrace.record("Current file complete=$complete stream buffered to end=$bufferedToEnd")
                if (!complete && !bufferedToEnd) {
                    synchronized(this) { if (generation == token) waitingForEnd = true }
                    return@run
                }
                if (!waitForLiveReserve(::stale)) return@run
                val next = if (zone.isBlank()) null else runCatching {
                    val path = "/api/queue?cache=1&zone=" + java.net.URLEncoder.encode(zone, "UTF-8")
                    SongCache.upcoming(song, api.get(path, 7000).json())
                }.getOrNull()
                if (stale()) return@run
                if (next != null) {
                    SongCache.prune(root, api.server, song, next)
                    next.forEachIndexed { index, item ->
                        if (stale()) return@run
                        val ready = prioritize(item)
                        ResumeTrace.record("Queue +${index + 1} file complete=$ready")
                    }
                } else {
                    // A missing queue should not evict both upcoming tracks on reconnect.
                    val before = SongCache.before(root, key)
                    root.listFiles()?.filter { it.name != key && it.name != before }?.sortedByDescending { it.lastModified() }
                        ?.drop(2)?.forEach { it.deleteRecursively() }
                }
                val album = albums[key] ?: return@run
                if (album.state == "done" || stale()) return@run
                val order = DownloadPlan.cacheOrder(album.tracks.map { it.title }, song.title)
                if (order.isEmpty()) return@run
                for (index in order) {
                    if (stale() || !ensure(album, album.tracks[index])) return@run
                }
                runCatching { cover(api, album) }
                DownloadStore.save(album.copy(state = "done", tracks = album.tracks.map { it.copy(done = true) }))
            } catch (e: Exception) {
                AppLog.line("DOWNLOAD", "Current album unavailable: ${e.javaClass.simpleName}")
            } finally {
                synchronized(this) {
                    if (generation == token) retryAfter = android.os.SystemClock.elapsedRealtime() + 60_000
                }
            }
        }
    }

    /** Download the album (again, if it failed before). Throws [IOException] when it can't be kept on the phone. */
    fun start(c: Context, title: String, artist: String, imageKey: String): DownloadStore.Album {
        val app = c.applicationContext
        this.app = app
        val key = DownloadPlan.key(title, artist)
        val had = DownloadStore.find(app, key)
        val a = when {
            had == null -> DownloadStore.Album(key, title, artist, imageKey, Prefs.choice(app, PhoneChoices.DOWNLOAD_QUALITY) as String,
                "queued", emptyList(), "", System.currentTimeMillis(), DownloadStore.newDir(app, key))
            had.state == "failed" -> had.copy(state = "queued", error = "")
            else -> had
        }
        DownloadStore.save(a)
        AppLog.line("DOWNLOAD", "asked for \"${a.title}\" (${a.quality})")
        enqueue(app, key)
        tell()
        return a
    }

    /** Every album left part way, on its way again (the app opened, Wi-Fi back). Read off the main thread. */
    fun resumeAll(c: Context) {
        val app = c.applicationContext
        this.app = app
        line.then { for (a in DownloadStore.all(app)) if (a.state != "done" && a.state != "failed" || needsCover(a)) enqueue(app, a.key) }
    }

    /**
     * The album gone from the phone: at once, unless it is the one downloading, which stops first (between two reads)
     * and goes once its download lets go of its files. Until v1.9.72-t30 every removal waited on the download thread,
     * behind whatever album was downloading.
     */
    fun remove(c: Context, key: String) {
        val app = c.applicationContext
        synchronized(queued) { queued.remove(key) }
        line.remove(key) {
            DownloadStore.remove(app, key)
            AppLog.line("DOWNLOAD", "an album removed from the phone")
            tell()
        }
    }

    private fun enqueue(app: Context, key: String) {
        synchronized(queued) { if (!queued.add(key)) return }
        line.asked(key)
        line.run(key) { run(app, key) }
    }

    private fun later(app: Context, key: String) {
        synchronized(queued) { if (!queued.add(key)) return }
        line.later(key, 60) { run(app, key) }
    }

    private fun tell() { main.post { changed?.invoke() } }

    private fun set(a: DownloadStore.Album, state: String, error: String): DownloadStore.Album {
        val b = a.copy(state = state, error = error)
        try { DownloadStore.save(b) } catch (e: IOException) {
            AppLog.line("DOWNLOAD", "\"${a.title}\" couldn't be kept: ${e.message}", anomaly = true)
        }
        tell()
        return b
    }

    private fun run(app: Context, key: String) {
        synchronized(queued) { queued.remove(key) }
        var a = DownloadStore.find(app, key) ?: return
        if (line.cancelled(key)) return
        val wifiOnly = Prefs.choice(app, PhoneChoices.DOWNLOAD_WIFI_ONLY) as Boolean
        if (a.state == "done") {
            // Whole, but for its cover (v1.9.72-t31): one more look, quietly; it stays done whatever comes of it.
            val way = Away.active(app) ?: return
            if (!needsCover(a) || wifiOnly && metered(app)) return
            try { cover(Api(way.base, CookieManager.getInstance(), PageRelay.loginBase(way.base), way.server), a); tell() }
            catch (e: IOException) { coverFailed(a, e) }
            return
        }
        if (wifiOnly && metered(app)) {
            set(a, "waiting", "Waiting for Wi-Fi")
            watchForWifi(app)
            return
        }
        val way = Away.active(app)
        if (way == null) { set(a, "waiting", "Waiting for Rouen"); later(app, key); return }
        val api = Api(way.base, CookieManager.getInstance(), PageRelay.loginBase(way.base), way.server)
        try {
            a = set(a, "downloading", "")
            if (a.tracks.isEmpty()) {
                a = tracksOf(app, api, a)
                DownloadStore.save(a)
            }
            fun tracks(): Boolean {
                for (t in a.tracks) {
                    if (t.done) continue
                    DownloadService.say(app, "Downloading \"${a.title}\": ${a.doneCount + 1} of ${a.tracks.size}")
                    if (!fetch(api, a, t)) return false   // removed part way
                    a = a.copy(tracks = a.tracks.map { if (it.n == t.n) it.copy(done = true) else it })
                    DownloadStore.save(a)
                    tell()
                }
                return true
            }
            if (!DownloadPlan.steps(::tracks, { cover(api, a) }, { coverFailed(a, it) })) return
            set(a, "done", "")
            AppLog.line("DOWNLOAD", "\"${a.title}\" is on the phone: ${a.tracks.size} tracks")
        } catch (e: NotLocal) {
            DownloadStore.remove(app, key)
            AppLog.line("DOWNLOAD", "\"${a.title}\" is not one of Rouen's own files: not downloaded, and not kept", anomaly = true)
            tell()
        } catch (e: Refused) {
            set(a, "failed", e.message ?: "Rouen refused it")
            AppLog.line("DOWNLOAD", "\"${a.title}\" refused: ${e.message}", anomaly = true)
        } catch (e: JSONException) {
            set(a, "failed", "Rouen's answer couldn't be read")
        } catch (e: IOException) {
            if (line.cancelled(key)) return
            set(a, "waiting", "Rouen couldn't be reached; trying again")
            AppLog.line("DOWNLOAD", "\"${a.title}\" stopped: ${e.javaClass.simpleName}: ${e.message}; again in a minute", anomaly = true)
            later(app, key)
        }
    }

    /** Whole, but without the cover it has: asked for again when the app is next opened. */
    private fun needsCover(a: DownloadStore.Album): Boolean =
        a.state == "done" && a.imageKey.isNotEmpty() && !File(a.dir, "cover.jpg").isFile

    /** The album's cover, Roon's through Rouen, unless it has it. Throws [IOException] when it doesn't come. */
    private fun cover(api: Api, a: DownloadStore.Album) {
        val cover = File(a.dir, "cover.jpg")
        if (cover.isFile || a.imageKey.isEmpty()) return
        PageImages.cover(api, a.imageKey, 600, 30_000)?.let { cover.writeBytes(it) }
    }

    private fun coverFailed(a: DownloadStore.Album, e: IOException) {
        AppLog.line("DOWNLOAD", "\"${a.title}\": its cover didn't come (${e.javaClass.simpleName}: ${e.message}); the tracks don't wait for it",
            anomaly = true)
    }

    /** The album's tracks as Rouen gives them, within the size limit. */
    private fun tracksOf(app: Context, api: Api, a: DownloadStore.Album): DownloadStore.Album {
        val r = api.get("/api/phone/album?" + DownloadPlan.query(a.title, a.artist), 60_000)
        val j = r.json()
        val why = j?.optString("error")?.ifEmpty { null } ?: "Rouen answered ${r.code}"
        if (r.code == 404) throw NotLocal(why)
        if (r.code != 200 || j == null) throw Refused(why)
        val ts = j.getJSONArray("tracks")
        val tracks = (0 until ts.length()).map { i ->
            val t = ts.getJSONObject(i)
            val n = t.getInt("n")
            val ext = t.optString("ext")
            DownloadStore.Track(n, t.optString("title"), t.optInt("disc", 1), t.optInt("track"), t.optInt("length"),
                t.optLong("bytes"), ext, DownloadPlan.trackName(n, ext, a.quality), false)
        }
        if (tracks.isEmpty()) throw Refused("Rouen has no tracks for it")
        val limit = Prefs.choice(app, PhoneChoices.DOWNLOAD_LIMIT_GB) as Int
        val need = DownloadPlan.estimate(tracks.map { it.bytes }, tracks.map { it.length }, a.quality)
        if (!DownloadPlan.fits(limit, DownloadStore.used(app), need)) throw Refused("It would take the downloads past the $limit GB limit")
        return a.copy(tracks = tracks)
    }

    /** Automatic background cache fetch that immediately yields the connection when live playback gets low on buffer. */
    private fun fetchAutomatic(api: Api, a: DownloadStore.Album, t: DownloadStore.Track, stale: () -> Boolean): Boolean {
        while (!stale()) {
            if (!waitForLiveReserve(stale)) return false
            val result = fetch(api, a, t, stale, yieldWhenBusy = true)
            if (result == FetchResult.DONE) return true
            if (result == FetchResult.STOPPED) return false
        }
        return false
    }

    private enum class FetchResult { DONE, STOPPED, YIELDED }

    /** Track [t] into its file; false when the album was removed part way. */
    private fun fetch(api: Api, a: DownloadStore.Album, t: DownloadStore.Track, stale: () -> Boolean = { false }): Boolean =
        fetch(api, a, t, stale, yieldWhenBusy = false) == FetchResult.DONE

    private fun fetch(
        api: Api,
        a: DownloadStore.Album,
        t: DownloadStore.Track,
        stale: () -> Boolean,
        yieldWhenBusy: Boolean
    ): FetchResult {
        val file = File(a.dir, t.file)
        val part = File(a.dir, t.file + ".part")
        val range = DownloadPlan.range(part.length(), a.quality)
        if (yieldWhenBusy) {
            val estimate = DownloadPlan.estimate(listOf(t.bytes), listOf(t.length), a.quality)
            if (a.dir.usableSpace < estimate + 128L * 1024 * 1024) return FetchResult.STOPPED
        }
        val conn = api.download("/api/phone/album/file?" + DownloadPlan.query(a.title, a.artist) + "&n=${t.n}&quality=${a.quality}", range, if (yieldWhenBusy) 12_000 else 120_000)
        val ticket = if (yieldWhenBusy) optional.begin { conn.disconnect() } else null
        try {
            if (ticket != null && (ticket.stale || liveReserve() == LiveReserve.BUSY)) return FetchResult.YIELDED
            val answer = DownloadPlan.answer(conn.responseCode, range)
            if (answer == DownloadPlan.Answer.FAIL) {
                val why = conn.errorStream?.bufferedReader()?.use { it.readText() }
                throw if (conn.responseCode in 400..499) Refused("Rouen refused track ${t.n}: " + (why ?: conn.responseCode.toString()).take(200))
                else IOException("Rouen answered ${conn.responseCode} for track ${t.n}")
            }
            if (answer != DownloadPlan.Answer.WHOLE) {
                conn.inputStream.use { input ->
                    FileOutputStream(part, answer == DownloadPlan.Answer.APPEND).use { out ->
                        val buf = ByteArray(64 * 1024)
                        while (true) {
                            if (stale() || line.cancelled(a.key)) return FetchResult.STOPPED
                            if (ticket != null && (ticket.stale || liveReserve() == LiveReserve.BUSY)) return FetchResult.YIELDED
                            val n = input.read(buf)
                            if (n < 0) break
                            out.write(buf, 0, n)
                        }
                    }
                }
            }
        } catch (e: IOException) {
            if (ticket?.stale == true) return FetchResult.YIELDED
            throw e
        } finally {
            ticket?.finish()
            conn.disconnect()
        }
        // A disconnected stream may return EOF instead of throwing.
        if (ticket?.stale == true) return FetchResult.YIELDED
        if (stale() || line.cancelled(a.key)) return FetchResult.STOPPED
        if (part.length() <= 0) throw IOException("Empty track response")
        if (!part.renameTo(file)) throw IOException("track ${t.n} couldn't be kept")
        return FetchResult.DONE
    }

    private fun metered(app: Context): Boolean =
        (app.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager).isActiveNetworkMetered

    /** On Wi-Fi again (a network that isn't metered), what waited for it goes on. */
    private fun watchForWifi(app: Context) {
        if (watching) return
        watching = true
        val cm = app.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        cm.registerDefaultNetworkCallback(object : ConnectivityManager.NetworkCallback() {
            override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) {
                if (caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)) resumeAll(app)
            }
        })
    }
}

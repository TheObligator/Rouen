package app.rouen.android

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.os.Handler
import android.os.SystemClock
import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.Player
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.util.UnstableApi
import androidx.media3.session.LibraryResult
import androidx.media3.session.MediaLibraryService.LibraryParams
import androidx.media3.session.MediaLibraryService.MediaLibrarySession
import androidx.media3.session.MediaSession
import androidx.media3.session.SessionResult
import androidx.media3.session.SessionError
import com.google.common.collect.ImmutableList
import com.google.common.util.concurrent.Futures
import com.google.common.util.concurrent.ListenableFuture
import com.google.common.util.concurrent.SettableFuture
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.util.concurrent.Callable
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit

/**
 * Android Auto (dev/design/android-app.md §4.24, v1.9.72-t81; the owner, 2026-11-03: "add Android auto support to the
 * app Mandarin has this"), after Mandarin's PhonePlayerService.Library. What the car's media screen lists ([CarTree])
 * and what a tap on it plays:
 *
 *  - an album or a playlist of Rouen's: Roon is asked to play it to the phone's own Roon zone ("Rouen <phone>"), with
 *    Rouen's /api/play and /api/playlist/play, as the page does. Roon then opens a session on the phone (§4.23), and the
 *    tap's answer is that session's item, so the car shows Roon's track and its buttons go to Roon as they always do;
 *  - a downloaded album: the phone's own copy, always (the owner: "From the phone's copy"), as LocalPlay plays it.
 *
 * The player ([RoonPlayer]) takes no items from the car: they are what it already holds once Roon or LocalPlay has
 * started. Covers go as bytes (Android Auto can't open Rouen's addresses), four at a time, eight seconds for a list.
 * Everything that asks Rouen runs off the main thread; LocalPlay runs on it.
 */
@OptIn(UnstableApi::class)
class CarLibrary(
    private val context: Context,
    private val api: () -> Api?,
    private val local: LocalPlay,
    private val main: Handler,
    /** The item the phone's player holds now (main thread). */
    private val current: () -> MediaItem?,
    private val onBrowse: () -> Unit,
    private val refresh: () -> Unit,
    private val starting: (Boolean) -> Unit,
) : CarControls() {

    // Threads that end when idle, so a service that stops leaves none behind. A tap has its own, never behind a listing.
    private val browse = pool(2)
    private val taps = pool(1)
    private val localTaps = pool(1)   // Never wait behind a Roon request when going offline.
    private val covers = pool(4)
    /** What each listed id stands for, to play it by the names it was listed with. */
    private val rows = ConcurrentHashMap<String, CarTree.Row>()
    /** The library A–Z, read whole, kept a while. */
    @Volatile private var library: Pair<Long, List<CarTree.Row>>? = null
    /** Superseded by the next tap before a slow storage read can take over the player. Main thread only. */
    private var downloadTap: SettableFuture<MediaSession.MediaItemsWithStartPosition>? = null
    /** A tap on one of Rouen's albums, waiting for Roon to open its session on the phone. */
    @Volatile private var pending: SettableFuture<MediaSession.MediaItemsWithStartPosition>? = null
    /** When the car last asked for anything: the player stays up while it is in use (PlayerService.lifeIsOver). */
    @Volatile private var lastUsed = 0L

    /** The session the car browses (main thread). */
    @Volatile private var session: MediaLibrarySession? = null

    /**
     * The car is connected, or asked for something within [ms] (main thread). While Android Auto stays connected the
     * service must not stop: its session would be released under the car, and the car keeps the dead one.
     */
    fun inUse(now: Long, ms: Long): Boolean = (lastUsed != 0L && now - lastUsed < ms) ||
        session?.connectedControllers?.any { it.packageName in CARS } == true

    /** Roon opened a session on the phone (PlayerService, main thread): a tap waiting for it is answered. */
    fun cancelTap() {
        pending?.cancel(false)
        pending = null
        downloadTap?.cancel(false)
        downloadTap = null
    }

    fun opened(item: MediaItem?) {
        val f = pending ?: return
        pending = null
        if (item != null) f.set(MediaSession.MediaItemsWithStartPosition(listOf(item), 0, C.TIME_UNSET))
        else f.setException(IllegalStateException("no session item"))
    }

    override fun checkAlbum(title: String, artist: String, done: (AlbumState) -> Unit) {
        browse.execute {
            val state = runCatching {
                val a = api() ?: return@runCatching AlbumState.UNKNOWN
                val path = "/api/library/add?title=${android.net.Uri.encode(title)}&artist=${android.net.Uri.encode(artist)}"
                val status = a.get(path, 5000).takeIf { it.code == 200 }?.json()?.optString("state")
                val known = AlbumState.fromLibrary(status)
                if (known != AlbumState.UNAVAILABLE) return@runCatching known
                // A radio offer can outlive a save. Consult it only for unsaved albums.
                val body = JSONObject().put("title", title).put("artist", artist).put("action", "service")
                val reply = a.post("/api/radio/album", body, 5000).takeIf { it.code == 200 }?.json()
                if (reply == null || !reply.has("service")) AlbumState.UNKNOWN else AlbumState.fromLibrary(status, reply.optString("service"))
            }.getOrDefault(AlbumState.UNKNOWN)
            main.post { done(state) }
        }
    }

    private var albumBusy = false

    override fun albumCommand(player: Player, action: String): ListenableFuture<SessionResult> {
        if (albumBusy) return Futures.immediateFuture(SessionResult(SessionError.ERROR_INVALID_STATE))
        albumBusy = true
        val f = SettableFuture.create<SessionResult>()
        fun finish(ok: Boolean) {
            albumBusy = false
            f.set(SessionResult(if (ok) SessionResult.RESULT_SUCCESS else SessionError.ERROR_IO))
        }
        val md = player.mediaMetadata
        val title = md.albumTitle?.toString().orEmpty()
        val artist = md.songArtist?.toString().orEmpty()
        val song = md.title?.toString().orEmpty()
        val key = if (local.on) local.state().optString("key") else null
        if (key != null && action == "skip") {
            if (local.advanceAlbum(key, false)) finish(true)
            else localTaps.execute {
                val next = runCatching {
                    val candidate = PlaybackBridge.albums(context).filter { it.state == "done" && it.key != key }.randomOrNull()
                    candidate?.let { PlaybackBridge.albums(context, it.key).firstOrNull() }
                }.getOrNull()
                val cover = next?.coverBytes()
                main.post {
                    finish(local.on && local.state().optString("key") == key &&
                        (local.advanceAlbum(key, false) || (next != null && local.add(next, null, false, cover) &&
                            local.advanceAlbum(key, false))))
                }
            }
            return f
        }
        if (action == "add") saveChanged(title, artist, AlbumState.SENDING)
        taps.execute {
            var saved = AlbumState.UNKNOWN
            val ok = runCatching {
                val a = api() ?: return@runCatching false
                val body = JSONObject().put("title", title).put("artist", artist)
                fun send(op: String) = a.post("/api/radio/album", body.put("action", op), 30000).json()
                if (action == "ban") {
                    body.put("zone", phoneZone(a) ?: return@runCatching false).put("song", song)
                    send("ban")?.optBoolean("ok") == true
                } else if (action == "add") {
                    val service = send("service")?.optString("service", "").orEmpty()
                    if (service != "tidal" && service != "qobuz") return@runCatching false
                    body.put("service", service).put("roon_only", true)
                    val result = a.post("/api/library/add", body, 30000).json()
                    saved = AlbumState.fromLibrary(result?.optString("state"))
                    result?.optBoolean("ok") == true && (saved == AlbumState.SAVED || saved == AlbumState.WAITING)
                } else if (key != null) send("block")?.optBoolean("ok") == true
                else {
                    body.put("zone", phoneZone(a) ?: return@runCatching false)
                    send(if (action == "skip") "skip" else "remove")?.optBoolean("ok") == true
                }
            }.getOrDefault(false)
            main.post {
                if (action == "add") saveChanged(title, artist, if (ok) saved else AlbumState.AVAILABLE)
                finish(ok && (key == null || action == "add" || local.advanceAlbum(key, true)))
            }
        }
        return f
    }

    override fun onConnect(session: MediaSession, controller: MediaSession.ControllerInfo): MediaSession.ConnectionResult {
        if (controller.packageName in CARS || session.isAutoCompanionController(controller) || session.isAutomotiveController(controller)) {
            AppLog.line("CAR", "Controller connected")
            Away.carReady(context)
            onBrowse()
        }
        return super.onConnect(session, controller)
    }

    override fun onGetLibraryRoot(
        session: MediaLibrarySession, browser: MediaSession.ControllerInfo, params: LibraryParams?
    ): ListenableFuture<LibraryResult<MediaItem>> {
        lastUsed = SystemClock.elapsedRealtime()
        this.session = session
        if (browser.packageName in CARS || params?.isRecent == true) {
            AppLog.line("CAR", "Controller connected")
            Away.carReady(context)
            onBrowse()
        }
        if (params?.isRecent == true) return Futures.immediateFuture(LibraryResult.ofItem(folder(RECENT, "Resume"), params))
        return Futures.immediateFuture(LibraryResult.ofItem(folder(CarTree.ROOT, "Rouen"), params))
    }

    override fun onGetChildren(
        session: MediaLibrarySession, browser: MediaSession.ControllerInfo, parentId: String,
        page: Int, pageSize: Int, params: LibraryParams?
    ): ListenableFuture<LibraryResult<ImmutableList<MediaItem>>> {
        lastUsed = SystemClock.elapsedRealtime()
        if (parentId == RECENT) {
            val result = SettableFuture.create<LibraryResult<ImmutableList<MediaItem>>>()
            awaitCurrent(session, displayOnly = true) { item ->
                result.set(LibraryResult.ofItemList(ImmutableList.copyOf(onePage(listOfNotNull(item), page, pageSize)), params))
            }
            return result
        }
        if (parentId == CarTree.ROOT) {
            if (params?.isRecent != true && browser.packageName in CARS) onBrowse()
            // Never queue the navigation tabs behind network lookups or cover downloads.
            val root = onePage(children(session, parentId), page, pageSize)
            return Futures.immediateFuture(LibraryResult.ofItemList(ImmutableList.copyOf(root), params))
        }
        val f = SettableFuture.create<LibraryResult<ImmutableList<MediaItem>>>()
        browse.execute {
            f.set(runCatching { LibraryResult.ofItemList(ImmutableList.copyOf(onePage(children(session, parentId), page, pageSize)), params) }
                .getOrElse { e ->
                    AppLog.line("CAR", "couldn't list $parentId: ${e.message}", anomaly = true)
                    LibraryResult.ofError(SessionError.ERROR_IO)
                })
        }
        return f
    }

    // A cold start has to join Roon before the server can validate the phone queue.
    // Only expose metadata here. Media3 sends Play separately.
    private fun awaitCurrent(session: MediaSession, displayOnly: Boolean = false, done: (MediaItem?) -> Unit) {
        onBrowse()
        val deadline = SystemClock.elapsedRealtime() + 8000
        var complete = false
        lateinit var listener: Player.Listener
        fun read() {
            if (complete) return
            val player = session.player
            val metadata = player.mediaMetadata
            if ((displayOnly || current() != null) && !metadata.title.isNullOrBlank()) {
                complete = true
                session.player.removeListener(listener)
                done(MediaItem.Builder().setMediaId(RESUME).setMediaMetadata(metadata.buildUpon()
                    .setIsBrowsable(false).setIsPlayable(true).build()).build())
            } else if (SystemClock.elapsedRealtime() >= deadline) {
                complete = true
                session.player.removeListener(listener)
                done(null)
            }
        }
        listener = object : Player.Listener {
            override fun onEvents(player: Player, events: Player.Events) = read()
            override fun onMediaMetadataChanged(mediaMetadata: MediaMetadata) = read()
        }
        session.player.addListener(listener)
        read()
        if (!complete) main.postDelayed({ read() }, 8000)
    }

    override fun onPlaybackResumption(
        mediaSession: MediaSession, controller: MediaSession.ControllerInfo
    ): ListenableFuture<MediaSession.MediaItemsWithStartPosition> {
        val result = SettableFuture.create<MediaSession.MediaItemsWithStartPosition>()
        awaitCurrent(mediaSession) { item ->
            if (item == null) result.setException(IllegalStateException("No phone session available"))
            else {
                val selected = if (local.on) current() ?: item else item
                result.set(MediaSession.MediaItemsWithStartPosition(listOf(selected), 0, mediaSession.player.currentPosition))
            }
        }
        return result
    }

    override fun onSetMediaItems(
        mediaSession: MediaSession, controller: MediaSession.ControllerInfo,
        mediaItems: MutableList<MediaItem>, startIndex: Int, startPositionMs: Long
    ): ListenableFuture<MediaSession.MediaItemsWithStartPosition> {
        lastUsed = SystemClock.elapsedRealtime()
        downloadTap?.cancel(false)
        downloadTap = null
        val id = mediaItems.firstOrNull()?.mediaId ?: ""
        if (id == RESUME) return onPlaybackResumption(mediaSession, controller)
        val (kind, rest) = CarTree.kind(id)
        return when (kind) {
            CarTree.DOWNLOAD -> playDownload(rest)
            // Played only by the names it was listed with: an offset alone may name another album by now.
            CarTree.ALBUM, CarTree.PLAYLIST -> rows[id]?.let { playOnRoon(kind, rest.toIntOrNull(), it) }
                ?: Futures.immediateFailedFuture(IllegalStateException("listed before the app restarted: list it again"))
            else -> Futures.immediateFailedFuture(IllegalArgumentException("not playable: $id"))
        }
    }

    /** Read the download and its cover on the tap worker. Only the player needs the main thread. */
    private fun playDownload(key: String): ListenableFuture<MediaSession.MediaItemsWithStartPosition> {
        val f = SettableFuture.create<MediaSession.MediaItemsWithStartPosition>()
        downloadTap = f
        pending?.cancel(false)
        pending = null
        localTaps.execute {
            if (f.isDone) return@execute
            val a = runCatching {
                if (key.startsWith("auto_")) DownloadStore.cached(context)?.takeIf { it.key == key }
                else PlaybackBridge.albums(context, key).firstOrNull()
            }.getOrNull()?.takeIf { it.state == "done" }
            val cover = a?.coverBytes()
            main.post {
                if (downloadTap !== f) return@post
                downloadTap = null
                if (f.isDone) return@post
                val item = if (a != null && local.play(a, 0, cover)) current() else null
                AppLog.line("CAR", if (item != null) "a downloaded album, from the phone" else "a downloaded album couldn't be played")
                if (item != null) f.set(MediaSession.MediaItemsWithStartPosition(listOf(item), 0, C.TIME_UNSET))
                else f.setException(IllegalStateException("not on the phone"))
            }
        }
        return f
    }

    /**
     * One of Rouen's albums or playlists, played by Roon to the phone's own zone. Answered when Roon opens the session
     * on the phone ([opened]), or failed after 20 seconds.
     */
    private fun playOnRoon(kind: String, offset: Int?, row: CarTree.Row): ListenableFuture<MediaSession.MediaItemsWithStartPosition> {
        if (offset == null) return Futures.immediateFailedFuture(IllegalArgumentException("no offset"))
        val f = SettableFuture.create<MediaSession.MediaItemsWithStartPosition>()
        pending?.setException(IllegalStateException("another album was asked for"))
        pending = f
        starting(true)
        f.addListener({ if (pending == null || pending === f) starting(false) }, { main.post(it) })
        taps.execute {
            val failed = runCatching {
                val a = awaitRegistration(f) ?: throw IllegalStateException("Rouen not reached")
                val direct = a.phonePlay
                val zone = if (direct) null else phoneZone(a) ?: throw IllegalStateException("the phone's zone isn't in Roon yet")
                // Given up on (20 seconds) or overtaken by another tap: Roon isn't asked late.
                if (f.isDone || api() !== a) return@execute
                val body = JSONObject().put("offset", offset).put("zone_or_output_id", zone).put("kind", "play_now")
                if (direct) body.put("phone_device", Prefs.deviceId(context))
                body.put("title", row.title)
                if (kind == CarTree.ALBUM) body.put("subtitle", row.subtitle)
                val path = if (kind == CarTree.ALBUM) "/api/play" else "/api/playlist/play"
                var r = a.post(path, body, 20_000)
                // Retry only a definite pre-dispatch refusal, never an ambiguous network failure.
                if (direct && r.code == 409 && r.json()?.optBoolean("joining") == true) {
                    a.get("/api/phone/resume?device_id=${Prefs.deviceId(context)}&wait=1", 3000)
                    if (f.isDone || api() !== a) return@execute
                    r = a.post(path, body, 20_000)
                }
                if (r.code !in 200..299) throw IllegalStateException("Rouen answered ${r.code}")
                AppLog.line("CAR", "Roon asked to play ${if (kind == CarTree.ALBUM) "an album" else "a playlist"} to the phone")
                main.post { if (pending === f && api() === a) refresh() }
                // Roon may play it in the session already open (no new "open" comes): with Roon's session on the
                // player, the tap is answered with it after a moment. The player keeps its item either way.
                main.postDelayed({
                    val now = current()
                    if (pending === f && now?.mediaId?.startsWith("rouen-session-") == true && !local.on) { pending = null; f.set(MediaSession.MediaItemsWithStartPosition(listOf(now), 0, C.TIME_UNSET)) }
                }, 3_000)
            }.exceptionOrNull()
            if (failed != null) main.post {
                AppLog.line("CAR", "couldn't play: ${failed.message}", anomaly = true)
                if (pending === f) { pending = null; f.setException(failed) }
            }
        }
        main.postDelayed({
            if (pending === f) { pending = null; f.setException(IllegalStateException("Roon didn't start it")) }
        }, 20_000)
        return f
    }

    /** The phone's own Roon zone, by the name Rouen's hello gave it; waited for a few seconds after a cold start. */
    private fun phoneZone(a: Api): String? {
        repeat(6) { i ->
            val name = Prefs.roonZone(context)
            if (name != null) {
                val zones = a.get("/api/zones", 10_000).json()?.optJSONArray("zones")
                if (zones != null) for (k in 0 until zones.length()) {
                    val z = zones.optJSONObject(k) ?: continue
                    val identity = if (z.has("phone_zone")) z.optString("phone_zone", "") else z.optString("display_name")
                    if (identity == name) return z.optString("zone_id").takeIf { it.isNotEmpty() }
                }
            }
            if (i < 5) Thread.sleep(minOf(1500L, 150L shl i))
        }
        return null
    }

    /** One level of the tree (off the main thread: it may ask Rouen). */
    private fun children(session: MediaLibrarySession, parentId: String): List<MediaItem> {
        val reached = api()?.takeIf { it.registered }
        val online = reached != null && Prefs.roonZone(context) != null
        if (parentId == CarTree.ROOT) {
            if (!online) whenOnline(session)
            return CarTree.root(online).map { (id, title) -> folder(id, title) }
        }
        if (parentId == CarTree.DOWNLOADS) return (listOfNotNull(DownloadStore.cached(context)) + PlaybackBridge.albums(context)).filter { it.state == "done" }
            .sortedBy { it.title.lowercase() }
            .map { d -> playable(CarTree.DOWNLOAD + d.key, d.title, d.artist, coverOf(File(d.dir, "cover.jpg")), MediaMetadata.MEDIA_TYPE_ALBUM) }
        // Rouen's folders: Rouen in reach and the phone's zone known (otherwise the root hides them). No sign-in is
        // asked for in the car (the owner, 2026-11-03): the phone's own, if Rouen has accounts, goes with each request.
        val a: Api = (if (online) reached else null) ?: return emptyList()
        return when {
            parentId == CarTree.RECENT -> albums(a, CarTree.albums(a.get("/api/home/history", 15_000).json()))
            parentId == CarTree.PICKS -> albums(a, CarTree.picks(a.get("/api/smart-picks", 15_000).json()))
            parentId == CarTree.RANDOM -> albums(a, CarTree.albums(a.get("/api/random-albums?count=20", 15_000).json()))
            parentId == CarTree.PLAYLISTS -> listed(a, CarTree.albums(a.get("/api/playlists", 15_000).json(), "playlists"),
                CarTree.PLAYLIST, MediaMetadata.MEDIA_TYPE_PLAYLIST)
            parentId == CarTree.LIBRARY -> CarTree.chunks(wholeLibrary(a)).map { c -> folder(c.id, c.title) }
            parentId.startsWith(CarTree.CHUNK) -> {
                val from = parentId.removePrefix(CarTree.CHUNK).toIntOrNull() ?: 0
                val all = wholeLibrary(a)
                listed(a, all.subList(from.coerceIn(0, all.size), minOf(from + CarTree.CHUNK_SIZE, all.size)),
                    CarTree.ALBUM, MediaMetadata.MEDIA_TYPE_ALBUM, cover = 150)
            }
            else -> emptyList()
        }
    }

    /** One page of a level, as the car asked for it (Android Auto asks for all of it at once). */
    private fun onePage(all: List<MediaItem>, page: Int, size: Int): List<MediaItem> {
        if (page <= 0 && size >= all.size) return all
        val from = page.toLong() * size
        return if (page < 0 || size <= 0 || from >= all.size) emptyList() else all.subList(from.toInt(), minOf(from + size, all.size.toLong()).toInt())
    }

    // Hello wakes both the root and an explicit tap. Register, then recheck to
    // cover hello arriving between children() and the main-thread callback.
    private var waitingRoot: MediaLibrarySession? = null
    private val registration = Object()

    private fun whenOnline(session: MediaLibrarySession) {
        main.post {
            waitingRoot = session
            if (api()?.registered == true) online()
        }
    }

    fun online() {
        synchronized(registration) { registration.notifyAll() }
        val session = waitingRoot ?: return
        waitingRoot = null
        runCatching { session.notifyChildrenChanged(CarTree.ROOT, CarTree.root(true).size + 1, null) }
    }

    private fun awaitRegistration(tap: ListenableFuture<*>): Api? {
        tap.addListener({ synchronized(registration) { registration.notifyAll() } }, { it.run() })
        val deadline = SystemClock.elapsedRealtime() + 12000
        synchronized(registration) {
            while (!tap.isDone) {
                api()?.takeIf { it.registered && Away.active(context)?.reach == Way.Reach.YES }?.let { return it }
                val left = deadline - SystemClock.elapsedRealtime()
                if (left <= 0) break
                registration.wait(left)
            }
        }
        return null
    }

    /** The library A–Z, fetched in parallel pages of 200 after learning total, kept ten minutes. */
    private fun wholeLibrary(a: Api): List<CarTree.Row> {
        library?.let { (at, kept) -> if (SystemClock.elapsedRealtime() - at < 10 * 60_000) return kept }
        val first = a.get("/api/library/albums?offset=0&count=200", 15_000)
        val firstJson = first.json()?.takeIf { first.code in 200..299 }
            ?: throw IllegalStateException("the library: Rouen answered ${first.code}")
        val all = ArrayList<CarTree.Row>(CarTree.albums(firstJson))
        val total = firstJson.optInt("total", all.size)
        if (total > 200) {
            val offsets = (200 until total step 200).toList()
            val jobs = offsets.map { off ->
                Callable {
                    val r = a.get("/api/library/albums?offset=$off&count=200", 15_000)
                    val j = r.json()?.takeIf { r.code in 200..299 }
                        ?: throw IllegalStateException("the library: Rouen answered ${r.code}")
                    CarTree.albums(j)
                }
            }
            for (future in covers.invokeAll(jobs)) all.addAll(future.get())
        }
        library = SystemClock.elapsedRealtime() to all
        return all
    }

    private fun albums(a: Api, list: List<CarTree.Row>): List<MediaItem> = listed(a, list, CarTree.ALBUM, MediaMetadata.MEDIA_TYPE_ALBUM)

    /**
     * Rows as playable items: disk-cached covers attach inline immediately, while uncached covers use
     * [CarCoverProvider] content URIs so Android Auto renders the list immediately without blocking 8 s.
     */
    private fun listed(a: Api, list: List<CarTree.Row>, prefix: String, type: Int, cover: Int = 300): List<MediaItem> {
        val warm = ArrayList<String>()
        val items = list.map { r ->
            val id = prefix + r.offset
            rows[id] = r
            val cached = if (r.imageKey.isNotEmpty()) runCatching { PageImages.cachedCover(a, r.imageKey) }.getOrNull() else null
            val uri = if (cached == null && r.imageKey.isNotEmpty()) {
                if (warm.size < 8) warm.add(r.imageKey)
                CarCoverProvider.uri(context, r.imageKey, cover)
            } else null
            playable(id, r.title, r.subtitle, cached, type, uri)
        }
        for (key in warm) {
            covers.execute { runCatching { PageImages.cover(a, key, cover, 8_000) } }
        }
        return items
    }

    private fun folder(id: String, title: String): MediaItem = MediaItem.Builder()
        .setMediaId(id)
        .setMediaMetadata(MediaMetadata.Builder()
            .setTitle(title).setIsBrowsable(true).setIsPlayable(false)
            .setMediaType(MediaMetadata.MEDIA_TYPE_FOLDER_ALBUMS).build())
        .build()

    /** Covers go as cached bytes or content:// URIs served by [CarCoverProvider]. */
    private fun playable(
        id: String, title: String, artist: String, art: ByteArray?, type: Int, artUri: android.net.Uri? = null
    ): MediaItem = MediaItem.Builder()
        .setMediaId(id)
        .setMediaMetadata(MediaMetadata.Builder()
            .setTitle(title).setArtist(artist).setAlbumTitle(title)
            .setIsBrowsable(false).setIsPlayable(true)
            .setMediaType(type)
            .apply {
                if (art != null) setArtworkData(art, MediaMetadata.PICTURE_TYPE_FRONT_COVER)
                else if (artUri != null) setArtworkUri(artUri)
            }
            .build())
        .build()

    private companion object {
        /** Android Auto, and Android Automotive's media app. */
        const val RECENT = "phone-recent"
        const val RESUME = "phone-resume"
        val CARS = setOf("com.google.android.projection.gearhead", "com.android.car.media")
    }

    private fun pool(n: Int) = ThreadPoolExecutor(n, n, 30, TimeUnit.SECONDS, LinkedBlockingQueue<Runnable>())
        .apply { allowCoreThreadTimeOut(true) }

    /** A downloaded album's cover, made small for the car. */
    private fun coverOf(f: File): ByteArray? = runCatching {
        PageImages.thumbnail(f) {
            val bmp = BitmapFactory.decodeFile(f.path, BitmapFactory.Options().apply { inSampleSize = 4 })
                ?: return@thumbnail null
            try {
                val out = ByteArrayOutputStream()
                if (bmp.compress(Bitmap.CompressFormat.JPEG, 85, out)) out.toByteArray() else null
            } finally {
                bmp.recycle()
            }
        }
    }.getOrNull()
}

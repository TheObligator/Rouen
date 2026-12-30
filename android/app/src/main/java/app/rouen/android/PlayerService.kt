package app.rouen.android

import android.app.PendingIntent
import android.content.Intent
import android.content.SharedPreferences
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import android.webkit.CookieManager
import android.widget.Toast
import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import java.util.concurrent.Executors
import androidx.media3.session.MediaConstants
import androidx.media3.session.MediaLibraryService
import androidx.media3.session.MediaLibraryService.MediaLibrarySession
import androidx.media3.session.MediaSession
import org.json.JSONObject

/**
 * The phone's player (dev/design/android-app.md §4.8–§4.10): this phone as a Roon zone, through Rouen.
 *
 * Rouen's commands ([PhoneLink]) drive ExoPlayer: `open` plays a session (one growing Ogg Opus or FLAC stream, of
 * unknown length), `pause`, `play`, `stop`, `volume`. What ExoPlayer does goes back as state reports, every second while
 * playing and on every change. The media session shows Roon's track and sends its buttons to Roon ([RoonPlayer]); it is
 * a library session, so Android Auto lists Rouen's albums and plays them ([CarLibrary], §4.24).
 *
 * Opus is decoded by the app's own libopus to float (LibopusAudioRenderer, from Mandarin's app), found by
 * DefaultRenderersFactory ahead of Android's 16-bit decoder.
 *
 * Home or away ([Away], §4.7): the link and the audio use the way to Rouen chosen now. On a switch the link says hello
 * again on the new address, and the player takes the session Roon sends: the same one is kept, what is buffered plays
 * on, and every load of audio from then on goes to the new address (each load's address is moved there as it opens).
 *
 * Lifetime: the service runs while the app is on screen, while a session is open (playing or paused), while the car's
 * screen is used, and for 15 minutes after the last of those; then it stops, and Rouen drops the phone's zone from Roon
 * once it stops polling (§4.9). The way to Rouen is followed, and the built-in Tailscale engine runs, only while it does.
 */
@OptIn(UnstableApi::class)
class PlayerService : MediaLibraryService(), PhoneLink.Host {

    companion object {
        private const val TAG = "RouenPlayer"
        private const val IDLE_MS = 15 * 60_000L
        private const val TICK_MS = 1_000L
        private const val STREAM_STALL_NUDGE_MS = 6_000L
        private const val CACHE_PAUSE_RESERVE_MS = 15_000L
        private const val CACHE_RESUME_RESERVE_MS = 30_000L

        @Volatile private var appVisible = false
        @Volatile private var lastVisible = 0L

        /** The service, while it is set up: the page's offline play reaches its player through it (§4.19). */
        @Volatile var current: PlayerService? = null
            private set

        /** The service is set up (the server screen stops the engine it started only when not). */
        @Volatile var running = false
            private set

        /** The phone is playing ([Away] keeps the engine ready at home only then). */
        @Volatile var playing = false
            private set

        /** The player in a line, kept each second on the main thread, for the app's log's snapshots (§4.13). */
        @Volatile internal var installState = "idle"
            private set

        @Volatile private var line: String? = null

        /** The player now, for AppLog's snapshot; null when it is not running. */
        fun snapshot(): String? = if (running) line ?: "running, no session yet" else null

        /** One of the app's screens on screen (true) or not. */
        fun setAppVisible(visible: Boolean) {
            appVisible = visible
            if (visible) current?.requestPreview()
            lastVisible = SystemClock.elapsedRealtime()
        }
    }

    private val main = Handler(Looper.getMainLooper())
    private var exo: ExoPlayer? = null
    private lateinit var output: ContinuousOutput
    private val focus by lazy { PlaybackFocus(this, main, { exo }) {
        exo?.pause()
        if (!local.on) pausedByPhone()
    } }
    private val players by lazy { StreamPlayers(this, buffer, streamGuard, { output }, { base }, { api },
        { Way.homeNetwork(baseKind, baseOnLan) }, { livePaused }, { liveStarving }) }
    private val cover by lazy { OutageCover(main, fileWork, cache::source, players::build, { output }) }
    private var roon: RoonPlayer? = null
    private var mediaSession: MediaLibrarySession? = null   // with Android Auto's screen, [car] (§4.24)
    private val car by lazy { CarLibrary(this, { api }, local, main, { exo?.currentMediaItem }, ::requestPreview, { link?.streamOpened() }) { on ->
        if (on) {
            cancelReconnect()
            cancelResume()
            markPlay()
            beforeAudio()
            link?.retryNow()
        }
        showStarting(on)
    } }
    @Volatile private var link: PhoneLink? = null
    @Volatile private var api: Api? = null
    /** The way to Rouen in use ("http://host:port"); read by the audio's loader thread too. */
    @Volatile private var base = ""
    /** The kind of way [base] is (home, or away): which streaming quality hello asks for. */
    @Volatile private var baseKind: Way.Kind? = null
    /** Whether the way in use was on the server's subnet (null: not told): a VPN home off it streams at away's quality. */
    @Volatile private var baseOnLan: Boolean? = null
    /** The open session, as Rouen numbered it (null: none). Main thread. */
    private val playback = AudibleSession()
    private val session get() = playback.id
    private val sessionOrigin get() = playback.origin
    private val sessionEpoch get() = playback.epoch
    private fun openDecoder(id: Any?, origin: Long = 0L) {
        if (session != id && !(staging && id == null)) buffer.select(id?.toString())
        decodedSession = ""
        playback.open(id, origin)
        handoffFloor = 0
    }
    // The main-thread ExoPlayer snapshot can still show its silent seek
    // position until the first renderer clock sample reaches the application.
    private var handoffFloor = 0L
    private var floorUntil = 0L
    private var preloadedSession: Any? = null
    private val streamGuard = StreamGuard()
    @Volatile private var livePaused = false
    @Volatile private var liveStarving = false
    @Volatile private var liveReserve = Downloader.LiveReserve.READY
        set(value) {
            val interrupt = value == Downloader.LiveReserve.BUSY && field != value
            field = value
            if (interrupt) Downloader.preempt()
        }
    private val workerEpoch get() = playback.worker
    private var triedResume = false
    private val reconnect = ReconnectPlay()
    private fun cancelReconnect() {
        if (!reconnect.pending) return
        reconnect.cancel()
        exo?.pause()
        showStarting(false)
    }
    @Volatile private var attempt = 0L
    /** Headphones out, the car gone, a call: Roon is asked to pause too, and no answer still on its way may start sound. */
    private fun pausedByPhone() {
        skips.clear(); back.cancel()
        cancelReconnect()
        cancelResume()
        live.cancel(); staging = false
        pauseOpening = session == null
        link?.control("pause")
    }

    private fun cancelResume() {
        confirmCachedPlay = false
        cachedRetry.cancel()
        offlineTap = false
        attempt++
        pendingPlayUntil = 0
        openingUntil = 0
        if (session == null && exo?.currentMediaItem?.mediaId == "cached-start") exo?.pause()
    }
    @Volatile private var sessionIsOpen = false
    /** The session paused or stopped on the phone while Rouen couldn't be reached (null: none), till Roon hears it. Main thread. */
    private var pausedHere: Any? = null
    private var lastActive = SystemClock.elapsedRealtime()
    private var destroyed = false

    private var displayed: LastTrack? = null
    private var pendingPlayUntil = 0L
    private var pauseOpening = false

    /** A paused item makes the previous song visible to Media3 even before the zone reconnects. */
    private fun preparePrevious(p: ExoPlayer, track: LastTrack, server: String) {
        if (track.sameOccurrence(displayed) && kotlin.math.abs(track.length - (displayed?.length ?: 0L)) <= 3000 && p.currentMediaItem?.mediaId == "cached-start" &&
            p.playerError == null) {
            val delta = track.position - (displayed?.position ?: 0L)
            if (delta == 0L || (p.playWhenReady && kotlin.math.abs(delta) <= 1500)) return
            val target = ResumeStart.target(cachedStart, delta, p.duration, cachedDuration)
            if (target != null) {
                displayed = track
                cachedStart = target
                p.seekTo(target)
                return
            }
        }
        displayed = track
        p.preparePreview(track)
        loadCached(p, track, server)
    }

    private val fileWork = Executors.newSingleThreadExecutor()
    private val buffer = ResumeBuffer()
    private val nextSong = playback.next
    private var candidate: RoonPlayer.Now? = null
    private var candidateZone = ""
    private var crossedItem = false
    private val boundaryWake = Runnable { if (!destroyed && exo?.isPlaying == true) report() }

    private fun publishSong(n: RoonPlayer.Now, zone: String, source: Api, boundary: Boolean = false) {
        val previous = roon?.snapshot()
        val sample = LastTrack(n.title, n.artist, n.album, n.progress.durationMs, n.progress.positionMs, n.imageKey, n.occurrence)
        val track = playback.label(sample, exo?.currentPosition ?: return, SystemClock.elapsedRealtime(), boundary)
        roon?.setNow(n.copy(progress = TrackProgress(track.length, track.position)), artworkOwner = n)
        if (previous != null && !n.sameSong(previous)) car.opened(exo?.currentMediaItem)
        Prefs.remember(this, source.server, track)
        cacheLater(source, track, zone)
    }

    private fun publishCandidate(elapsed: Long) {
        val song = candidate ?: return
        candidate = null
        nextSong.clear()
        api?.let { publishSong(song.copy(progress = TrackProgress(song.progress.durationMs, elapsed)), candidateZone, it, boundary = true) }
        ResumeTrace.record("New title at audio boundary +$elapsed ms")
    }

    private fun clearCandidate() {
        main.removeCallbacks(boundaryWake)
        candidate = null
        nextSong.clear()
        crossedItem = false
    }
    private val skips = playback.skips
    private val cache by lazy { ResumeCache(this, buffer, fileWork, playback) }
    private val resumeStart = ResumeStart()
    private var cachedDuration = 0L
    private var cachedStart = 0L
    private fun playingCache() = session == null && !local.on && displayed != null &&
        exo?.currentMediaItem?.mediaId == "cached-start" && exo?.isPlaying == true
    private fun interruptedCache() = session == null && !local.on && displayed != null &&
        exo?.let { it.currentMediaItem?.mediaId == "cached-start" && focus.interrupted(it) } == true
    private val cachedRetry = CachedPlayRetry()
    private var offlineTap = false
    private var loadingTrack: LastTrack? = null
    private val resetStarting = Runnable { roon?.starting(false) }
    private var tapAt = 0L
    private var outputTap = 0L
    private fun markPlay() {
        if (tapAt == 0L || SystemClock.elapsedRealtime() - tapAt > 20_000) {
            tapAt = SystemClock.elapsedRealtime()
            outputTap = tapAt
        }
    }

    private fun showStarting(on: Boolean) {
        main.removeCallbacks(resetStarting)
        roon?.starting(on)
        if (!on && exo?.playWhenReady != true) { tapAt = 0L; outputTap = 0L }
        if (on) main.postDelayed(resetStarting, 20_000)
    }

    private fun playCached(p: ExoPlayer, track: LastTrack, deadline: Long) {
        val now = SystemClock.elapsedRealtime()
        if (pauseOpening || now >= deadline || displayed !== track || session != null || local.on) return
        resumeStart.confirm(track, attempt, deadline)
        if (p.currentMediaItem?.mediaId == "cached-start" && p.playerError == null && p.playbackState != Player.STATE_ENDED) {
            ResumeTrace.record("start prepared audio")
            p.play()
        } else {
            Prefs.server(this)?.let { loadCached(p, track, it) }
        }
    }

    private fun loadCached(p: ExoPlayer, track: LastTrack, server: String) {
        if (loadingTrack === track) return
        loadingTrack = track
        fileWork.execute {
            val hit = cache.source(server, track)
            ResumeTrace.record(if (hit == null) "cache miss" else "cache hit ${hit.kind} at ${hit.start} ms")
            main.post {
                if (loadingTrack === track) loadingTrack = null
                // Nothing to play meanwhile: a Play may be pressed at once.
                if (hit == null && displayed === track && back.chosen(track)) openingUntil = 0L
                val (uri, start) = hit ?: return@post
                if (destroyed || exo !== p || displayed !== track || local.on || session != null || p.playWhenReady ||
                    (p.currentMediaItem?.mediaId == "cached-start" && p.playerError == null && p.playbackState != Player.STATE_ENDED) ||
                    Prefs.server(this) != server) return@post
                cachedDuration = hit.duration
                cachedStart = start
                p.setMediaItem(MediaItem.Builder().setMediaId("cached-start").setUri(uri).build(), start)
                roon?.rebasePreview(start)
                p.prepare()
                if (!pauseOpening && resumeStart.allowed(track, attempt, SystemClock.elapsedRealtime())) {
                    ResumeTrace.record("start newly loaded audio")
                    beforeAudio()
                    p.play()
                }
            }
        }
    }

    private val artworkWork = Executors.newSingleThreadExecutor()
    private val previewWork = Executors.newFixedThreadPool(2) // One refresh and one interactive restore.
    private var confirmedAt: Long? = null
    private var preview: ResumePreview? = null
    private var previewUntil = 0L
    private var openingUntil = 0L
    private var checking = false
    private var resuming = false
    private var nextCheck = 0L

    private var busyUntil = 0L
    private fun updateInstallState(p: Player?, now: Long) {
        val state = when {
            staging -> "handoff"
            roon?.isStarting == true || openingUntil > now || pendingPlayUntil > now -> "starting"
            p?.isPlaying == true -> "playing"
            p?.playWhenReady == true && p.playbackState == Player.STATE_BUFFERING -> "buffering"
            car.inUse(now, 10000) -> "car"
            else -> null
        }
        if (state != null) busyUntil = now + 30000
        installState = state ?: if (now < busyUntil) "grace" else "idle"
    }

    private fun updateLiveHealth(p: ExoPlayer?) {
        if (p == null || session == null || local.on) {
            livePaused = false
            liveStarving = false
            liveReserve = if (staging && !live.hasReserve()) Downloader.LiveReserve.BUSY else Downloader.LiveReserve.READY
            return
        }
        val reserve = (p.bufferedPosition - p.currentPosition).coerceAtLeast(0L)
        val buffering = p.playbackState == Player.STATE_BUFFERING
        val startingNow = roon?.isStarting == true || staging
        livePaused = !p.playWhenReady
        liveStarving = PlaybackBuffer.starving(p.playWhenReady, buffering, p.totalBufferedDuration)
        liveReserve = when {
            !p.playWhenReady && !startingNow -> Downloader.LiveReserve.READY
            startingNow || buffering || reserve < CACHE_PAUSE_RESERVE_MS -> Downloader.LiveReserve.BUSY
            reserve >= CACHE_RESUME_RESERVE_MS -> Downloader.LiveReserve.READY
            else -> if (liveReserve == Downloader.LiveReserve.READY) Downloader.LiveReserve.WARMING else Downloader.LiveReserve.BUSY
        }
    }

    private fun cacheLater(a: Api, track: LastTrack, zone: String = "") {
        main.postDelayed({
            if (destroyed || api !== a || !track.matches(Prefs.lastTrack(this))) return@postDelayed
            updateLiveHealth(exo)
            if (roon?.isStarting == true || exo?.playbackState == Player.STATE_BUFFERING) return@postDelayed
            val p = exo ?: return@postDelayed
            val remaining = track.length - (roon?.currentPosition ?: return@postDelayed)
            Downloader.cacheCurrent(this, a, track, zone,
                SongCache.bufferedToEnd(remaining, p.bufferedPosition - p.currentPosition))
        }, 1500)
    }

    private var previewAgain = false
    private fun requestPreview() {
        if (checking) previewAgain = true
        previewUntil = SystemClock.elapsedRealtime() + 30_000L
        nextCheck = 0L
        link?.retryNow()
        checkPreview()
    }

    private fun fastResume(now: Long): Boolean {
        val owner = link ?: return false
        val track = displayed ?: return false
        if (triedResume || preview != null || !owner.canResume() || pendingPlayUntil <= now || Away.active(this)?.reach != Way.Reach.YES) return false
        // A preview already in flight can validate the clip before a full queue restore finishes.
        if (checking && exo?.currentMediaItem?.mediaId == "cached-start") return false
        triedResume = true
        ResumeTrace.record("request fast resume")
        val token = ++attempt
        val deadline = pendingPlayUntil
        pendingPlayUntil = 0
        openingUntil = now + 20000
        owner.resume(track, { token == attempt && SystemClock.elapsedRealtime() < deadline }) { ok, refresh ->
            main.post {
                if (destroyed || link !== owner || token != attempt || session != null || staging || local.on) return@post
                ResumeTrace.record("fast resume accepted=$ok refresh=$refresh")
                if (ok) {
                    // /resume-play has already checked ownership, recording and position.
                    // It also dispatched Play, so never send another transport request here.
                    if (api?.server == Prefs.server(this)) exo?.let { playCached(it, track, minOf(deadline, openingUntil)) }
                    return@post
                }
                openingUntil = 0
                if (refresh && deadline > SystemClock.elapsedRealtime()) {
                    pendingPlayUntil = deadline
                    nextCheck = 0
                    checkPreview(allowFast = false)
                } else {
                    cancelResume()
                    showStarting(false)
                }
            }
        }
        return true
    }

    private fun checkPreview(joined: ResumePreview? = null, allowFast: Boolean = true) {
        val now = SystemClock.elapsedRealtime()
        val a = api ?: return
        if (!a.registered || destroyed || staging || resuming || now < openingUntil || session != null || local.on ||
            now < nextCheck || (!appVisible && now > previewUntil && preview == null)) return
        if (playingCache() && !offlineTap) return
        if (!playingCache() && allowFast && joined == null && fastResume(now)) return
        if (checking) { previewAgain = true; return }
        checking = true
        nextCheck = now + if (pendingPlayUntil > now) 150L else if (preview == null && now <= previewUntil) 2500L else 15000L
        val device = Prefs.deviceId(this)
        val prior = preview
        previewWork.execute {
            val result = runCatching { joined ?: ResumePreview.fetch(a, device) }
            main.post {
                checking = false
                if (previewAgain) {
                    previewAgain = false
                    nextCheck = 0
                    main.post { checkPreview() }
                }
                if (!destroyed && pendingPlayUntil > SystemClock.elapsedRealtime())
                    main.postDelayed({ checkPreview() }, 160)
                val p = exo ?: return@post
                if (destroyed || staging || resuming || SystemClock.elapsedRealtime() < openingUntil || api !== a || session != null || local.on || prior !== preview) return@post
                if (result.isFailure || (playingCache() && !offlineTap)) return@post
                val item = result.getOrNull()
                if (item == null) {
                    // An empty zone during registration is not a request to forget the last song.
                    preview = null
                    return@post
                }
                if (offlineTap && playingCache()) {
                    if (Away.active(this)?.reach != Way.Reach.YES) return@post
                    offlineTap = false
                    pendingPlayUntil = 0
                    if (ResumeStart.replayMatches(item.track(), displayed) && item.live) {
                        openingUntil = SystemClock.elapsedRealtime() + 5000L
                        link?.control("play")
                        return@post
                    }
                    cancelResume()
                }
                confirmedAt = if (prior == null || item.track().sameOccurrence(prior.track())) now else null
                if (pendingPlayUntil == 0L && prior?.request?.optInt("offset") == item.request.optInt("offset") &&
                    prior.title == item.title && prior.album == item.album && prior.artist == item.artist && prior.positionMs == item.positionMs) return@post
                if (pendingPlayUntil > SystemClock.elapsedRealtime() && Away.active(this)?.reach != Way.Reach.YES) return@post
                AppLog.line("PLAYER", "Resume position confirmed at ${item.positionMs} ms")
                preview = item
                confirmedAt = now
                val track = item.track()
                Prefs.remember(this, a.server, track)
                cacheLater(a, track)
                val requested = item.acceptsPlay(displayed, SystemClock.elapsedRealtime(), pendingPlayUntil)
                if (pendingPlayUntil > 0 && !requested) showStarting(false)
                pendingPlayUntil = 0L
                preparePrevious(p, track, a.server)
                val sample = RoonPlayer.Now(item.title, item.artist, item.album,
                    TrackProgress(item.durationMs, item.positionMs), null, imageKey = item.cover.orEmpty())
                roon?.setNow(sample)
                if (requested) ask("play")
                else if (SystemClock.elapsedRealtime() < recoverUntil) {
                    recoverUntil = 0
                    if (interrupted?.title == item.title && interrupted?.artist == item.artist) ask("play")
                }
                item.cover?.let { key ->
                    artworkWork.execute {
                        val art = runCatching { PageImages.cover(a, key, 300, 3000) }.getOrNull()
                        if (art != null) main.post { if (!destroyed) roon?.setCover(sample, art) }
                    }
                }
            }
        }
    }

    private fun resumeSaved(item: ResumePreview) {
        if (resuming) return
        val a = api ?: return
        resuming = true
        previewWork.execute {
            val ok = runCatching { a.post("/api/play", item.request, 20000).code in 200..299 }.getOrDefault(false)
            main.post {
                resuming = false
                if (!destroyed && !ok && preview === item) {
                    cancelResume()
                    live.cancel(); staging = false
                    exo?.pause()
                    showStarting(false)
                    AppLog.line("PLAYER", "Saved session could not resume", anomaly = true)
                    requestPreview()
                }
            }
        }
    }

    private var carLink: CarServiceLink? = null

    override fun onCreate() {
        super.onCreate()
        if (!PlaybackBridge.standalone && PlaybackSetup.candidate(this)) {
            carLink = CarServiceLink(this)
        } else if (!setUp()) stopSelf()
    }

    override fun onBind(intent: Intent?): android.os.IBinder? {
        carLink?.let { link ->
            if (!link.accepts(intent?.action)) return null
            link.connect(intent?.action)?.let { return it }
            link.close()
            carLink = null
            PlaybackSetup.fallbackForSession(this)
            if (!setUp()) return null
        }
        return super.onBind(intent)
    }

    internal fun handOff() {
        main.removeCallbacks(tick)
        shutdown()
        if (!PlaybackBridge.standalone && PlaybackSetup.candidate(this)) carLink = CarServiceLink(this)
        if (appVisible) Away.start(this)
    }

    private val opening = PlaybackStart(this, main) { exo }
    internal fun beforeAudio() = opening.promote()

    private val updates = UpdatePlayback()
    private var recoverUntil = 0L
    private var interrupted: LastTrack? = null

    internal fun recoverPlayback(queue: String?, index: Int, position: Long) {
        if (session == null && !local.on) {
            if (queue == null) {
                interrupted = Prefs.lastTrack(this)
                recoverUntil = SystemClock.elapsedRealtime() + 25000
                requestPreview()
            } else runCatching { local.restore(queue, index, position) }
                .onFailure { AppLog.line("PLAYER", "Queue recovery failed: $it", anomaly = true) }
        }
        opening.expireWhenIdle()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        // Started again after an idle stop that has not yet ended the service (a controller
        // still bound): the player is made afresh.
        if (carLink != null && !PlaybackSetup.candidate(this)) {
            carLink?.close()
            carLink = null
        }
        if (carLink != null) {
            stopSelf(startId)
            return START_NOT_STICKY
        }
        if (exo == null && !destroyed && !setUp()) stopSelf()
        if (PlaybackBridge.standalone && intent?.action == "app.rouen.android.READY") beforeAudio()
        UpdatePlayback.handle()
        return super.onStartCommand(intent, flags, startId)
    }

    /** The player, its session and the link to Rouen (once the way to it is known). False when no server is chosen yet. */
    private fun setUp(): Boolean {
        if (Prefs.server(this) == null) return false
        lastActive = SystemClock.elapsedRealtime()
        output = ContinuousOutput()
        val player = players.build()
        exo = player
        current = this
        val r = RoonPlayer(player, {
            if (it.optString("op") == "seek") { cover.cancel(); live.invalidateMatch() }
            link?.media(it)
        }) { op -> ask(op) }
        r.cancelLocalResume = { focus.cancelInterruption() }
        roon = r
        Prefs.lastTrack(this)?.let {
            val sample = RoonPlayer.Now(it.title, it.artist, it.album, TrackProgress(it.length, it.position), null, imageKey = it.image)
            val server = Prefs.server(this) ?: return@let
            preparePrevious(player, it, server)
            r.setNow(sample)
            artworkWork.execute {
                val art = runCatching {
                    val base = Prefs.base(server)
                    val source = Api(base, CookieManager.getInstance(), PageRelay.loginBase(base), server)
                    PageImages.cachedCover(source, it.image) ?: DownloadStore.cached(this)?.coverBytes()
                }.getOrNull()
                if (art != null) main.post { if (roon === r) r.setCover(sample, art) }
            }
        }
        val open = PendingIntent.getActivity(
            this, 0, Intent().setClassName(PlaybackBridge.UI, MainActivity::class.java.name),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        // What the player does, in the app's log while it is on (PlayerLog, §4.13); snapshots while it runs.
        player.addAnalyticsListener(PlayerLog(this))
        AppLog.snapshots("player", true)
        AppLog.line("PLAYER", "the player started")
        val s = MediaLibrarySession.Builder(this, r, car).setSessionActivity(open).build()
        mediaSession = s
        s.setSessionExtras(android.os.Bundle().apply {
            putBoolean(MediaConstants.EXTRAS_KEY_SLOT_RESERVATION_SEEK_TO_PREV, true)
            putBoolean(MediaConstants.EXTRAS_KEY_SLOT_RESERVATION_SEEK_TO_NEXT, true)
        })
        car.attach(s)
        // The notification and lock screen follow a session only once it is added (or a
        // controller connects); playback started by Rouen has no controller, so it is added here.
        addSession(s)
        observePlayer(player)
        Downloader.liveReserve = { liveReserve }
        running = true
        requestPreview()
        Away.listen(onWay)
        Away.start(this)
        // The queue follows the phone as it leaves home and comes back (queue-transfer.md §2.5, 2.0.9-t12).
        HomeAway.start(this)
        Away.active(this)?.let { relink(it); r.setUnreachable(cantReach(it)) }
        Prefs.listen(this, onSetting)
        main.removeCallbacks(tick)
        main.post(tick)
        return true
    }

    /** The OS can move to a new connection without changing Rouen’s address. */
    internal fun networkReplaced() {
        if (destroyed || link == null) return
        Downloader.preempt()
        streamGuard.nudgeAll("default network replaced")
        link?.routeChanged()
    }

    private val onWay: (Away.Active) -> Unit = { a ->
        if (!destroyed && exo != null && a.server == Prefs.server(this)) {
            relink(a)
            roon?.setUnreachable(cantReach(a))
            if (a.reach == Way.Reach.YES) {
                link?.retryNow()
                if (api?.registered == true) car.online()
                if (reconnect.pending) link?.verifySession()
                if (session == null && !local.on) requestPreview()
            }
            // Paused on the phone while Rouen couldn't be reached: Roon is told now (kept till Roon's pause comes back).
            if (a.reach == Way.Reach.YES && pausedHere != null && pausedHere == session) link?.control("pause")
        }
    }

    /** What the notification says in the artist's place on the way [a] (§4.15): null while Rouen is reached. */
    private fun cantReach(a: Away.Active): String? = when (a.reach) {
        Way.Reach.YES -> null
        Way.Reach.CONNECTING -> "Connecting to Rouen…"
        Way.Reach.NO -> "Can't reach Rouen"
    }

    private fun seekPrepared(p: ExoPlayer, id: Any?): Boolean {
        val offset = nextSong.bufferedNext(id, sessionOrigin, p.currentPosition, p.bufferedPosition)
        if (offset != null) {
            p.seekTo(offset)
            report()
            return true
        }
        if (!nextSong.preloadedNext(id, preloadedSession) || p.mediaItemCount < 2 ||
            p.getMediaItemAt(1).mediaId != "rouen-session-$preloadedSession") return false
        p.seekTo(1, 0L)
        return true
    }

    private fun skip(op: String) {
        val owner = link ?: return notSent(op)
        val id = if (staging) live.sessionId() else session
        val request = skips.begin(op, roon?.snapshot()?.controls?.track, id, SystemClock.elapsedRealtime())
        if (request == null) {
            ResumeTrace.record("$op already pending")
            return
        }
        send(owner, request)
    }

    private fun send(owner: PhoneLink, request: SkipGuard.Request) {
        val op = request.op
        val id = request.session
        back.drop()   // what the press before this one landed on is passed already
        ResumeTrace.record("$op pressed ${request.operation}")
        main.postDelayed({
            if (!destroyed && !request.cancelled && link === owner) {
                owner.reconcileSkip()
                ResumeTrace.record("Checking delayed skip ${request.operation}")
            }
        }, 3500)
        val p = exo
        if (op == "next" && p?.isPlaying == true && nextSong.waiting) {
            // Roon already named the successor. Wait briefly for its decoder
            // boundary, never send another Next against the new track.
            fun tryPrepared() {
                if (request.cancelled || destroyed || link !== owner || !p.isPlaying ||
                    !nextSong.waiting || exo !== p) {
                    skips.clear(request)
                    return
                }
                if (staging && live.skipBuffered(nextSong)) return
                if (!staging && seekPrepared(p, id)) return
                if (SystemClock.elapsedRealtime() - request.started < 2500L) {
                    main.postDelayed({ tryPrepared() }, 100)
                } else {
                    skips.clear(request)
                    owner.reconcileSkip()
                    Toast.makeText(this, "Next track is still loading.", Toast.LENGTH_SHORT).show()
                }
            }
            tryPrepared()
            return
        }
        // Keep the cache audible until the replacement arrives.
        owner.skip(request) { changed ->
            main.post {
                if (destroyed || link !== owner || request.cancelled) return@post
                skips.clear(request)
                if (changed) return@post
                Toast.makeText(this, "Couldn’t skip track.", Toast.LENGTH_SHORT).show()
                if (session == null && !staging) back.refused(SystemClock.elapsedRealtime())?.let(::startBack)
            }
        }
    }

    private val back = GoingBack()

    /** Roon took a Previous: the press that waited behind it goes now, or this phone starts its copy of the song Roon chose. */
    override fun onWentBack(source: PhoneLink, request: SkipGuard.Request, now: JSONObject) {
        main.post {
            if (destroyed || link !== source || local.on || request.cancelled) return@post
            val at = SystemClock.elapsedRealtime()
            val id = if (staging) live.sessionId() else session
            val landing = GoingBack.landing(now)
            back.landed(landing, at)
            skips.next(request, id, at)?.let { send(source, it); return@post }
            if (request.again > 0) Toast.makeText(this, "Couldn’t skip track.", Toast.LENGTH_SHORT).show()
            // Refused, for Roon is on another song than the one shown here: with no stream open nothing else would say so.
            if (landing == null && !request.accepted && id == null) { cancelResume(); requestPreview() }
            if (landing == null) return@post
            // The old stream's stop is still to come, or came first. Any other session is the new stream already.
            if (id == null) startBack(landing) else if (request.accepted && id == request.session) back.hold(landing, at)
        }
    }

    private fun startBack(landing: GoingBack.Landing) {
        val p = exo ?: return
        val server = Prefs.server(this)?.takeIf { it == api?.server } ?: return
        ResumeTrace.record("Previous from this phone's copy")
        skips.clear()
        back.starts(landing)
        p.pause()
        preview = null
        displayed = null
        pauseOpening = false
        openingUntil = SystemClock.elapsedRealtime() + 10_000L
        Prefs.remember(this, server, landing.track)
        preparePrevious(p, landing.track, server)
        roon?.setNow(landing.now)
        playCached(p, landing.track, openingUntil)
    }

    /** One of the phone's own buttons: asked of Roon, or, while Rouen can't be reached, said so (§4.15). */
    private fun ask(op: String) {
        if (op == "pause" || op == "stop") {
            val controller = mediaSession?.controllerForCurrentRequest?.packageName
            ResumeTrace.record("Media session $op controller=${controller ?: "unknown"}")
        }
        val waiting = roon?.isStarting == true
        if (op != "play") {
            focus.cancelInterruption()
            cover.cancel()
            live.invalidateMatch()
            offlineTap = false
            if (reconnect.pending && (op == "pause" || op == "stop")) pausedHere = session
            cancelReconnect()
            attempt++
            pendingPlayUntil = 0
        } else if (reconnect.pending || openingUntil > SystemClock.elapsedRealtime()) return
        confirmCachedPlay = false
        cachedRetry.cancel()
        if (op == "next" || op == "previous") {
            skip(op)
            return
        }
        if (op == "pause" || op == "stop") { skips.clear(); back.cancel() }
        if (staging && (op == "pause" || op == "stop")) {
            car.cancelTap()
            live.pause((exo?.currentPosition ?: cachedStart) - cachedStart)
            link?.control(op)
            return
        }
        if (op == "play") {
            if (waiting && session != null) return
            markPlay()
            val p = exo
            ResumeTrace.record("play open=${session != null} ready=${p?.playbackState == Player.STATE_READY} " +
                "reserve=${p?.let { it.bufferedPosition - it.currentPosition }} preview=${preview != null} checking=$checking")
            beforeAudio()
            if (exo?.isPlaying != true) showStarting(true)
            link?.retryNow()
        } else {
            live.cancel(); staging = false
            if (op == "pause" || op == "stop") car.cancelTap()
            showStarting(false)
        }
        recoverUntil = 0
        val player = exo
        // Media3 may ask us to pause again after a denied foreground start.
        if (op == "pause" && session != null && player?.playWhenReady == false && !waiting) return
        if (staging && op == "play") return
        if (session == null && !local.on && displayed != null) {
            if (op == "pause" || op == "stop") {
                pendingPlayUntil = 0L
                val audible = playingCache()
                player?.pause()
                pauseOpening = audible || openingUntil > SystemClock.elapsedRealtime()
                if (pauseOpening) link?.control("pause")
                openingUntil = 0L
                return
            }
            if (op == "play") {
                pauseOpening = false
                // Android 15 requires foreground playback before an asynchronous file load requests focus.
                mediaSession?.let { session -> runCatching { onUpdateNotification(session, true) } }
                // A cached clip is ready to use, but it may belong to the previous trip.
                val confirmed = preview
                val readyCache = player?.currentMediaItem?.mediaId == "cached-start" &&
                    player.playbackState == Player.STATE_READY && player.playerError == null
                if (confirmed == null || Away.active(this)?.reach != Way.Reach.YES ||
                    (checking && !(readyCache && confirmed.canStartDuringRefresh(displayed, confirmedAt, SystemClock.elapsedRealtime())))) {
                    if (pendingPlayUntil <= SystemClock.elapsedRealtime()) triedResume = false
                    ResumeTrace.record("await server selection")
                    pendingPlayUntil = SystemClock.elapsedRealtime() + 15000L
                    val reached = Away.active(this)?.reach == Way.Reach.YES
                    if (!reached || back.chosen(displayed)) {
                        // Only an explicit Play may use the last phone recording: offline, or where Roon never opened it.
                        val last = Prefs.lastTrack(this)
                        val track = displayed
                        // Roon's clock stands still where it never opened the song: how far the copy has got says nothing.
                        if (track != null && player != null && (back.chosen(track) || ResumeStart.replayMatches(track, last))) {
                            offlineTap = true
                            if (back.chosen(track) && player.playbackState == Player.STATE_ENDED) player.seekTo(cachedStart)
                            playCached(player, track, pendingPlayUntil)
                        }
                        if (!reached) Away.retry(this)
                    }
                    requestPreview()
                    return
                }
            }
        }
        val a = Away.active(this)
        val id = session
        if (op == "play" && id != null && !local.on && a?.reach != Way.Reach.YES && api?.server == Prefs.server(this)) {
            val now = SystemClock.elapsedRealtime()
            reconnect.hold(api?.server ?: return, id, now)
            pausedHere = null
            if (player != null && player.playbackState == Player.STATE_READY &&
                ResumeStart.ready(false, link?.recent(now) == true, player.bufferedPosition - player.currentPosition)) {
                ResumeTrace.record("resume buffered during reconnect")
                player.play()
            } else ResumeTrace.record("await reconnect")
            Away.retry(this)
            return
        }
        if (a != null && a.reach != Way.Reach.YES) {
            AppLog.line("LINK", "the phone's button: $op, not sent: Rouen can't be reached", anomaly = true)
            notSent(op)
            Away.trouble(this)
            return
        }
        val saved = preview
        if (saved != null && session == null && !local.on && op == "play") {
            if (SystemClock.elapsedRealtime() >= openingUntil) {
                openingUntil = SystemClock.elapsedRealtime() + if (saved.live) 5000L else 20_000L
                if (player != null) displayed?.let { playCached(player, it, openingUntil) }
                ResumeTrace.record("cached resume live=${saved.live}")
                if (saved.live) {
                    cachedRetry.arm(saved.track(), SystemClock.elapsedRealtime())
                    link?.control("play")
                } else resumeSaved(saved)
            }
            return
        }
        if ((op == "pause" || op == "stop") && session != null && !local.on && player != null) {
            // Silence audio immediately on explicit Pause/Stop; Roon reconciles asynchronously.
            pausedHere = session
            player.pause()
        }
        if (op == "play" && session != null && player != null && !player.playWhenReady && link != null) {
            val buffered = player.bufferedPosition - player.currentPosition
            val ready = player.playbackState == Player.STATE_READY && ResumeStart.ready(true, false, buffered)
            if (ready || player.playbackState == Player.STATE_BUFFERING) {
                // Wake the same decoder. Its normal load control still governs an empty buffer.
                pausedHere = null
                ResumeTrace.record(if (ready) "resume in memory" else "resume buffering")
                player.play()
            } else ResumeTrace.record("await transport")
        }
        link?.control(op)
    }

    /**
     * [op] did not reach Roon (main thread): said on screen, and a pause or stop done on the phone itself,
     * as when headphones come out, so the music can always be stopped; Roon hears the phone's state
     * when Rouen answers again.
     */
    private fun notSent(op: String) {
        if (destroyed) return
        showStarting(false)
        val here = op == "pause" || op == "stop"
        if (here) { exo?.pause(); pausedHere = session }
        // Short: Android 12 and later cut a toast to two lines. Why is on the screen and in the log.
        Toast.makeText(applicationContext, "Can't reach Rouen: $op not sent." + if (here) " Paused on this phone." else "", Toast.LENGTH_LONG).show()
    }

    /** A streaming quality changed (the page's setting): hello again if it is the one in use (main thread). */
    private val onSetting = SharedPreferences.OnSharedPreferenceChangeListener { _, key ->
        if (key == PhoneChoices.HOME_QUALITY || key == PhoneChoices.AWAY_QUALITY) link?.qualityChanged()
    }

    /**
     * The link to Rouen on the way [w]: a new one, which says hello there, when the address changed.
     * Home and away ask for their own quality, so a switch says it again with the other one.
     */
    private fun relink(w: Away.Active) {
        // The same address on another network (home through a VPN, then the Wi-Fi at home): the next hello says it.
        val networkChanged = baseOnLan != w.onLan || baseKind != w.kind
        baseOnLan = w.onLan
        if (link != null && w.base == base && api?.server == w.server) {
            if (networkChanged) {
                baseKind = w.kind
                networkReplaced()
            }
            return
        }
        if (api?.server != w.server) {
            skips.clear(); back.clear()
            clearCandidate()
            cancelReconnect()
            if (api != null) cancelResume()
            live.cancel()
            staging = false
        }
        if (link != null) attempt++
        preview = null
        link?.stop()
        val routeChanged = base.isNotEmpty() && base != w.base
        base = w.base
        baseKind = w.kind
        val a = Api(w.base, CookieManager.getInstance(), PageRelay.loginBase(w.base), w.server)
        api = a
        if (routeChanged) {
            Downloader.preempt()
            streamGuard.nudgeAll("route changed")
        }
        link = PhoneLink(a, Prefs.deviceId(this), Prefs.name(this), { Prefs.helloQuality(this, baseKind, baseOnLan) }, this)
        link?.start()
        Log.i(TAG, "talking to Rouen at ${w.base}")
    }

    // AudioTrack can stay open across a pause. In that case Media3 may not emit a new
    // onAudioPositionAdvancing event. Record the first advancing player clock separately.
    private fun tracePosition(player: Player, tap: Long, position: Long) {
        main.postDelayed({
            if (destroyed || exo !== player || !player.isPlaying || outputTap != tap) return@postDelayed
            val elapsed = SystemClock.elapsedRealtime() - tap
            if (player.currentPosition > position) {
                ResumeTrace.record("Play to advancing player clock $elapsed ms")
            } else if (elapsed < 20000) tracePosition(player, tap, position)
        }, 20L)
    }

    private fun observePlayer(player: ExoPlayer) {
        player.addAnalyticsListener(object : androidx.media3.exoplayer.analytics.AnalyticsListener {
            override fun onAudioPositionAdvancing(eventTime: androidx.media3.exoplayer.analytics.AnalyticsListener.EventTime, playoutStartSystemTimeMs: Long) {
                if (player !== exo || outputTap == 0L) return
                ResumeTrace.record("Play to audio output advancing ${SystemClock.elapsedRealtime() - outputTap} ms")
                outputTap = 0L
            }
        })
        player.addListener(object : Player.Listener {
            override fun onEvents(player: Player, events: Player.Events) {
                if (player !== exo) return
                focus.update(player)
                if (events.contains(Player.EVENT_MEDIA_ITEM_TRANSITION) && !local.on && preloadedSession != null &&
                    player.currentMediaItem?.mediaId == "rouen-session-$preloadedSession") {
                    crossedItem = true
                    openDecoder(preloadedSession)
                    preloadedSession = null
                    pausedHere = null
                    val idx = player.currentMediaItemIndex
                    if (idx > 0) player.removeMediaItems(0, idx)
                    link?.streamOpened()
                    AppLog.line("PLAYER", "Transitioned smoothly to preloaded session $session")
                }
                if (events.contains(Player.EVENT_PLAY_WHEN_READY_CHANGED) || events.contains(Player.EVENT_MEDIA_ITEM_TRANSITION))
                    rememberLocal(player)
                if (player.isPlaying && tapAt > 0) {
                    val elapsed = SystemClock.elapsedRealtime() - tapAt
                    if (ResumeTrace.enabled()) tracePosition(player, tapAt, player.currentPosition)
                    ResumeTrace.record("Play to running $elapsed ms cached=${player.currentMediaItem?.mediaId == "cached-start"}")
                    AppLog.line("PLAYER", "Tap to audio in $elapsed ms (cached=${player.currentMediaItem?.mediaId == "cached-start"}, lan=${baseKind == Way.Kind.HOME && baseOnLan != false})")
                    tapAt = 0L
                }
                if (player.isPlaying && roon?.isStarting == true) showStarting(false)
                updateLiveHealth(exo)
                publishLocal(events.contains(Player.EVENT_TIMELINE_CHANGED) || events.contains(Player.EVENT_MEDIA_ITEM_TRANSITION))
                updateInstallState(player, SystemClock.elapsedRealtime())
                updates.record(this@PlayerService, player, session != null || staging)
                report()
            }

            override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
                if (player !== exo) return
                if (!playWhenReady) ResumeTrace.record("Pause reason=$reason state=${player.playbackState}")
                updateLiveHealth(exo)
                if (playWhenReady) streamGuard.wakePaused()
                if (!playWhenReady && session != null) cache.pause(player, roon, session)
                if (playWhenReady && session != null) api?.let { a -> Prefs.lastTrack(this@PlayerService)?.let { cacheLater(a,it) } }
                // Paused by the phone itself (headphones out, a call): Roon is asked to pause too.
                if (!local.on && !playWhenReady && (reason == Player.PLAY_WHEN_READY_CHANGE_REASON_AUDIO_BECOMING_NOISY ||
                        reason == Player.PLAY_WHEN_READY_CHANGE_REASON_AUDIO_FOCUS_LOSS)) pausedByPhone()
            }

            override fun onPlayerError(error: PlaybackException) {
                if (player !== exo) return
                showStarting(false)
                Log.w(TAG, "playback failed: ${error.errorCodeName}", error)
                // Sent to Rouen with the next report, for its trail (/api/debug/phones, v1.9.72-t10).
                lastError = error.errorCodeName + (error.cause?.let { ": " + (it.message ?: it.javaClass.simpleName) } ?: "")
                lastErrorAt = SystemClock.elapsedRealtime()
                report()
            }
        })
    }

    @Volatile private var staging = false
    private val live by lazy {
        LiveStart(main, buffer, { output }, fileWork, players::build, players::setStream, ::promoteLive, { link?.streamOpened() }, { cmd ->
            val position = cmd.optLong("origin") + cmd.optLong("position")
            link?.report(JSONObject().put("session", cmd.opt("session")).put("position", position).put("state", "playing"))
        }, { cmd ->
            link?.report(JSONObject().put("session", cmd.opt("session")).put("position", 0L)
                .put("buffered", 0L).put("state", "buffering").put("cachedAudio", true))
        }, { cmd, at, left, available ->
            val position = cmd.optLong("origin") + at
            val report = JSONObject().put("session", cmd.opt("session")).put("position", position)
                .put("buffered", position + left.coerceAtLeast(0)).put("state", "playing")
            // During a file handoff the cached decoder is still audible.
            val now = SystemClock.elapsedRealtime()
            if (nextSong.report(report, now)) link?.streamOpened()
            nextSong.snapshot(now)?.let { entry -> api?.let { cache.saveNext(it.server, entry) } }
            if (report.has("cache_next")) report.put("buffered", cmd.optLong("origin") + available)
            link?.report(report)
        }) { cmd ->
            apply(cmd.put("preparedFallback", true))
        }
    }

    private fun promoteLive(player: ExoPlayer, cmd: JSONObject, played: Long, correction: Long) {
        staging = false
        val old = exo
        val wrapper = checkNotNull(roon)
        val prior = wrapper.snapshot()
        val anchor = cmd.optLong("joinedAt", player.currentPosition)
        output.activate(player)
        player.playWhenReady = cmd.optBoolean("play", true)
        wrapper.follow(player, anchor)
        openDecoder(cmd.opt("session"), cmd.optLong("origin"))
        if (cmd.has("joinedAt")) {
            handoffFloor = anchor
            floorUntil = SystemClock.elapsedRealtime() + 800L
        }
        if (prior != null && !cmd.optBoolean("crossed")) {
            val start = displayed?.position ?: prior.progress.positionMs
            val track = LastTrack(prior.title, prior.artist, prior.album, prior.progress.durationMs,
                (start + played).coerceAtLeast(0L), prior.imageKey, prior.occurrence)
            playback.label(track, anchor, SystemClock.elapsedRealtime(), boundary = true)
            wrapper.setNow(prior.copy(progress = TrackProgress(track.length, track.position)))
            wrapper.rebasePreview(anchor)
            ResumeTrace.record("Handoff offset $correction ms, song at ${track.position} ms")
        }
        exo = player
        roon = wrapper
        if (cmd.optBoolean("crossed")) crossedItem = true
        preloadedSession = cmd.opt("queued")
        sessionIsOpen = true
        displayed = null
        pausedHere = null
        openingUntil = 0
        pendingPlayUntil = 0
        preview = null
        if (!cmd.optBoolean("retained")) {
            player.addAnalyticsListener(PlayerLog(this))
            observePlayer(player)
        }
        focus.update(player)
        if (!player.playWhenReady) cache.pause(player, wrapper, session)
        old?.let(output::release)
        link?.streamOpened()
        car.opened(player.currentMediaItem)
        AppLog.line("PLAYER", "Cached to live after $played ms at ${player.currentPosition} ms")
        report()
    }

    override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaLibrarySession? = mediaSession

    override fun onDestroy() {
        destroyed = true
        fileWork.shutdown()
        artworkWork.shutdownNow()
        previewWork.shutdownNow()
        main.removeCallbacksAndMessages(null)
        carLink?.close()
        if (exo != null) shutdown()
        super.onDestroy()
    }

    private fun shutdown() {
        reconnect.cancel(); attempt++
        cover.cancel()
        live.cancel(); staging = false
        clearCandidate()
        skips.clear()
        UpdatePlayback.clear(this)
        showStarting(false)
        if (current === this) { current = null; installState = "idle" }
        if (running) AppLog.line("PLAYER", "the player stopped")
        AppLog.snapshots("player", false)
        line = null
        running = false
        playing = false
        Away.unlisten(onWay)
        Prefs.unlisten(this, onSetting)
        Away.stop()
        link?.stop()
        link = null
        api = null
        displayed = null
        pendingPlayUntil = 0L
        openingUntil = 0L
        preview = null
        openDecoder(null)
        preloadedSession = null
        sessionIsOpen = false
        Downloader.liveReserve = { Downloader.LiveReserve.READY }
        updateLiveHealth(null)
        mediaSession?.let { car.detach(); removeSession(it); it.release() }
        mediaSession = null
        focus.abandon()
        exo?.let(output::release)
        if (::output.isInitialized) output.close()
        exo = null
        roon = null
    }

    // ---- PhoneLink.Host: Rouen's side ----------------------------------------------------

    override fun onReplaced(previous: PhoneLink) {
        main.post {
            if (link === previous && !local.on) {
                handOff()
                stopSelf()
            }
        }
    }

    override fun onCommand(source: PhoneLink, cmd: JSONObject) {
        // The visible UI can promote a companion that has been idle between albums.
        if (appVisible && !playing && (cmd.optString("op") == "play" ||
                cmd.optString("op") == "open" && cmd.optBoolean("play", true))) PlaybackBridge.wakeFromUi(this)
        main.post { if (!destroyed && current === this && link === source) apply(cmd) }
    }

    override fun sessionOpen(): Boolean = sessionIsOpen || staging

    override fun onHello(source: PhoneLink, answer: JSONObject) {
        if (source !== link) return
        // Rouen's tailnet address, kept for away from home (the last one given; null: Rouen is on no tailnet).
        val at = if (answer.isNull("away_address")) null else answer.optString("away_address", "")
        if (Prefs.setAwayAddress(this, at)) Away.recheck(this)
        // The phone's zone in Roon: what This phone stands for on Rouen's page (public/phone-local.js, v1.9.72-t32).
        Prefs.setRoonZone(this, answer.optString("zone_name"))
        main.post {
            if (destroyed || source !== link) return@post
            val zone = answer.optJSONObject("zone")
            if (confirmCachedPlay) {
                confirmCachedPlay = false
                val paused = ResumePreview.fromZone(zone)?.track()
                val now = SystemClock.elapsedRealtime()
                if (cachedRetry.deferCheck(interruptedCache(), now)) {
                    // Focus changed during verification. Get a fresh answer when audio returns.
                    openingUntil = now
                } else if (cachedRetry.take(now, paused) && answer.optJSONObject("open") == null &&
                    !staging && playingCache() && paused?.sameOccurrence(displayed) == true) {
                    ResumeTrace.record("Retry cached Play after confirming idle queue")
                    openingUntil = now + 5000L
                    source.control("play")
                }
            }
            val epoch = answer.optString("epoch")
            if (staging && (epoch != workerEpoch || answer.optJSONObject("open") == null)) {
                live.cancel()
                staging = false
                cancelResume()
            }
            if (epoch != workerEpoch) {
                cover.cancel()
                decodedSession = ""
                clearCandidate()
                buffer.reset(epoch)
            }
            playback.worker = epoch
            if (session != null && sessionEpoch != workerEpoch) cancelReconnect()
            api?.registered = true
            car.online()
            if (answer.optJSONObject("open") == null) {
                val joined = ResumePreview.read(answer) ?: ResumePreview.fromZone(answer.optJSONObject("zone"))
                val stale = session != null && (reconnect.pending || workerEpoch != sessionEpoch ||
                    (joined?.fromHome == true && exo?.playWhenReady == false))
                cancelReconnect()
                if (stale) apply(JSONObject().put("op", "stop"))
                if (preview == null || joined?.fromHome == true) {
                    nextCheck = 0
                    checkPreview(joined)
                }
            }
        }
        Away.serverSaysAway = if (answer.has("away")) answer.optBoolean("away") else null
    }

    override fun onUnreachable() = Away.trouble(this)

    private var confirmCachedPlay = false

    override fun onControlLost(source: PhoneLink, op: String, disconnected: Boolean) {
        main.post {
            if (link !== source) return@post
            if (op == "play") {
                if (disconnected && cachedRetry.deferCheck(interruptedCache(), SystemClock.elapsedRealtime())) {
                    openingUntil = SystemClock.elapsedRealtime()
                    return@post
                }
                if (disconnected && (playingCache() || (session != null && exo?.isPlaying == true))) {
                    confirmCachedPlay = playingCache() && !staging
                    ResumeTrace.record("play reply lost while audio is running")
                    link?.verifySession()
                    return@post
                }
                focus.cancelInterruption()
                cancelResume()
                live.cancel(); staging = false
                if (session != null || exo?.currentMediaItem?.mediaId == "cached-start") exo?.pause()
            }
            notSent(op)
        }
    }

    private var decodedSession = ""
    private var decodedThrough = 0L
    private var decodedAt = 0L

    override fun onPlayout(source: PhoneLink, session: String, info: JSONObject) {
        val generation = source.sampleToken()
        main.post {
            if (destroyed || source !== link || generation != source.sampleToken() || CoverPolicy.retry(this.session, staging, live.sessionId()) != session) return@post
            decodedSession = session
            decodedThrough = info.optLong("available")
            if (sessionEpoch == workerEpoch && (if (staging) live.sessionOrigin() else sessionOrigin) == 0L)
                streamGuard.update(session, info.optLong("bytes", -1), info.optBoolean("failed") || info.optBoolean("finished"))
            decodedAt = SystemClock.elapsedRealtime()
        }
    }

    override fun onNextAudio(source: PhoneLink, request: Long, info: JSONObject) {
        main.post {
            if (destroyed || source !== link || local.on || (session == null && !staging)) return@post
            val origin = if (staging) live.sessionOrigin() else sessionOrigin
            val entry = nextSong.accept(request, info, origin, SystemClock.elapsedRealtime())
            if (!staging && nextSong.waiting && exo?.isPlaying == true) {
                main.removeCallbacks(boundaryWake)
                main.post(boundaryWake)
            }
            if (entry == null) return@post
            api?.let { cache.saveNext(it.server, entry) }
        }
    }

    override fun onNow(owner: PhoneLink, generation: Long, now: JSONObject, art: ByteArray?): (ByteArray) -> Unit {
        val n = RoonPlayer.Now(
            title = text(now, "title"),
            artist = text(now, "artist"),
            album = text(now, "album"),
            progress = TrackProgress.fromRoon(now),
            controls = TrackControls.fromRoon(now),
            art = art, imageKey = text(now, "image_key"), occurrence = text(now, "queue_item_id")
        )
        val source = api
        main.post {
            if (link !== owner || generation != owner.sampleToken()) return@post
            val id = session ?: if (staging) live.sessionId() else null
            val player = roon
            val prior = player?.snapshot()
            if (staging && nextSong.ready && n.sameSong(candidate)) {
                candidate = n.withArtworkFrom(candidate)
                return@post
            }
            if (id != null && player != null && prior != null && n.title.isNotBlank() && !crossedItem &&
                (staging && live.confirmed() || !staging && (nextSong.awaitingItem(id) || (exo?.currentPosition ?: 0L) > 1000L))) {
                val audibleEnd = now.optLong("audible_end").takeIf {
                    !staging && now.optString("audible_session") == id.toString() &&
                        it - sessionOrigin - (exo?.currentPosition ?: 0L) in -2000L..25000L
                }
                val waiting = nextSong.waiting
                if (nextSong.defer(id, LastTrack(prior.title, prior.artist, prior.album, prior.progress.durationMs,
                    player.currentPosition, prior.imageKey, prior.occurrence), LastTrack(n.title, n.artist, n.album,
                    n.progress.durationMs, n.progress.positionMs, n.imageKey, n.occurrence), SystemClock.elapsedRealtime(), audibleEnd)) {
                    candidate = n.withArtworkFrom(candidate)
                    candidateZone = text(now, "zone_id")
                    // A heartbeat carrying the same candidate must not generate a new heartbeat.
                    if (!staging && !waiting) report()
                    return@post
                }
                candidate = null
            }
            if (staging && source === api && n.title.isNotBlank()) {
                val track = LastTrack(n.title, n.artist, n.album, n.progress.durationMs, n.progress.positionMs, n.imageKey, n.occurrence)
                live.confirm(track)
                if (source != null && live.confirmed() && track.matches(displayed)) {
                    cacheLater(source, track, text(now, "zone_id"))
                    val r = roon ?: return@post
                    r.setNow(n.copy(progress = TrackProgress(track.length, r.currentPosition)), artworkOwner = n)
                }
                return@post
            }
            if (!destroyed && session != null && source != null && api === source) {
                if (n.title.isNotBlank()) {
                    publishSong(n, text(now, "zone_id"), source)
                }
            }
        }
        return { cover -> main.post {
            if (!destroyed && link === owner && generation == owner.sampleToken()) {
                if (candidate === n) candidate = n.copy(art = cover)
                else if (session != null || staging) roon?.setCover(n, cover)
            }
        } }
    }

    private fun text(j: JSONObject, key: String): String = if (j.isNull(key)) "" else j.optString(key, "")

    /** One of Rouen's commands, on the main thread. */
    private fun apply(cmd: JSONObject) {
        val p = exo ?: return
        val op = cmd.optString("op")
        ResumeTrace.record("Worker $op")
        if (op == "pause" || op == "stop" || op == "open") {
            cover.cancel()
            focus.cancelInterruption()
        }
        if (op == "open" || op == "pause") recoverUntil = 0
        if (op == "pause" || op == "stop" || op == "play") reconnect.cancel()
        if (op == "pause") back.cancel()
        if (op == "pause" && !staging && session == null) {
            pauseOpening = openingUntil > SystemClock.elapsedRealtime()
            cancelResume()
        }
        if (op == "open") {
            AppLog.line("PLAYER", "Opened session at ${cmd.optLong("position")} ms, origin ${cmd.optLong("origin")} ms")
            attempt++
            if (cmd.opt("session") != session || !cmd.optBoolean("replay")) reconnect.cancel()
        }
        // Home or away alike (§4.23, v1.9.72-t72): the phone is a Roon zone, and what Roon plays to it is played, over
        // Rouen's Tailscale when away. (The split head's away guard of 2026-10-31, §4.20, refused it; it went.)
        // While the phone plays its own files, Roon's commands are for a session the phone hasn't: only Roon opening one
        // now takes the player back (v1.9.72-t32). A session Rouen's hello remembers from
        // before is not Roon starting one: Roon is asked to stop it, so its zone doesn't stand playing what isn't heard.
        val replay = cmd.optBoolean("replay")
        val replacing = staging && live.owns(cmd.opt("session")) && op == "open" && replay
        if (replacing && cmd.optBoolean("play", true)) { link?.streamOpened(); return }
        if (staging && op == "preload") {
            val id = cmd.opt("session") ?: return
            live.preload(id, resolve(cmd.optString("url")) ?: return)
            return
        }
        if (staging && (op == "pause" || replacing)) {
            live.pause(p.currentPosition - cachedStart)
            return
        }
        if (op == "open" || op == "stop") {
            if (op == "stop") cachedRetry.workerStop(!staging && playingCache(), SystemClock.elapsedRealtime(), openingUntil)
            else cachedRetry.cancel()
            if (op == "open" && preloadedSession != null && cmd.opt("session") == preloadedSession)
                crossedItem = true
            else clearCandidate()
            // A header-only retry arrives as stop then open. Keep the clip clock
            // running so the replacement can align to the audible position.
            // So does the song Previous chose, when Roon opens it late.
            if (op == "stop" && (if (staging) CachePlayback.bridgeStop(live.reportedEmpty, live.confirmed(), playingCache())
                else CachePlayback.holdChosen(back.chosen(displayed), playingCache(), SystemClock.elapsedRealtime(), maxOf(pendingPlayUntil, openingUntil)))) {
                val request = attempt
                val clip = displayed
                ResumeTrace.record("holding cached audio for empty stream retry")
                main.postDelayed({
                    if (!destroyed && attempt == request && !staging && session == null &&
                        displayed === clip && exo === p && !local.on) p.pause()
                }, 500L)
                openingUntil = maxOf(openingUntil, SystemClock.elapsedRealtime() + 500L)
            }
            if (staging && live.confirmed() && !cmd.optBoolean("preparedFallback")) cancelResume()
            live.cancel()
            staging = false
            // A flush of the old stream must leave the pending cache join intact.
            if (op == "stop" && offlineTap && CachePlayback.pendingJoin(
                    session == null && displayed != null, SystemClock.elapsedRealtime(), pendingPlayUntil)) return
            offlineTap = false
        }
        if (!LocalQueue.roonMay(op, local.on, replay)) {
            if (op == "open") {
                AppLog.line("LINK", "Roon's session ${cmd.opt("session")}, from before: stopped, the phone's own play goes on")
                link?.control("stop")
            }
            return
        }
        if (op == "play" || (op == "open" && cmd.optBoolean("play", true))) beforeAudio()
        when (op) {
            "open" -> {
                val url = resolve(cmd.optString("url", "")) ?: return
                // Roon plays to the phone again: the phone's own files give way (§4.19).
                val continuingPreview = displayed != null && session == null
                back.clear()
                val lead = cmd.optLong("position", 0L).coerceAtLeast(0L)
                val cached = displayed
                val resumePending = replay && pendingPlayUntil > SystemClock.elapsedRealtime() && !pauseOpening && !cmd.optBoolean("play", true)
                val confirmed = if (resumePending) ResumePreview.fromZone(cmd.optJSONObject("zone"))?.track() else null
                if (resumePending && continuingPreview && cached != null && cmd.has("position") &&
                    p.currentMediaItem?.mediaId == "cached-start" && p.playerError == null &&
                    p.playbackState != Player.STATE_ENDED && ResumeStart.replayMatches(cached, confirmed)) {
                    // The hello and paused open belong to the same link. A replay alone never starts audio.
                    ResumeTrace.record("resume confirmed paused replay")
                    openingUntil = pendingPlayUntil
                    pendingPlayUntil = 0L
                    beforeAudio()
                    p.play()
                    staging = true
                    live.begin(p, cachedStart, cachedDuration, cached, cmd.put("play", true), url)
                    confirmed?.let(live::confirm)
                    link?.streamOpened()
                    link?.control("play")
                    return
                }
                if (continuingPreview && cached != null && (playingCache() || maxOf(pendingPlayUntil, openingUntil) > SystemClock.elapsedRealtime()) &&
                    p.currentMediaItem?.mediaId == "cached-start" && p.playWhenReady && !pauseOpening &&
                    cmd.optBoolean("play", true) && !cmd.optBoolean("preparedFallback") && (!replay || cmd.has("position"))) {
                    staging = true
                    ResumeTrace.record("align cache to stream")
                    live.begin(p, cachedStart, cachedDuration, cached, cmd, url)
                    link?.streamOpened()
                    return
                }
                ResumeTrace.record("open stream replay=$replay pausedPlay=$resumePending")
                displayed = null
                pendingPlayUntil = 0L
                openingUntil = 0L
                preview = null
                local.end()
                // The session this phone already has (hello again, after a lost login): kept, not restarted.
                // On a new address too: its audio is fetched from there as each load opens (rebase).
                if (session != null && sessionEpoch == workerEpoch && cmd.opt("session") == session && p.mediaItemCount > 0) {
                    if (p.playbackState == Player.STATE_IDLE) p.prepare()
                    // Paused on the phone while Rouen couldn't be reached: Roon never heard it, so it says play.
                    // The phone stays paused, and Roon is told now (§4.15).
                    if (reconnect.consume(api?.server, session, SystemClock.elapsedRealtime())) {
                        if (!cmd.optBoolean("play", true)) link?.control("play")
                        p.play()
                    } else if (pausedHere != null && pausedHere == session && cmd.optBoolean("play", true)) {
                        p.playWhenReady = false
                        AppLog.line("LINK", "paused on this phone while Rouen couldn't be reached: Roon told now")
                        link?.control("pause")
                    } else {
                        p.playWhenReady = cmd.optBoolean("play", true)
                    }
                    report()
                    return
                }
                // If this session was already preloaded as the next item, step into it without reloading.
                val nextId = cmd.opt("session")
                if (preloadedSession != null && nextId == preloadedSession && p.mediaItemCount > 1 &&
                    p.getMediaItemAt(1).mediaId == "rouen-session-$nextId") {
                    pausedHere = null
                    openDecoder(nextId)
                    preloadedSession = null
                    sessionIsOpen = true
                    p.seekTo(1, 0L)
                    p.removeMediaItems(0, 1)
                    p.playWhenReady = !pauseOpening && cmd.optBoolean("play", true)
                    pauseOpening = false
                    link?.streamOpened()
                    car.opened(p.currentMediaItem)
                    updateLiveHealth(p)
                    report()
                    return
                }
                pausedHere = null
                openDecoder(cmd.opt("session"), cmd.optLong("origin"))
                preloadedSession = null
                sessionIsOpen = true
                // Keep the session metadata visible while the silent preview gives way to real audio.
                if (!continuingPreview) roon?.clearNow(keepDisplay = true)
                val item = MediaItem.Builder().setUri(url).setMediaId("rouen-session-$session").build()
                players.setStream(p, item, lead)
                link?.streamOpened()
                p.prepare()
                p.playWhenReady = !pauseOpening && cmd.optBoolean("play", true)
                if (resumePending) link?.control("play")
                else if (!p.playWhenReady) showStarting(false)
                pauseOpening = false
                car.opened(p.currentMediaItem)   // a tap in the car waiting for Roon to start (§4.24)
            }
            "preload" -> {
                if (session == null || local.on) return
                val nextId = cmd.opt("session") ?: return
                if (nextId == session || nextId == preloadedSession) return
                val url = resolve(cmd.optString("url", "")) ?: return
                preloadedSession = nextId
                val item = MediaItem.Builder().setUri(url).setMediaId("rouen-session-$nextId").build()
                if (p.mediaItemCount > 1) p.removeMediaItems(1, p.mediaItemCount)
                p.addMediaSource(StartupSource(players.sources().createMediaSource(item)))
                AppLog.line("PLAYER", "Preloading next session $nextId while session $session plays")
                return
            }
            "pause" -> { showStarting(false); pausedHere = null; p.pause() }
            "play" -> {
                if (session == null) return
                pausedHere = null
                streamGuard.wakePaused()
                if (p.playbackState == Player.STATE_IDLE && p.mediaItemCount > 0) p.prepare()
                p.play()
            }
            "stop" -> {
                val landing = back.take(SystemClock.elapsedRealtime())
                if (landing != null && session == null && displayed != null) { startBack(landing); return }
                // Roon can flush its old stream before opening the requested one.
                if (session == null && displayed != null) {
                    if (SystemClock.elapsedRealtime() >= maxOf(pendingPlayUntil, openingUntil)) p.pause()
                    return
                }
                preview = null
                pausedHere = null
                preloadedSession = null
                cache.pause(p, roon, session)
                val track = Prefs.lastTrack(this)
                val server = Prefs.server(this)
                // End the worker session before replacing its source. An empty Media3
                // timeline between stop and open dismisses Now Playing in the car.
                report(stopped = true)
                openDecoder(null)
                sessionIsOpen = false
                if (landing != null) startBack(landing)
                else if (track != null && server != null) {
                    preparePrevious(p, track, server)
                    roon?.setNow(RoonPlayer.Now(track.title, track.artist, track.album,
                        TrackProgress(track.length, track.position), null, imageKey = track.image, occurrence = track.occurrence))
                    requestPreview()
                } else {
                    p.stop()
                    p.clearMediaItems()
                    roon?.clearNow()
                }
            }
            // Roon's volume for the phone's zone is not applied (v1.9.72-t74; the owner, 2026-11-02): the phone plays at
            // full gain and its own volume keys are the volume (MainActivity). Roon's zone is best set to Fixed volume.
            "volume" -> return
            else -> Log.w(TAG, "unknown command: $op")
        }
        report()
    }

    private fun resolve(url: String) = StreamPlayers.resolve(base, url)

    /** Where the open session is, as the newest report (main thread). */
    /** The player's last error, told to Rouen with every report in the 5 s after it. */
    private var lastError: String? = null
    private var lastErrorAt = 0L

    /** The phone's own play, downloaded albums on the phone (§4.19): [LocalPlay], asked through the bridge. */
    val local = LocalPlay({ exo }, { roon }) {
        back.clear(); skips.clear()
        reconnect.cancel(); attempt++
        cover.cancel()
        live.cancel(); staging = false
        clearCandidate()
        displayed = null
        pendingPlayUntil = 0L
        openDecoder(null)
        preloadedSession = null
        sessionIsOpen = false
        pausedHere = null
        lastActive = SystemClock.elapsedRealtime()
    }

    private fun report(stopped: Boolean = false) {
        val p = exo ?: return
        val s = session ?: return
        if (stopped) {
            link?.report(JSONObject().put("session", s).put("position", playback.stream(p.currentPosition))
                .put("buffered", playback.stream(p.bufferedPosition)).put("state", "stopped"))
            return
        }
        if (p.currentPosition < handoffFloor && (!p.playWhenReady || SystemClock.elapsedRealtime() < floorUntil)) {
            if (!p.playWhenReady) link?.report(JSONObject().put("session", s).put("position", playback.stream(handoffFloor))
                .put("buffered", playback.stream(p.bufferedPosition)).put("state", "paused"))
            return
        }
        handoffFloor = 0
        val state = when (p.playbackState) {
            Player.STATE_IDLE -> "stopped"
            Player.STATE_ENDED -> "ended"
            Player.STATE_BUFFERING -> if (p.playWhenReady) "buffering" else "paused"
            else -> if (p.isPlaying) "playing" else "paused"
        }
        val r = JSONObject()
            .put("session", s)
            .put("position", playback.stream(p.currentPosition))
            .put("state", state)
            .put("buffered", playback.stream(p.bufferedPosition))
        // On every report for 5 s: the link sends only the newest, so one report alone could be overtaken.
        lastError?.let { if (SystemClock.elapsedRealtime() - lastErrorAt < 5_000) r.put("error", it.take(200)) else lastError = null }
        val now = SystemClock.elapsedRealtime()
        main.removeCallbacks(boundaryWake)
        playback.health(state, (p.bufferedPosition - p.currentPosition).coerceAtLeast(0L), now) { ResumeTrace.record(it) }
        playback.rendered(p.currentPosition, now)
        val released = nextSong.report(r, now)
        nextSong.snapshot(now)?.let { entry -> api?.let { cache.saveNext(it.server, entry) } }
        if (p.isPlaying && !local.on) {
            val pos = playback.stream(p.currentPosition)
            val crossed = crossedItem || nextSong.takeCrossing(s, pos)
            val audibleChange = released && candidate != null
            if (crossedItem) {
                if (nextSong.entering(s)) publishCandidate(p.currentPosition) else {
                    clearCandidate()
                    nextSong.itemChanged(s)
                }
                crossedItem = false
            } else if (released || nextSong.ready) publishCandidate(nextSong.elapsed(pos))
            if (crossed || released) link?.streamOpened()
            nextSong.delay(pos)?.let { if (it < TICK_MS) main.postDelayed(boundaryWake, it) }
            skips.playing(roon?.snapshot()?.controls?.track, s, crossed || audibleChange)?.let {
                ResumeTrace.record("${it.op} playing after ${now - it.started} ms")
            }
        }
        link?.report(r)
    }

    private fun coverOutage(p: ExoPlayer, now: Long) {
        val id = session ?: return
        val server = api?.server ?: return
        val wrapper = roon ?: return
        val sample = wrapper.snapshot() ?: return
        val uri = p.currentMediaItem?.localConfiguration?.uri ?: return
        if (p.currentPosition < 1000 || sample.title.isBlank() || wrapper.duration - wrapper.currentPosition < 3500 ||
            uri.path != "/api/phone/audio" || p.totalBufferedDuration > 6500) return
        val track = LastTrack(sample.title, sample.artist, sample.album, wrapper.duration, wrapper.currentPosition,
            sample.imageKey, sample.occurrence)
        val token = attempt
        val initial = p.currentPosition
        val epoch = workerEpoch
        cover.watch(p, server, track, now, {
            !destroyed && exo === p && session == id && workerEpoch == epoch && sessionEpoch == epoch &&
                api?.server == server && attempt == token && !local.on && wrapper.snapshot()?.sameSong(sample) == true &&
                kotlin.math.abs(wrapper.currentPosition - track.position - (p.currentPosition - initial)) <= 1000
        }) { cached, hit, clock, at, aligned ->
            val current = track.copy(position = wrapper.currentPosition)
            val cmd = JSONObject().put("op", "open").put("session", id).put("url", uri.toString())
                .put("play", true).put("position", clock).put("origin", sessionOrigin)
                .put("retained", true).put("queued", preloadedSession)
            output.activate(cached)
            cached.play()
            wrapper.follow(cached, at)
            wrapper.setNow(sample.copy(progress = TrackProgress(current.length, current.position)))
            wrapper.rebasePreview(at)
            exo = cached
            staging = true
            openDecoder(null)
            sessionIsOpen = false
            preloadedSession = null
            displayed = current
            cachedStart = at
            cachedDuration = hit.duration
            p.pause()
            cached.addAnalyticsListener(PlayerLog(this))
            observePlayer(cached)
            ResumeTrace.record("Outage cover from ${hit.kind}, aligned=$aligned at $at ms")
            live.begin(cached, at, hit.duration, current, cmd, uri.toString(), p)
        }
    }

    internal val localView = LocalSnapshot()
    internal fun publishLocal(queueChanged: Boolean = false) {
        if (!local.on && !localView.active) return
        localView.publish(local.on, local.state(), queueChanged) { local.queue().toString() }
    }

    private fun rememberLocal(p: Player) {
        val server = Prefs.server(this) ?: return
        val song = when {
            local.on -> {
                val state = local.state()
                val progress = TrackProgress.fromRoon(state)
                LastTrack(text(state, "title"), text(state, "artist"), text(state, "album"),
                    progress.durationMs, p.currentPosition, text(state, "image_key"))
            }
            session == null && p.currentMediaItem?.mediaId == "cached-start" && p.playbackState == Player.STATE_READY ->
                displayed?.let { it.copy(position = it.position + (p.currentPosition - cachedStart).coerceAtLeast(0L)) }
            else -> null
        }
        if (song != null && song.title.isNotBlank() && song != Prefs.lastTrack(this)) Prefs.remember(this, server, song)
    }

    private val tick = object : Runnable {
        override fun run() {
            if (destroyed) return
            val now = SystemClock.elapsedRealtime()
            if (reconnect.expired(now)) {
                if (exo?.isPlaying == true) reconnect.cancel() else cancelReconnect()
            }
            if (session == null && !staging && !local.on) {
                val until = maxOf(pendingPlayUntil, openingUntil)
                val deferred = until in 1..now && cachedRetry.deferCheck(interruptedCache(), now)
                if (!deferred && CachePlayback.expire(now, until, playingCache())) {
                    cancelResume()
                    showStarting(false)
                } else if (!deferred && until in 1..now && !offlineTap) {
                    // A successful Play response can still leave Roon paused after a flush.
                    // Only the verified idle queue in onHello can authorize one retry.
                    if (cachedRetry.needsCheck(now) && playingCache()) confirmCachedPlay = true
                    openingUntil = 0
                    pendingPlayUntil = 0
                    link?.verifySession()
                }
            }
            if (local.on) {
                playback.select(AudibleSession.Source.LOCAL)
                preview = null
            } else if (playingCache()) playback.select(AudibleSession.Source.CLIP)
            checkPreview()
            val p = exo
            updateLiveHealth(p)
            val playing = p != null && p.playWhenReady &&
                (p.playbackState == Player.STATE_READY || p.playbackState == Player.STATE_BUFFERING)
            val reader = CoverPolicy.retry(session, staging, live.sessionId())
            if (p != null && playing && reader != null && !local.on) {
                val early = staging && !live.hasReserve() || decodedSession == reader && now - decodedAt <= 30000 &&
                    PlaybackBuffer.retryEarly(p.isPlaying, p.totalBufferedDuration,
                        decodedThrough - sessionOrigin - p.bufferedPosition)
                if ((early || liveStarving) && streamGuard.nudgeStalled(
                        if (early) 2500L else STREAM_STALL_NUDGE_MS, now, reader, early)) {
                    ResumeTrace.record("Stalled audio retry with ${p.totalBufferedDuration} ms buffered")
                    AppLog.line("NET", "audio read stalled: reconnecting at exact byte offset", anomaly = true)
                }
            }
            if (p != null && playing) {
                if (!local.on && session != null) coverOutage(p, now)
                rememberLocal(p)
                cache.checkpoint(p, roon, session)
            }
            if (local.on) publishLocal()
            updateInstallState(p, now)
            if (p != null) updates.record(this@PlayerService, p, session != null || staging)
            PlayerService.playing = playing && (session != null || staging || playingCache())
            if (playing && session != null) report()
            line = p?.let {
                val st = when (it.playbackState) { Player.STATE_IDLE -> "idle"; Player.STATE_BUFFERING -> "buffering"; Player.STATE_READY -> if (it.isPlaying) "playing" else "paused"; else -> "ended" }
                "$st, session ${session ?: "none"} at ${it.currentPosition} ms, buffered to ${it.bufferedPosition} ms, volume ${it.volume}"
            }
            if (lifeIsOver()) {
                Log.i(TAG, "idle for 15 minutes: stopping")
                AppLog.line("PLAYER", "idle for 15 minutes: the player stops")
                shutdown()
                stopSelf()
                return
            }
            main.postDelayed(this, TICK_MS)
        }
    }

    /** True once the app has been off screen, with no session open and the car's screen not used, for 15 minutes. */
    private fun lifeIsOver(): Boolean {
        val now = SystemClock.elapsedRealtime()
        val p = exo
        val open = session != null && p != null &&
            (p.playbackState == Player.STATE_READY || p.playbackState == Player.STATE_BUFFERING)
        if (appVisible || open || playingCache() || car.inUse(now, IDLE_MS) || (local.on && p?.isPlaying == true)) {
            lastActive = now
            return false
        }
        return now - maxOf(lastActive, lastVisible) > IDLE_MS
    }
}

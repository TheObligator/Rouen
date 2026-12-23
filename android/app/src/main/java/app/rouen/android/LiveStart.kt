package app.rouen.android

import android.os.Handler
import android.os.SystemClock
import androidx.media3.common.MediaItem
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import java.io.File
import java.util.concurrent.ExecutorService
import org.json.JSONObject

/** A paused decoder has no session, commands or audio focus. Only promote
 * it after the newly opened stream has caught the local playback clock. */
@UnstableApi
internal class LiveStart(
    private val main: Handler,
    private val buffer: ResumeBuffer,
    private val output: () -> ContinuousOutput,
    private val work: ExecutorService,
    private val build: () -> ExoPlayer,
    private val setStream: (ExoPlayer, MediaItem, Long) -> Unit,
    private val promote: (ExoPlayer, JSONObject, Long, Long) -> Unit,
    private val refresh: () -> Unit,
    private val audible: (JSONObject) -> Unit,
    private val buffering: (JSONObject) -> Unit,
    private val progress: (JSONObject, Long, Long, Long) -> Unit,
    private val fallback: (JSONObject) -> Unit
) {
    private var generation = 0L
    fun invalidateMatch() { generation++ }
    private var warming: ExoPlayer? = null
    private var pending: JSONObject? = null
    private var song: LastTrack? = null
    private var matched = false
    private var origin = 0L
    private var began = 0L
    private var waitingForSeek = false

    private var correction = 0L
    private var conflict = false
    private var remaining = Long.MAX_VALUE

    var reportedEmpty = false
        private set

    fun confirmed() = pending != null && matched && (warming?.bufferedPosition ?: 0L) > 0
    fun hasReserve() = confirmed() && (warming?.totalBufferedDuration ?: 0L) >= 30000

    fun sessionId() = pending?.opt("session")
    fun sessionOrigin() = pending?.optLong("origin") ?: 0L
    fun owns(id: Any?) = pending?.opt("session") == id && warming != null

    /** During cached playback the live decoder may already hold the next recording. */
    fun skipBuffered(songs: NextSong): Boolean {
        val next = warming ?: return false
        val cmd = pending ?: return false
        if (!confirmed() || next.playbackState != Player.STATE_READY) return false
        if (songs.preloadedNext(sessionId(), cmd.opt("queued")) &&
            next.mediaItemCount > 1 && next.getMediaItemAt(1).mediaId == "rouen-session-${cmd.opt("queued")}") {
            return advance(next, cmd)
        }
        val offset = songs.bufferedNext(sessionId(), sessionOrigin(), next.currentPosition, next.bufferedPosition)
            ?: return false
        if (output().discardBefore(next, offset)) cmd.put("joinedAt", offset) else next.seekTo(offset)
        handOver(next, cmd.put("play", true), (offset - cmd.optLong("position") - origin).coerceAtLeast(0L))
        return true
    }

    private fun advance(next: ExoPlayer, cmd: JSONObject): Boolean {
        val queued = cmd.opt("queued") ?: return false
        next.seekTo(1, 0L)
        next.removeMediaItems(0, 1)
        cmd.remove("queued")
        cmd.put("session", queued).put("origin", 0L).put("position", 0L).put("crossed", true)
        correction = 0
        handOver(next, cmd.put("play", true), 0L)
        return true
    }

    fun preload(id: Any, url: String) {
        val next = warming ?: return
        if (owns(id) || pending?.opt("queued") == id) return
        if (next.mediaItemCount > 1) next.removeMediaItems(1, next.mediaItemCount)
        next.addMediaItem(MediaItem.Builder().setUri(url).setMediaId("rouen-session-$id").build())
        pending?.put("queued", id)
    }

    fun cancel() {
        reportedEmpty = false
        invalidateMatch()
        val old = warming
        warming = null
        pending = null
        song = null
        old?.let { output().release(it) }
    }

    // Retain the remote session so the next Play can use it even if Roon
    // only sends "play" and never opens the same stream again.
    fun pause(played: Long) {
        val cmd = pending ?: return
        val base = cmd.optLong("position", 0L).coerceAtLeast(0L)
        val position = when {
            matched -> base + (played + origin).coerceAtLeast(0L)
            waitingForSeek -> CachePlayback.restoreOffset(requireNotNull(song).position, played, sessionOrigin(), base)
            else -> base
        }
        val next = warming
        if (matched && next != null && next.playbackState == Player.STATE_READY &&
            played + origin >= 0 && next.currentPosition <= position + 40 && next.bufferedPosition > position) {
            if (output().discardBefore(next, position)) cmd.put("joinedAt", position) else next.seekTo(position)
            handOver(next, cmd.put("play", false), played)
            return
        }
        cancel()
        fallback(JSONObject(cmd.toString()).put("play", false).put("position", position))
    }

    private fun handOver(next: ExoPlayer, cmd: JSONObject, played: Long) {
        warming = null
        pending = null
        song = null
        promote(next, cmd, played, correction)
    }

    fun confirm(track: LastTrack) {
        val expected = song ?: return
        if (!expected.sameOccurrence(track) || (track.length > 0 && expected.length > 0 &&
            kotlin.math.abs(expected.length - track.length) > 3000)) {
            // The worker asks Roon for the next track up to 15 seconds early.
            // Explicit stop/open commands still replace this decoder immediately.
            if (matched && remaining <= 20000L) return
            val cmd = pending ?: return
            cancel()
            fallback(cmd)
            return
        }
        // A restore can first open at zero, then seek the saved track.
        // Do not advance the transient stream using the local clip's clock.
        waitingForSeek = !matched && CachePlayback.awaitingSeek(
            expected.position, track.position, SystemClock.elapsedRealtime() - began)
        conflict = !matched && !waitingForSeek && kotlin.math.abs(expected.position - track.position) > 2000
        if (!matched && kotlin.math.abs(expected.position - track.position) <= 2000) {
            matched = true
            origin = expected.position - track.position
        }
    }

    fun begin(local: ExoPlayer, start: Long, duration: Long, track: LastTrack, cmd: JSONObject, url: String, retained: ExoPlayer? = null) {
        cancel()
        val next = retained ?: build()
        warming = next
        pending = cmd
        remaining = track.length - track.position
        song = track
        matched = retained != null
        conflict = false
        waitingForSeek = false
        origin = 0
        began = SystemClock.elapsedRealtime()
        val base = cmd.optLong("position", 0L).coerceAtLeast(0L)
        if (retained == null) {
            val item = MediaItem.Builder().setMediaId("rouen-session-${cmd.opt("session")}").setUri(url).build()
            setStream(next, item, base)
            next.prepare()
        }
        val uri = local.currentMediaItem?.localConfiguration?.uri
        val clip = if (uri?.scheme == "file" && uri.lastPathSegment == "start.ogg" &&
            !cmd.optBoolean("replay") && base == 0L && cmd.optLong("origin") == 0L) uri.path?.let(::File) else null
        var comparing = false
        var compared = clip == null
        var compareUntil = 0L
        correction = 0L
        var deadline = 12000L
        var nextRefresh = 300L
        var nextReport = 500L
        var nextProgress = 0L
        var retryAt = 0L
        var retryDelay = 2000L
        var emptySince: Long? = null
        var reported = false
        var probeAt = 0L
        var checkingPcm = false
        var cursorAt = 0L
        fun check() {
            if (warming !== next) return
            val elapsed = SystemClock.elapsedRealtime() - began
            // The final renderer clock can advance past the last decoded frame.
            val end = if (local.duration > 0) local.duration else duration
            val cursor = if (local.playbackState == Player.STATE_ENDED && end > 0) end else local.currentPosition
            val played = (cursor - start).coerceAtLeast(0L)
            val offset = ResumeAlignment.target(played, origin)
            val at = base + (offset ?: 0L)
            // An early recovery seek closes the empty stream just before opening
            // its replacement. Keep the clip audible across that command pair.
            val empty = next.playerError?.cause is java.io.FileNotFoundException
            if (empty && emptySince == null) emptySince = elapsed
            val failed = next.playerError != null && (!empty || elapsed - (emptySince ?: elapsed) >= 2000L)
            val fileLeft = end - cursor
            remaining = track.length - track.position - played
            if (matched && local.playWhenReady && local.playbackState == Player.STATE_ENDED &&
                remaining <= 350 && cmd.has("queued") && next.mediaItemCount > 1 &&
                next.getMediaItemAt(1).mediaId == "rouen-session-${cmd.opt("queued")}" &&
                next.duration > 0 && kotlin.math.abs(next.duration - at) <= 350 && advance(next, cmd)) return
            if (matched && local.playWhenReady && local.playbackState == Player.STATE_ENDED &&
                next.playbackState == Player.STATE_READY && offset != null && next.bufferedPosition + 250 >= at) {
                if (output().discardBefore(next, at)) cmd.put("joinedAt", at)
                else if (kotlin.math.abs(next.currentPosition - at) > 40) next.seekTo(at)
                handOver(next, cmd, played)
                return
            }
            val ready = next.playbackState == Player.STATE_READY && next.bufferedPosition >= at + 550
            val keep = !conflict && CachePlayback.keepLocal(remaining, fileLeft, matched, ready)
            if (!local.playWhenReady || local.playerError != null || local.playbackState == Player.STATE_ENDED ||
                (!keep && (failed || (!ready && elapsed >= deadline) || (!matched && elapsed > 3500)))) {
                val play = local.playWhenReady
                val position = when {
                    matched -> at
                    waitingForSeek -> CachePlayback.restoreOffset(track.position, played, sessionOrigin(), base)
                    else -> base
                }
                ResumeTrace.record("cache fallback matched=$matched waitingForSeek=$waitingForSeek position=$position played=$played")
                cancel()
                fallback(JSONObject(cmd.toString()).put("play", play).put("position", position))
                return
            }
            if (failed && !empty && elapsed >= retryAt) {
                next.prepare()
                retryAt = elapsed + retryDelay
                retryDelay = minOf(15000L, retryDelay * 2)
            }
            if (elapsed >= nextReport && next.playbackState == Player.STATE_BUFFERING &&
                ResumeStart.waitingForAudio(matched, local.isPlaying, base + cmd.optLong("origin"), next.bufferedPosition)) {
                reportedEmpty = true
                buffering(cmd)
                nextReport = elapsed + 1000L
            }
            if (!matched && elapsed >= nextRefresh) {
                refresh()
                nextRefresh = elapsed + if (elapsed < 3500) 300L else 2500L
            }
            // Roon waits for actual playback before seeking the restored track.
            if (!reported && waitingForSeek && !matched && local.isPlaying) {
                ResumeTrace.record("cached audio playing, ready for saved seek")
                reported = true
                audible(cmd)
            }
            if (matched && next.playbackState == Player.STATE_READY) {
                if (!compared && clip != null) {
                    if (compareUntil == 0L) compareUntil = elapsed + 1500L
                    if (elapsed >= compareUntil) {
                        compared = true
                    } else {
                        if (!comparing && next.bufferedPosition >= 1000L) {
                            comparing = true
                            val id = cmd.optString("session")
                            work.execute {
                                val measured = runCatching {
                                    buffer.window(id)?.let { ResumeAlignment.compare(clip, it, start) }
                                }.getOrNull()
                                main.post {
                                    if (warming !== next || compared) return@post
                                    compared = true
                                    if (measured != null) {
                                        correction = measured - origin
                                        origin = measured
                                        deadline = ResumeAlignment.timeout(measured)
                                        ResumeTrace.record("clip alignment correction ${correction} ms")
                                    } else ResumeTrace.record("no unique clip overlap")
                                }
                            }
                        }
                        main.postDelayed({ check() }, 20)
                        return
                    }
                }
                if (offset == null) {
                    main.postDelayed({ check() }, 40)
                    return
                }
                // Seek the silent input behind the audible cursor. The final cut
                // comes from decoded frames, never from the timer running this check.
                val nearEnd = fileLeft <= 1200
                val distance = at - next.currentPosition
                if (!checkingPcm && elapsed >= cursorAt && next.bufferedPosition > at + 350 &&
                    distance > (if (keep && fileLeft > 4500) 15000 else 2200)) {
                    if (!output().discardBefore(next, at - 1300)) next.seekTo(at - 1300)
                    cursorAt = elapsed + 800
                } else if (local.isPlaying && (!keep || nearEnd) && !checkingPcm &&
                    elapsed >= probeAt && next.bufferedPosition >= at + minOf(1400L, maxOf(300L, fileLeft - 150))) {
                    val probe = output().probe(local, next, requireStarted = true)
                    if (probe != null) {
                        val ticket = generation
                        checkingPcm = true
                        probeAt = elapsed + 350
                        work.execute {
                            val match = probe()
                            main.post {
                                fun valid() = ticket == generation && warming === next && local.isPlaying &&
                                    next.playbackState == Player.STATE_READY && matched
                                if (match == null || !valid()) {
                                    checkingPcm = false
                                    return@post
                                }
                                // Only start a verified overlap. An ambiguous clip must keep
                                // the silent decoder parked for the end-of-file fallback.
                                next.play()
                                output().afterPlaybackCommands {
                                    main.post {
                                        checkingPcm = false
                                        if (warming === next) {
                                            val delta = if (valid() && next.isPlaying) match.commit() else null
                                            if (delta == null) {
                                                next.pause()
                                            } else {
                                                val heard = (local.currentPosition - start).coerceAtLeast(0)
                                                val liveAt = (local.currentPosition + delta).coerceAtLeast(0)
                                                correction += liveAt - (base + heard + origin)
                                                ResumeTrace.record("PCM joined cache to live at $liveAt ms")
                                                handOver(next, cmd.put("joinedAt", liveAt), heard)
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                // An ambiguous match keeps the verified file audible. If the
                // file ends first, the ended path above uses the confirmed clock.
            }
            if (matched && compared && elapsed >= nextProgress && local.isPlaying && (retained != null || next.bufferedPosition > base)) {
                progress(cmd, at, fileLeft, next.bufferedPosition)
                nextProgress = elapsed + 1000L
            }
            main.postDelayed({ check() }, if (keep && fileLeft > 4500) 150 else 40)
        }
        check()
    }
}

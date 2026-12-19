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
    private val work: ExecutorService,
    private val build: () -> ExoPlayer,
    private val setStream: (ExoPlayer, MediaItem, Long) -> Unit,
    private val promote: (ExoPlayer, JSONObject, Long, Long) -> Unit,
    private val refresh: () -> Unit,
    private val audible: (JSONObject) -> Unit,
    private val buffering: (JSONObject) -> Unit,
    private val fallback: (JSONObject) -> Unit
) {
    private var warming: ExoPlayer? = null
    private var pending: JSONObject? = null
    private var song: LastTrack? = null
    private var matched = false
    private var origin = 0L
    private var waitingForSeek = false

    fun cancel() {
        val old = warming
        warming = null
        pending = null
        song = null
        old?.release()
    }

    // Retain the remote session so the next Play can use it even if Roon
    // only sends "play" and never opens the same stream again.
    fun pause(played: Long) {
        val cmd = pending ?: return
        val base = cmd.optLong("position", 0L).coerceAtLeast(0L)
        val position = if (matched) base + (played + origin).coerceAtLeast(0L) else base
        cancel()
        fallback(JSONObject(cmd.toString()).put("play", false).put("position", position))
    }

    fun confirm(track: LastTrack) {
        val expected = song ?: return
        if (!expected.matches(track)) {
            val cmd = pending ?: return
            cancel()
            fallback(cmd)
            return
        }
        // A restore can first open at zero, then seek the saved track.
        // Do not advance the transient stream using the local clip's clock.
        waitingForSeek = expected.position > 2000 && track.position < 2000 && !matched
        if (!matched && kotlin.math.abs(expected.position - track.position) <= 2000) {
            matched = true
            origin = expected.position - track.position
        }
    }

    fun begin(local: ExoPlayer, start: Long, track: LastTrack, cmd: JSONObject, url: String) {
        cancel()
        val next = build()
        warming = next
        pending = cmd
        song = track
        matched = false
        waitingForSeek = false
        origin = 0
        val began = SystemClock.elapsedRealtime()
        val base = cmd.optLong("position", 0L).coerceAtLeast(0L)
        val item = MediaItem.Builder().setMediaId("rouen-session-${cmd.opt("session")}").setUri(url).build()
        setStream(next, item, base)
        next.prepare()
        val uri = local.currentMediaItem?.localConfiguration?.uri
        val clip = if (uri?.scheme == "file" && uri.lastPathSegment == "start.ogg" &&
            !cmd.optBoolean("replay") && base == 0L && cmd.optLong("origin") == 0L) uri.path?.let(::File) else null
        var comparing = false
        var compared = clip == null
        var compareUntil = 0L
        var correction = 0L
        var deadline = 12000L
        var nextRefresh = 300L
        var nextReport = 500L
        var emptySince: Long? = null
        var reported = false
        var target = -1L
        fun check() {
            if (warming !== next) return
            val elapsed = SystemClock.elapsedRealtime() - began
            val played = (local.currentPosition - start).coerceAtLeast(0L)
            val offset = ResumeAlignment.target(played, origin)
            val at = base + (offset ?: 0L)
            // An early recovery seek closes the empty stream just before opening
            // its replacement. Keep the clip audible across that command pair.
            val empty = next.playerError?.cause is java.io.FileNotFoundException
            if (empty && emptySince == null) emptySince = elapsed
            val failed = next.playerError != null && (!empty || elapsed - (emptySince ?: elapsed) >= 2000L)
            if (!local.playWhenReady || failed || elapsed >= deadline ||
                (!matched && elapsed > 3500) || local.playbackState == Player.STATE_ENDED) {
                val play = local.playWhenReady
                cancel()
                fallback(JSONObject(cmd.toString()).put("play",play).put("position",if (matched) at else base))
                return
            }
            if (elapsed >= nextReport && next.playbackState == Player.STATE_BUFFERING &&
                ResumeStart.waitingForAudio(matched, local.isPlaying, base + cmd.optLong("origin"), next.bufferedPosition)) {
                buffering(cmd)
                nextReport = elapsed + 1000L
            }
            if (!matched && elapsed >= nextRefresh) {
                refresh()
                nextRefresh = elapsed + 300L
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
                val localLeft = if (local.duration > 0) local.duration - local.currentPosition else 0L
                val wantedLead = if (localLeft > 3_500L) 2_000L else 550L
                if ((target < 0 || at > target + 100) && next.bufferedPosition >= at + wantedLead) {
                    target = at + 150
                    next.seekTo(target)
                } else if (target >= 0 && at >= target && at <= target + 100 &&
                    kotlin.math.abs(next.currentPosition - target) < 100) {
                    warming = null
                    pending = null
                    song = null
                    promote(next, cmd, played, correction)
                    return
                }
            }
            main.postDelayed({ check() }, if (target < 0) 40 else 10)
        }
        check()
    }
}

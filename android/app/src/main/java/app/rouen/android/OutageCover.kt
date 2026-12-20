package app.rouen.android

import android.os.Handler
import android.os.SystemClock
import androidx.media3.common.MediaItem
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import java.util.concurrent.ExecutorService
import kotlin.math.abs

/** Prepare before starvation. The live player remains the owner through
 * lookup, decoder warmup and matching. All ownership checks run on main. */
@UnstableApi
internal class OutageCover(
    private val main: Handler, private val work: ExecutorService, private val lookup: (String, LastTrack) -> ResumeCache.Audio?,
    private val build: () -> ExoPlayer, private val output: () -> ContinuousOutput
) {
    private var pending: ExoPlayer? = null
    private var version = 0L
    private var busy = false
    private var after = 0L
    private var lastBuffer = -1L
    private var lastPlayer: ExoPlayer? = null

    fun cancel() {
        version++
        after = 0
        busy = false
        pending?.let { output().release(it) }
        pending = null
        lastBuffer = -1
        lastPlayer = null
    }

    fun watch(p: ExoPlayer, server: String, track: LastTrack, now: Long,
              valid: () -> Boolean,
              accept: (ExoPlayer, ResumeCache.Audio, Long, Long, Boolean) -> Unit) {
        val boundary = p.bufferedPosition
        val slow = p === lastPlayer && boundary <= lastBuffer
        lastBuffer = boundary
        lastPlayer = p
        if (busy || now < after || !CoverPolicy.prepare(p.playWhenReady, slow, p.totalBufferedDuration,
                p.playbackState == Player.STATE_BUFFERING)) return
        val clock = p.currentPosition
        val ticket = ++version
        busy = true
        after = now + 4000
        fun allowed() = ticket == version && valid() && p.playWhenReady && p.playerError == null &&
            (p.isPlaying || p.playbackState == Player.STATE_BUFFERING) && p.bufferedPosition <= boundary + 300 &&
            p.currentPosition >= clock && p.currentPosition - clock <= 8000
        fun discard() {
            if (ticket != version) return
            cancel()
            // Throttle misses only for this playback attempt. A new Play
            // must not inherit a cancelled lookup's cooldown.
            after = now + 4000
        }
        work.execute {
            val hit = lookup(server, track)
            main.post open@{
                if (!allowed() || hit == null || hit.duration - hit.start < p.totalBufferedDuration + 800) {
                    discard()
                    return@open
                }
                val cached = build()
                pending = cached
                var cursor = (hit.start + p.currentPosition - clock - 700).coerceAtLeast(0)
                cached.setMediaItem(MediaItem.Builder().setUri(hit.uri).setMediaId("cached-start").build(), cursor)
                cached.prepare()
                var tried = false
                fun check() {
                    if (!allowed() || cached.playerError != null || SystemClock.elapsedRealtime() - now > 9000) {
                        discard()
                        return
                    }
                    val at = hit.start + p.currentPosition - clock
                    if (at - cursor > 3100) {
                        cursor = at - 750
                        tried = false
                        cached.seekTo(cursor)
                    } else if (cached.playbackState == Player.STATE_READY && p.totalBufferedDuration < 2400) {
                        val probe = output().probe(p, cached)
                        if (probe != null && (!tried || p.isPlaying)) {
                            tried = true
                            work.execute {
                                val match = probe()
                                main.post finish@{
                                    if (!allowed()) { discard(); return@finish }
                                    val delta = if (cached.playbackState == Player.STATE_READY) match?.commit() else null
                                    if (delta != null) {
                                        pending = null
                                        busy = false
                                        accept(cached, hit, p.currentPosition, p.currentPosition + delta, true)
                                    } else main.postDelayed({ check() }, 220)
                                }
                            }
                            return
                        }
                        if (p.playbackState == Player.STATE_BUFFERING && abs(cached.currentPosition - at) <= 8000) {
                            // No unique overlap. Never interrupt advancing live audio.
                            cached.seekTo(at)
                            pending = null
                            busy = false
                            accept(cached, hit, p.currentPosition, at, false)
                            return
                        }
                    }
                    main.postDelayed({ check() }, 80)
                }
                check()
            }
        }
    }
}

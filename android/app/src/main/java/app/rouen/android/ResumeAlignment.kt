package app.rouen.android

import androidx.media3.common.util.UnstableApi
import androidx.media3.decoder.opus.OpusLibrary
import java.io.File
import kotlin.math.sqrt

/** Correlate only already-buffered audio. A negative origin means the start of
 * the new stream is still ahead of the listener, even at live position zero. */
internal object ResumeAlignment {
    private external fun decode(packets: Array<ByteArray>): ShortArray?

    @UnstableApi
    fun compare(file: File, window: ResumeWindow, start: Long): Long? {
        if (!OpusLibrary.isAvailable() || file.length() !in 1..2_000_000L) return null
        val live = decode(window.opusPackets(50) ?: return null) ?: return null
        val saved = ResumeWindow()
        saved.open("clip", 0)
        val bytes = file.readBytes()
        saved.read("clip", bytes, 0, bytes.size)
        val clip = decode(saved.opusPackets(1500) ?: return null) ?: return null
        return origin(clip, live, start)
    }

    // The first 200 ms may differ as the new Opus encoder warms up. Require
    // a strong, unique normalized correlation across the rest of the second.
    fun origin(clip: ShortArray, live: ShortArray, start: Long): Long? {
        if (live.size < 1000 || clip.size < 1000 || start !in 0L until clip.size.toLong()) return null
        var power = 0L
        for (i in 200 until 1000) power += live[i] * live[i]
        if (power < 800L * 32 * 32) return null
        val scores = DoubleArray(clip.size - 999)
        var best = 0
        var energy = 0L
        for (i in 200 until 1000) energy += clip[i] * clip[i]
        for (at in scores.indices) {
            if (at > 0) {
                val first = clip[at + 199]
                val last = clip[at + 999]
                energy += last * last - first * first
            }
            if (energy < 800L * 32 * 32) continue
            var dot = 0L
            for (i in 200 until 1000) dot += clip[at + i] * live[i]
            scores[at] = dot / sqrt(energy.toDouble() * power)
            if (scores[at] > scores[best]) best = at
        }
        if (scores[best] < 0.90 || scores.indices.any {
                kotlin.math.abs(it - best) > 20 && scores[it] >= scores[best] - 0.06
            }) return null
        return start - best
    }

    // Extend only for a verified overlap beyond the usual deadline, bounded
    // by the private clip length plus a short margin for the final seek.
    fun timeout(origin: Long) = (3000L - origin).coerceIn(12000L, 26000L)

    fun target(played: Long, origin: Long): Long? = (played + origin).takeIf { it >= 0 }
}

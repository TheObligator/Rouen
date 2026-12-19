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
        if (!OpusLibrary.isAvailable() || file.length() !in 1..24L * 1024 * 1024 + 131072) return null
        val live = decode(window.opusPackets(50) ?: return null) ?: return null
        val (packets, base) = slice(file, start) ?: return null
        val clip = decode(packets) ?: return null
        return origin(clip, live, start - base)
    }

    // Decode only the neighbourhood of the resume point, even on long tracks.
    fun slice(file: File, start: Long): Pair<Array<ByteArray>, Long>? {
        val saved = ResumeWindow()
        saved.open("clip", 0)
        var base = 0L
        val page = ByteArray(65536)
        java.io.DataInputStream(file.inputStream().buffered()).use { input ->
            var number = 0
            var previous = 0L
            while (previous < start + 22000 && input.available() > 0) {
                input.readFully(page, 0, 27)
                if (page.decodeToString(0, 4) != "OggS") return null
                val segments = page[26].toInt() and 255
                input.readFully(page, 27, segments)
                var bytes = 0
                for (i in 27 until 27 + segments) bytes += page[i].toInt() and 255
                input.readFully(page, 27 + segments, bytes)
                val fields = java.nio.ByteBuffer.wrap(page).order(java.nio.ByteOrder.LITTLE_ENDIAN)
                val end = fields.getLong(6)
                if (number++ >= 2) {
                    if (end <= previous * 48 || end > 720000L * 48) return null
                    previous = end / 48
                    if (previous <= start - 4000) { base = previous; continue }
                    fields.putLong(6, end - base * 48)
                }
                saved.read("clip", page, 0, 27 + segments + bytes)
            }
        }
        return (saved.opusPackets(1500) ?: return null) to base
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

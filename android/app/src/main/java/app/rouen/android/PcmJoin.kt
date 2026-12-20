package app.rouen.android

import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.abs
import kotlin.math.sqrt

/** Find the first *unplayed* frame. Only the search is decimated. Playback
 * uses the original interleaved bytes including all low bits of lossless audio. */
internal object PcmJoin {
    fun cut(tail: FloatArray, next: FloatArray, rate: Int): Int? {
        if (rate !in 8000..192000 || tail.size < rate / 7 || next.size < tail.size) return null
        val step = rate / 4000
        fun average(x: FloatArray) = FloatArray(x.size / step) { i ->
            var s = 0f
            for (k in 0 until step) s += x[i * step + k]
            s / step
        }
        val a = average(tail)
        val b = average(next)
        val scores = DoubleArray(b.size - a.size + 1)
        var best = 0
        for (i in scores.indices) {
            scores[i] = score(a, b, i)
            if (scores[i] > scores[best]) best = i
        }
        if (scores[best] < .43 || scores.indices.any {
            abs(it - best) > 12 && scores[it] > scores[best] - .055
        }) return null
        var peak = 0.0
        var at = 0
        for (i in maxOf(0, (best - 2) * step)..minOf(next.size - tail.size, (best + 2) * step)) {
            val value = score(tail, next, i)
            if (value > peak) { peak = value; at = i }
        }
        return (at + tail.size).takeIf { peak >= .94 }
    }

    private fun score(a: FloatArray, b: FloatArray, at: Int): Double {
        var aa = 0.0
        var bb = 0.0
        var ab = 0.0
        for (j in a.indices) {
            val x = a[j]
            val y = b[at + j]
            aa += x * x
            bb += y * y
            ab += x * y
        }
        return if (minOf(aa, bb) < a.size * 1e-8) 0.0 else ab / sqrt(aa * bb)
    }

    data class Layout(val rate: Int, val channels: Int, val width: Int, val floating: Boolean) {
        val stride = width * channels

        fun mono(blocks: List<ByteBuffer>): FloatArray {
            val samples = FloatArray(blocks.sumOf { it.remaining() } / stride)
            var i = 0
            for (source in blocks) {
                val b = source.duplicate().order(ByteOrder.LITTLE_ENDIAN)
                while (b.remaining() >= stride) {
                    val pos = b.position()
                    samples[i++] = when {
                        floating -> b.float
                        width == 2 -> b.short / 32768f
                        width == 3 -> { b.get(); b.short / 32768f }
                        else -> b.int / 2147483648f
                    }
                    b.position(pos + stride)
                }
            }
            return samples
        }
    }
}

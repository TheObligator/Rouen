package app.rouen.android

import org.json.JSONObject
import kotlin.math.roundToLong

/** One track in a stream that can span several songs. Media3 uses milliseconds throughout. */
class TrackProgress(val durationMs: Long, val positionMs: Long) {
    /** Only count audio actually played since the Roon sample. The stream clock stops during pauses and buffering. */
    fun positionAt(sampleStreamMs: Long, currentStreamMs: Long): Long? {
        if (durationMs <= 0) return null
        val start = positionMs.coerceIn(0L, durationMs)
        val played = (currentStreamMs - sampleStreamMs).coerceIn(0L, durationMs - start)
        return start + played
    }

    /** Aim at the expected song boundary. Roon may still be reporting the final second. */
    fun nextPollMs(playing: Boolean): Long = if (playing && durationMs > 0)
        (durationMs - positionMs).coerceIn(500L, POLL_MS) else POLL_MS

    companion object {
        const val POLL_MS = 5000L

        /** Both fields of /api/phone/now are in seconds, including fractional positions. */
        fun fromRoon(now: JSONObject): TrackProgress {
            fun millis(key: String): Long {
                val seconds = now.optDouble(key, 0.0)
                return if (seconds.isFinite() && seconds > 0) (seconds * 1000).roundToLong() else 0L
            }
            return TrackProgress(millis("length"), millis("seek"))
        }
    }
}

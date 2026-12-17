package app.rouen.android

import androidx.media3.common.Player
import org.json.JSONObject

/** Capabilities and settings from the same sample as the displayed track. */
data class TrackControls(val track: String, val seekable: Boolean, val shuffle: Boolean, val loop: String) {
    val repeatMode: Int get() = when (loop) {
        "loop" -> Player.REPEAT_MODE_ALL
        "loop_one" -> Player.REPEAT_MODE_ONE
        else -> Player.REPEAT_MODE_OFF
    }

    fun request(op: String, value: Any): JSONObject = JSONObject()
        .put("track", track).put("op", op).put("value", value)

    companion object {
        const val JUMP_MS = 10_000L

        fun fromRoon(now: JSONObject): TrackControls? {
            val c = now.optJSONObject("controls") ?: return null
            val track = c.opt("track") as? String ?: return null
            if (track.isBlank()) return null
            return TrackControls(track, c.optBoolean("seekable"), c.optBoolean("shuffle"), c.optString("loop"))
        }

        fun loopFor(mode: Int): String? = when (mode) {
            Player.REPEAT_MODE_ALL -> "loop"
            Player.REPEAT_MODE_ONE -> "loop_one"
            Player.REPEAT_MODE_OFF -> "disabled"
            else -> null
        }
    }
}

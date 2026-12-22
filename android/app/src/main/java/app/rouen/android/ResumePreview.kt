package app.rouen.android

import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.SilenceMediaSource
import org.json.JSONObject
import kotlin.math.roundToLong

/** Replace in place so car controllers always see a current item between Roon streams. */
@UnstableApi
internal fun ExoPlayer.preparePreview(track: LastTrack) {
    playWhenReady = false
    setMediaSource(SilenceMediaSource(maxOf(track.length, track.position + 1000L) * 1000L), track.position)
    prepare()
}

/** Metadata for an idle phone. The server validates the original selection again on Play. */
internal class ResumePreview private constructor(
    val request: JSONObject, val title: String, val artist: String, val album: String,
    val positionMs: Long, val durationMs: Long, val cover: String?, val occurrence: String = ""
) {
    val live get() = request.optBoolean("live")
    val fromHome get() = !live && request.optBoolean("from_home")
    fun track() = LastTrack(title, artist, album, durationMs, positionMs, cover.orEmpty(), occurrence)

    // The phone's cached title may predate listening on the PC. Only an
    // explicit, still pending Play may follow the server's home selection.
    fun acceptsPlay(displayed: LastTrack?, now: Long, until: Long) =
        now < until && (fromHome || track().matches(displayed))

    // Allow one refresh interval plus network slack for an already prepared recording.
    fun canStartDuringRefresh(displayed: LastTrack?, confirmedAt: Long?, now: Long) =
        confirmedAt != null && now - confirmedAt in 0L..30_000L &&
            track().sameOccurrence(displayed) && positionMs == displayed?.position

    companion object {
        private fun JSONObject.millis(key: String) =
            ((optDouble(key, 0.0).takeIf { it.isFinite() } ?: 0.0).coerceIn(0.0, 86400.0) * 1000).roundToLong()

        fun fetch(api: Api, device: String): ResumePreview? {
            val reply = api.get("/api/phone/resume?device_id=$device&wait=1", 5000)
            if (reply.code != 200) error("resume unavailable")
            val data = reply.json()
            if (data?.optBoolean("phone_play") == true) api.phonePlay = true
            read(data)?.let { return it }
            if (data?.has("zone") == true) return fromZone(data.optJSONObject("zone"))
            val zone = run {
                val old = api.get("/api/phone/now?device_id=$device", 5000)
                if (old.code != 200) error("Phone still joining")
                old.json()
            }
            if (zone == null || zone.isNull("zone_id")) error("Phone still joining")
            return fromZone(zone)
        }

        // Roon still holds the queue. Play goes to the transport, never through queue reconstruction.
        fun fromZone(zone: JSONObject?): ResumePreview? {
            if (zone == null || zone.optString("state") !in setOf("paused", "stopped")) return null
            if (zone.isNull("zone_id") || zone.isNull("title") || zone.optString("title").isBlank()) return null
            val length = zone.millis("length")
            val position = zone.millis("seek")
            return ResumePreview(JSONObject().put("live", true), zone.getString("title"),
                zone.optString("artist", ""), zone.optString("album", ""), position, length,
                if (zone.isNull("image_key")) null else zone.optString("image_key"), zone.optString("queue_item_id", ""))
        }

        fun read(reply: JSONObject?): ResumePreview? {
            val request = reply?.optJSONObject("preview") ?: return null
            val item = request.optJSONObject("now_playing") ?: return null
            if (!request.optBoolean("preview") || request.optString("kind") != "play_now" ||
                request.optString("zone_or_output_id").isBlank() || !request.has("offset")) return null
            val title = item.optString("line1")
            if (title.isBlank()) return null
            val pos = item.millis("seek_position")
            val duration = item.millis("length")
            return ResumePreview(request, title, item.optString("line2"), item.optString("line3"),
                if (duration > 0) pos.coerceAtMost(duration - 1) else pos, duration,
                if (item.isNull("image_key")) null else item.optString("image_key").takeIf { it.isNotBlank() })
        }
    }
}

/** Display only. No playback request, zone id or credentials survive an app restart. */
internal data class LastTrack(val title: String, val artist: String, val album: String, val length: Long, val position: Long, val image: String = "",
                              val occurrence: String = "") {
    fun matches(other: LastTrack?) = other != null && title == other.title && album == other.album &&
        artist == other.artist && (image.isBlank() || other.image.isBlank() || image == other.image)

    fun sameOccurrence(other: LastTrack?) = matches(other) && other != null &&
        (occurrence.isBlank() || other.occurrence.isBlank() || occurrence == other.occurrence)

    fun encode(server: String) = JSONObject().put("server", server).put("title", title)
        .put("artist", artist).put("album", album).put("length", length).put("position", position).put("image", image).put("occurrence", occurrence).toString()

    companion object {
        fun decode(raw: String?, server: String): LastTrack? = runCatching {
            val j = JSONObject(raw ?: return null)
            if (j.getString("server") != server || j.getString("title").isBlank()) return null
            LastTrack(j.getString("title"), j.getString("artist"), j.getString("album"),
                j.getLong("length"), j.getLong("position"), j.optString("image", ""), j.optString("occurrence", ""))
        }.getOrNull()
    }
}

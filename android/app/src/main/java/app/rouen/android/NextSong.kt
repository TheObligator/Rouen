package app.rouen.android

import org.json.JSONObject

/** Roon can name the successor before the old audio ends. The zone seek
 * alone is never a safe place to split a recording. Main thread only. */
internal class NextSong {
    data class Entry(val track: LastTrack, val session: String, val position: Long)
    private var sequence = 0L
    private var expected: LastTrack? = null
    private var expiresAt = 0L
    private var nextProbe = 0L
    private var id = ""
    private var boundary: Long? = null
    private var destination: String? = null
    private var released = false

    fun clear() {
        sequence++
        expected = null
        boundary = null
        destination = null
        released = false
    }

    /** Hold early metadata until the phone reaches the boundary. If no
     * decoder information arrives, fall back to the normal now-playing poll. */
    fun defer(session: Any, current: LastTrack, upcoming: LastTrack, now: Long): Boolean {
        if (expected?.matches(upcoming) == true && id == session.toString()) {
            if (!released && (boundary != null || now < expiresAt)) return true
            clear()
            return false
        }
        clear()
        if (current.matches(upcoming) || current.length - current.position !in 1..25000L ||
            upcoming.position !in 0..2000L || upcoming.length < 3000L ||
            upcoming.title.isBlank() || upcoming.artist.isBlank() || upcoming.album.isBlank()) return false
        id = session.toString()
        expected = upcoming.copy(position = 0)
        expiresAt = now + 5000L
        nextProbe = 0
        return true
    }

    /** Returns true once to refresh the phone's song metadata. */
    fun report(report: JSONObject, now: Long): Boolean {
        if (expected == null || released || report.optString("session") != id) return false
        // A pause can outlast the probe timeout. Once known, only the
        // playhead reaching the boundary should advance the saved song.
        val end = boundary
        val ready = if (end == null) now >= expiresAt else report.optLong("position") >= end
        if (ready) {
            released = true
            return true
        }
        if (now in nextProbe until expiresAt && report.optString("state") == "playing") {
            nextProbe = now + 2500
            report.put("cache_next", true).put("cache_request", sequence)
        }
        return false
    }

    /** Roon already advanced. Move only to confirmed audio in this decoder's queue. */
    fun bufferedNext(session: Any?, origin: Long, position: Long, buffered: Long): Long? {
        val offset = (boundary ?: return null) - origin
        if (released || id != session?.toString() || destination != id) return null
        return offset.takeIf { it > position && buffered >= it + 150 }
    }

    fun preloadedNext(session: Any?, queued: Any?) =
        !released && queued != null && id == session?.toString() && destination == queued.toString() && destination != id

    fun takeCrossing(session: Any, position: Long): Boolean {
        if (id != session.toString() || destination != id || position < (boundary ?: return false)) return false
        destination = null
        return true
    }

    fun accept(request: Long, info: JSONObject, origin: Long, now: Long): Entry? {
        val song = expected ?: return null
        if (request != sequence || released || now >= expiresAt) return null
        val target = info.optLong("session", -1)
        val end = info.optLong("boundary", -1)
        val start = info.optLong("start", -1)
        if (target < 1 || end <= origin || (boundary != null && end != boundary)) return null
        val same = target.toString() == id
        if (start != (if (same) end else 0L)) return null
        if (boundary == null) expiresAt = now + 21000L
        boundary = end
        destination = target.toString()
        return Entry(song, target.toString(), if (same) start - origin else 0)
    }
}

package app.rouen.android

import org.json.JSONObject

/** Roon can name the successor before the old audio ends. The zone seek
 * alone is never a safe place to split a recording. Main thread only. */
internal class NextSong {
    data class Entry(val track: LastTrack, val session: String, val position: Long)
    private var sequence = 0L
    private var expected: LastTrack? = null
    private var awaitingTitle: String? = null

    // Once Media3 has actually changed items, a late title belongs to
    // that item. The old song's remaining time no longer applies.
    fun awaitingItem(session: Any) = awaitingTitle == session.toString()

    fun itemChanged(session: Any) {
        clear()
        awaitingTitle = session.toString()
    }
    private var remaining = 0L
    private var estimate: Long? = null
    private var saved = false
    private var entry: Entry? = null
    private var retryAt = 0L
    // The first acknowledgement may precede the successor's first complete page.
    fun snapshot(now: Long): Entry? {
        if (!waiting || now < retryAt) return null
        val item = entry ?: return null
        retryAt = now + 4000
        return item
    }
    val ready get() = expected != null && released
    val waiting get() = expected != null && !released
    fun delay(position: Long): Long? = if (waiting && (destination == null || destination == id))
        ((boundary ?: estimate ?: position + 100) - position).coerceIn(40, 1000) else null
    private var nextProbe = 0L
    private var id = ""
    private var boundary: Long? = null
    private var destination: String? = null
    private var released = false

    fun clear() {
        awaitingTitle = null
        sequence++
        expected = null
        estimate = null
        saved = false
        entry = null
        boundary = null
        destination = null
        released = false
    }

    /** Hold early metadata until the phone reaches the boundary. If no
     * decoder information arrives, use the advancing playhead for display only. */
    fun defer(session: Any, current: LastTrack, upcoming: LastTrack, now: Long, audibleEnd: Long? = null): Boolean {
        if (awaitingTitle == session.toString()) {
            if (!current.matches(upcoming) || current.occurrence != upcoming.occurrence ||
                upcoming.position in 0..2000) awaitingTitle = null
            return false
        }
        if (expected?.matches(upcoming) == true && expected?.occurrence == upcoming.occurrence && id == session.toString()) {
            if (!released) {
                if (audibleEnd != null) estimate = audibleEnd
                return true
            }
            clear()
            return false
        }
        clear()
        val repeat = current.occurrence.isNotEmpty() && upcoming.occurrence.isNotEmpty() &&
            current.occurrence != upcoming.occurrence
        if ((!repeat && current.matches(upcoming)) || upcoming.title.isBlank()) return false
        if (audibleEnd == null && (current.length - current.position !in 1..25000L ||
            upcoming.position !in 0..2000L || upcoming.length < 3000L ||
            upcoming.artist.isBlank() || upcoming.album.isBlank())) return false
        // This describes the outgoing recording only. It cannot authorize a seek or cache split.
        estimate = audibleEnd
        id = session.toString()
        expected = upcoming.copy(position = 0)
        remaining = current.length - current.position
        nextProbe = now
        return true
    }

    /** Returns true once to refresh the phone's song metadata. */
    fun report(report: JSONObject, now: Long): Boolean {
        if (expected == null || released || report.optString("session") != id) return false
        if (report.optString("state") != "playing") return false
        val at = report.optLong("position")
        if (estimate == null) estimate = at + remaining
        // An estimate may move the label only. Never seek, split or cache by it.
        if (at >= (boundary ?: estimate!!) && (destination == null || destination == id)) {
            released = true
            return true
        }
        if (!saved && now >= nextProbe) {
            nextProbe = now + if ((boundary ?: estimate!!) - at < 3000) 400 else 1500
            report.put("cache_next", true).put("timing", true).put("cache_request", sequence)
        }
        return false
    }

    fun entering(session: Any?) = waiting && session != null && session.toString() != id &&
        (destination == null || destination == session.toString())

    fun elapsed(position: Long) = (position - (boundary ?: estimate ?: position)).coerceAtLeast(0)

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
        if (request != sequence || released || saved) return null
        val target = info.optLong("session", -1)
        val end = info.optLong("boundary", -1)
        val start = info.optLong("start", -1)
        if (target < 1 || end <= origin || (boundary != null && end != boundary)) return null
        val same = target.toString() == id
        if (start != (if (same) end else 0L)) return null
        if (destination != null && destination != target.toString()) return null
        boundary = end
        destination = target.toString()
        if (info.optBoolean("timingOnly")) {
            nextProbe = now + 600
            return null
        }
        saved = true
        retryAt = now + 2000
        return Entry(song, target.toString(), if (same) start - origin else 0).also { entry = it }
    }
}

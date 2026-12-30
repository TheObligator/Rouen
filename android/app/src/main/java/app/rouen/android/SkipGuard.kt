package app.rouen.android

/** One outstanding skip in each direction until new audio plays. Main thread only. */
class SkipGuard {
    class Request(val op: String, val track: String?, val session: Any?, val started: Long) {
        val operation = java.util.UUID.randomUUID().toString()
        @Volatile var accepted = false
        @Volatile var cancelled = false
            internal set
        /** Presses of Previous made before this one was answered. */
        var again = 0
        /** The song Roon chose for this Previous, as the server names it. Null from a server before 2.1.1-t85. */
        @Volatile var landed: String? = null
        /** Roon took it, and [now] is where it landed. Null when the server doesn't say. */
        fun land(now: org.json.JSONObject?): org.json.JSONObject? {
            // [accepted] last: the main thread reads it first.
            landed = now?.optJSONObject("controls")?.optString("track")?.takeIf { it.isNotBlank() }
            accepted = true
            return now
        }
        fun sendable(now: Long) = !cancelled && now - started < 3000L
    }

    private var pending: Request? = null

    fun begin(op: String, track: String?, session: Any?, now: Long): Request? {
        val old = pending
        if (op == "previous" && old?.op == op) {
            // The usual double press: start this song again, then the one before. Roon has already shown where the
            // first one landed, so the second needs no new stream to be told from a repeat of it.
            old.landed?.let { song ->
                clear()
                return Request(op, song, session, now).also { pending = it }
            }
            if (!old.accepted && now - old.started < AGAIN_MS) { old.again++; return null }
        }
        // Previous can restart the current song. Let a second press go back
        // once the replacement stream opens, even before audio is audible.
        val restarted = op == "previous" && old?.op == op && old.accepted &&
            track != null && track == old.track && session != null && old.session != null && session != old.session
        if (!restarted && old != null && old.op == op && now - old.started < (if (old.accepted) 30000L else 12000L)) return null
        clear()
        return Request(op, track, session, now).also { pending = it }
    }

    /** The next press that waited for [answered], now that it is known where that one landed. */
    fun next(answered: Request, session: Any?, now: Long): Request? {
        if (answered !== pending || answered.again == 0 || answered.landed == null || now - answered.started >= AGAIN_MS) return null
        val left = answered.again - 1
        return begin("previous", null, session, now)?.also { it.again = left }
    }

    fun clear(request: Request? = pending) {
        if (request !== pending) return
        pending?.cancelled = true
        pending = null
    }

    /** A stop, an HTTP acknowledgement or early metadata alone can't complete a skip. */
    fun playing(track: String?, session: Any, crossedBoundary: Boolean = false): Request? {
        val old = pending ?: return null
        // A press still waits for the answer to this one.
        if (old.again > 0 && !old.accepted) return null
        val changed = track != null && old.track != null && old.track != track
        if (!crossedBoundary && (session == old.session ||
            (!changed && old.op != "previous" && old.track != null))) return null
        clear()
        return old
    }

    private companion object {
        /** A press this long after the last is a new one, under the older rules. */
        const val AGAIN_MS = 5000L
    }
}

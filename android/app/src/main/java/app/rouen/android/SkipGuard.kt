package app.rouen.android

/** One outstanding skip in each direction until new audio plays. Main thread only. */
internal class SkipGuard {
    class Request(val op: String, val track: String?, val session: Any?, val started: Long) {
        @Volatile var cancelled = false
            internal set
        fun sendable(now: Long) = !cancelled && now - started < 3000L
    }

    private var pending: Request? = null

    fun begin(op: String, track: String?, session: Any?, now: Long): Request? {
        val old = pending
        if (old != null && old.op == op && now - old.started < 30000L) return null
        clear()
        return Request(op, track, session, now).also { pending = it }
    }

    fun clear(request: Request? = pending) {
        if (request !== pending) return
        pending?.cancelled = true
        pending = null
    }

    /** A stop, an HTTP acknowledgement or early metadata alone can't complete a skip. */
    fun playing(track: String?, session: Any, crossedBoundary: Boolean = false): Request? {
        val old = pending ?: return null
        if (session == old.session && !crossedBoundary && (track == null || old.track == null || old.track == track)) return null
        clear()
        return old
    }
}

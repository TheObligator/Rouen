package app.rouen.android

/** A single explicit request, consumed by the next confirmed session or cancelled locally. */
internal class ReconnectPlay {
    private var server: String? = null
    private var session: Any? = null
    private var until = 0L
    val pending get() = session != null

    fun hold(host: String, id: Any, now: Long) {
        if (pending) return
        server = host
        session = id
        until = now + 12000
    }

    fun expired(now: Long) = pending && now >= until

    fun consume(host: String?, id: Any?, now: Long): Boolean {
        val ok = pending && server == host && session == id && !expired(now)
        cancel()
        return ok
    }

    fun cancel() { session = null; server = null }
}

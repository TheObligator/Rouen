package app.rouen.android

import java.util.concurrent.Executors

/** Detach a generation atomically. Disconnect may block on a socket lock,
 * so it must never happen on the audio or UI thread. */
internal class TransferScope(private val dispatch: (Runnable) -> Unit = { closer.execute(it) }) {
    private val calls = mutableSetOf<Call>()
    @Volatile var generation = 0L
        private set

    inner class Call(val cancel: () -> Unit, private val token: Long) {
        val stale get() = token != generation
        fun finish(): Boolean = synchronized(this@TransferScope) {
            calls.remove(this)
            !stale
        }
    }

    @Synchronized fun begin(cancel: () -> Unit) = Call(cancel, generation).also { calls.add(it) }

    fun invalidate() {
        val old = synchronized(this) {
            generation++
            calls.toList().also { calls.clear() }
        }
        old.forEach { call -> dispatch(Runnable { runCatching { call.cancel() } }) }
    }

    private companion object {
        val closer = Executors.newFixedThreadPool(4) { Thread(it, "rouen-cancel").apply { isDaemon = true } }
    }
}

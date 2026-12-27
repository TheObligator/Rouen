package app.rouen.android

import android.content.Context
import android.os.SystemClock
import java.io.IOException
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.TimeUnit

/** One in flight, one replaceable sample. Only this worker owns the state-report forward
 * reference. Never hold the player's main thread while waking another package. */
internal class PhoneReports(
    private val acquire: (() -> AutoCloseable?)?,
    private val clock: () -> Long = SystemClock::elapsedRealtime,
    private val trace: (String) -> Unit = ResumeTrace::record
) {
    private val worker = ScheduledThreadPoolExecutor(1) { task ->
        Thread(task, "phone-state").apply { isDaemon = true }
    }.apply { removeOnCancelPolicy = true; setExecuteExistingDelayedTasksAfterShutdownPolicy(false) }
    private var forward: AutoCloseable? = null
    private var expiry: ScheduledFuture<*>? = null
    private var pending: Runnable? = null
    private var last: Long? = null

    // Controls run off the main thread, often after pause released the state lease.
    // A concurrent pause or report failure must not release this request's reference.
    fun <T> withForward(send: () -> T): T {
        val lease = runCatching { acquire?.invoke() }.getOrNull() ?: return send()
        try {
            return send()
        } finally {
            runCatching { lease.close() }.onFailure { trace("Control forward close ${it.javaClass.simpleName}") }
        }
    }

    @Synchronized fun offer(active: Boolean, send: (Int) -> Unit) {
        if (worker.isShutdown) return
        val at = clock()
        val gap = last?.let { at - it } ?: 0
        last = if (active) at else null
        val queued = pending != null
        pending = Runnable {
            if (gap > 2200 && active) trace("Playback state sample gap $gap ms")
            if (active && acquire != null) hold() else release()
            val start = clock()
            try {
                send(2500)
                val elapsed = clock() - start
                if (elapsed >= 1500 || start - at >= 1500)
                    trace("Playback state queued ${start - at} ms, sent in $elapsed ms")
            } catch (e: IOException) {
                trace("Playback state ${e.javaClass.simpleName} after ${clock() - start} ms, queued ${start - at} ms")
                release()
            }
        }
        if (!queued) worker.execute {
            val current = synchronized(this) { pending.also { pending = null } }
            current?.run()
        }
    }

    // The main app hosts the Tailscale forward. An unstable reference keeps
    // it available between route checks but lets Android replace it independently.
    private fun hold() {
        if (forward == null) {
            forward = runCatching { acquire?.invoke() }.getOrNull()
            trace(if (forward == null) "Forward provider unavailable" else "Forward provider connected")
        }
        expiry?.cancel(false)
        synchronized(this) {
            if (!worker.isShutdown) expiry = worker.schedule(::release, 6, TimeUnit.SECONDS)
        }
    }

    private fun release() {
        expiry?.cancel(false)
        expiry = null
        val connection = forward ?: return
        forward = null
        runCatching { connection.close() }.onFailure { trace("Forward close ${it.javaClass.simpleName}") }
    }

    @Synchronized fun close() {
        if (worker.isShutdown) return
        pending = null
        worker.execute(::release)
        worker.shutdown()
    }

    companion object {
        fun forRoute(base: String, context: Context?): PhoneReports {
            if (!PlaybackBridge.standalone || context == null || base != Prefs.base(TailscaleEngine.FORWARD))
                return PhoneReports(null)
            val app = context.applicationContext
            return PhoneReports({
                val name = PlaybackBridge.LIBRARY
                if (app.packageManager.resolveContentProvider(name, 0)?.packageName == PlaybackBridge.UI)
                    app.contentResolver.acquireUnstableContentProviderClient(name) else null
            })
        }
    }
}

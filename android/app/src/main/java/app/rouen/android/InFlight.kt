package app.rouen.android

import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutionException
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException

/** Share only overlapping work. A waiter timing out or being cancelled never cancels another caller's request. */
internal class InFlight<K : Any, V> {
    private val running = ConcurrentHashMap<K, FutureTask<V?>>()

    fun join(key: K, waitMs: Int, load: () -> V?): V? {
        val mine = FutureTask(load)
        val other = running.putIfAbsent(key, mine)
        try {
            if (other != null) return other.get(waitMs.toLong(), TimeUnit.MILLISECONDS)
            mine.run()
            return mine.get()
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
            return null
        } catch (_: TimeoutException) {
            return null
        } catch (e: ExecutionException) {
            throw e.cause ?: e
        } finally {
            if (other == null) running.remove(key, mine)
        }
    }
}

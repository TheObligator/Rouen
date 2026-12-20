package app.rouen.android

import org.json.JSONObject
import java.util.concurrent.CompletableFuture
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException

/** One outstanding zone watch. Opening a stream or seeking can always request a fresh sample
 * without waiting for the old HTTP response. A late answer belongs only to its original wait. */
internal class NowWatch(private val read: (String) -> JSONObject?) {
    private val worker = Executors.newSingleThreadExecutor { Thread(it, "phone-track").apply { isDaemon = true } }
    @Volatile private var wake = CompletableFuture<JSONObject?>()

    fun refresh() { wake.complete(null) }

    fun close() {
        refresh()
        worker.shutdownNow()
    }

    /** Null asks the caller for an immediate read. Older servers keep their timed polling. */
    fun next(sample: JSONObject?, idle: Boolean = false): JSONObject? {
        val pending = wake
        try {
            val delay = when {
                idle -> 1000L
                sample == null -> TrackProgress.POLL_MS
                !sample.optBoolean("watch") -> TrackProgress.fromRoon(sample).nextPollMs(sample.optString("state") == "playing")
                else -> {
                    val after = sample.optJSONObject("controls")?.optString("track")?.takeIf { TRACK.matches(it) } ?: "-"
                    worker.execute {
                        if (!pending.isDone) pending.complete(read(after))
                    }
                    // The server replies on a song change or with a fresh position after five seconds.
                    // A long poll can miss an event. Near the expected end,
                    // refresh explicitly instead of waiting out its heartbeat.
                    val progress = TrackProgress.fromRoon(sample)
                    val left = progress.durationMs - progress.positionMs
                    if (sample.optString("state") == "playing" && progress.durationMs > 0 && left <= 5000)
                        left.coerceAtLeast(500L) else 7000L
                }
            }
            return pending.get(delay, TimeUnit.MILLISECONDS)
        } catch (_: TimeoutException) {
            return null
        } catch (_: RejectedExecutionException) {
            // The link was stopped just before the watch was submitted.
            return null
        } finally {
            pending.complete(null)
            wake = CompletableFuture()
        }
    }

    private companion object {
        val TRACK = Regex("[0-9a-f]{64}")
    }
}

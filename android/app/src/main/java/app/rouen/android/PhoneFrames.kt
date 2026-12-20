package app.rouen.android

import org.json.JSONObject

/** One decoder generation, one ordered metadata feed. The independent
 * watch takes over again if the worker is old or heartbeats stop. */
internal class PhoneFrames {
    data class Report(val body: JSONObject, val registration: Long, val sample: Long, val epoch: String)
    @Volatile private var until = 0L
    private var previous: String? = null
    private var refresh = 0L
    fun active(now: Long) = now < until

    @Synchronized fun reset() {
        until = 0
        refresh = 0
        previous = null
    }

    @Synchronized fun metadata(reply: JSONObject, sent: Long, cursor: Long, at: Long): JSONObject? {
        if (sent != cursor || reply.optLong("ack", -1) != cursor) return null
        val sample = reply.optJSONObject("now") ?: return null
        until = at + 2500L
        // Keep the watch's normal five-second cadence for a clock-only update.
        val signature = sample.keys().asSequence().filter { it != "seek" }.sorted()
            .joinToString { key -> key + "=" + sample.opt(key) }
        if (at < refresh && signature == previous) return null
        previous = signature
        refresh = at + 5000L
        return sample
    }
}

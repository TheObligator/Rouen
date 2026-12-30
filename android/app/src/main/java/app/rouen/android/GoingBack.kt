package app.rouen.android

import org.json.JSONObject

/**
 * The song a Previous landed on, from Roon's answer to the phone playing its own copy of it (dev/design/android-app.md,
 * "Going back", 2.1.1-t85). Roon decides whether Previous starts this song again or goes back one, so nothing is
 * guessed here: the server names the song once Roon shows it. Main thread only.
 */
internal class GoingBack {
    class Landing(val now: RoonPlayer.Now, val track: LastTrack)

    private var held: Landing? = null
    private var until = 0L
    private var started: LastTrack? = null
    private var passed: Landing? = null
    private var passedAt = 0L

    /** Roon named the song for a press. Kept in case it refuses the next one. */
    fun landed(landing: Landing?, now: Long) { passed = landing; passedAt = now }

    /** Roon refused the press after: it is still on this song. */
    fun refused(now: Long): Landing? = passed.takeIf { now - passedAt < REFUSED_MS }.also { passed = null }

    /** The old stream is still open: its stop is on the way. */
    fun hold(landing: Landing, now: Long) { held = landing; until = now + HOLD_MS }

    /** That stop came. */
    fun take(now: Long): Landing? = held.takeIf { now < until }.also { held = null }

    /** Another skip: the song waiting for that stop is not to start. */
    fun drop() { held = null }

    /** A pause: nothing is to start. */
    fun cancel() { held = null; passed = null }

    fun starts(landing: Landing) { cancel(); started = landing.track }

    /** A stream opened, or something else plays: Roon is heard from here on. */
    fun clear() { cancel(); started = null }

    /** Roon chose this song and may never have opened it. A Play can go on with the phone's copy. */
    fun chosen(displayed: LastTrack?) = started?.sameOccurrence(displayed) == true

    companion object {
        /** The logged stops came within half a second of the press. */
        private const val HOLD_MS = 3000L
        /** A refusal comes 3 to 5 s after the press. */
        private const val REFUSED_MS = 10_000L

        fun landing(now: JSONObject): Landing? {
            fun text(key: String) = if (now.isNull(key)) "" else now.optString(key, "")
            val state = text("state")
            val progress = TrackProgress.fromRoon(now)
            // Paused or stopped: nothing is to sound. Further in than its opening: not where a Previous lands.
            if (state !in setOf("loading", "playing") || text("title").isBlank() || progress.positionMs > 3000) return null
            val at = TrackProgress(progress.durationMs, 0L)
            val n = RoonPlayer.Now(text("title"), text("artist"), text("album"), at, null, TrackControls.fromRoon(now),
                text("image_key"), text("queue_item_id"))
            return Landing(n, LastTrack(n.title, n.artist, n.album, at.durationMs, 0L, n.imageKey, n.occurrence))
        }
    }
}

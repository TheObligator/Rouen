package app.rouen.android

/**
 * The rules of the queue following the phone (dev/design/queue-transfer.md §2.5, 2.0.9-t12; after Mandarin's item 570,
 * its core Handover.kt), kept apart from Android so they are tested on the JVM ([HomeAway] does the asking).
 *
 * Leaving home, Rouen's server is asked to move the last zone's queue onto this phone's Roon zone ([TAKE]); coming home,
 * to give the phone's queue to the home zone ([GIVE]). What moves is the server's to decide, by the settings it keeps.
 */
object Handover {
    const val TAKE = "/api/phone/take"
    const val GIVE = "/api/phone/give"
    /** Leaving takes the queue only when the phone was seen at home this recently. */
    const val HOME_WITHIN_MS = 10 * 60_000L
    const val AGAIN_MS = 5_000L
    /** Leaving: every 5 s for 2 minutes, while the phone's zone joins Roon through Tailscale. */
    const val LEAVE_TRIES = 24
    /** Coming home: every 5 s for 30 seconds. */
    const val ARRIVE_TRIES = 6

    /** How long a trip away is remembered, so that coming home still counts when Android closed the app on the way. */
    const val OWED_FOR_MS = 24 * 60 * 60_000L

    /**
     * How long until Wi-Fi may wake the closed app again ([HomeJob]), after [asked] times at home without an answer about
     * the queue: a quarter of an hour, then a half, then an hour. Looking on a Wi-Fi that isn't home costs next to nothing.
     */
    fun wifiAgainMs(asked: Int): Long = 15 * 60_000L shl asked.minus(1).coerceIn(0, 2)

    enum class Wake { END, LATER, ASK }
    enum class Crossing { NONE, LEAVING, ARRIVING }
    enum class Next { DONE, AGAIN, STOP }

    /**
     * Home (true) or away (false) for a way to Rouen, as the page's quality and zone list decide it ([Way.homeNetwork]);
     * null when the way decides nothing: still connecting, or not reaching Rouen.
     */
    fun homeOf(kind: Way.Kind?, reach: Way.Reach, onLan: Boolean?): Boolean? =
        if (reach != Way.Reach.YES) null else Way.homeNetwork(kind, onLan)

    /**
     * A crossing from the way last decided ([last]; null: none yet this run). The first of a run is only noted, unless it
     * is home and a trip away is still [owed]: Android closed the app on the way, so nothing saw the phone come back.
     */
    fun crossing(last: Boolean?, now: Boolean?, owed: Boolean = false): Crossing = when {
        now == null || last == now -> Crossing.NONE
        last == null -> if (now && owed) Crossing.ARRIVING else Crossing.NONE
        now -> Crossing.ARRIVING
        else -> Crossing.LEAVING
    }

    /** Whether a trip away ([awayAt]: last seen away, 0: never, or settled) still has its queue to give at [now]. */
    fun owed(awayAt: Long, now: Long): Boolean = awayAt > 0 && now - awayAt in 0..OWED_FOR_MS

    /**
     * What to do when Wi-Fi wakes the closed app ([HomeJob]): nothing without a trip [owed]; ask when [atHome] (looked at
     * only then), unless the player runs, which sees the phone arrive by itself; else look again later.
     */
    fun wake(owed: Boolean, playerRuns: Boolean, atHome: () -> Boolean): Wake = when {
        !owed -> Wake.END
        playerRuns || !atHome() -> Wake.LATER
        else -> Wake.ASK
    }

    /** Whether an answer coming home ends the trip: it was about the queue. A login still to come (401) was not. */
    fun settles(code: Int?): Boolean = next(code) != Next.AGAIN && code != 401

    /** Whether leaving takes the queue: the phone was seen at home ([homeAt], 0: never) within [HOME_WITHIN_MS] of [now]. */
    fun leaving(homeAt: Long, now: Long): Boolean = homeAt > 0 && now - homeAt in 0..HOME_WITHIN_MS

    /** What an answer means ([code] null: none came): a 2xx is done, a 4xx is the answer, anything else is asked again. */
    fun next(code: Int?): Next = when {
        code == null -> Next.AGAIN
        code in 200..299 -> Next.DONE
        code in 400..499 -> Next.STOP
        else -> Next.AGAIN
    }

    /** The toast when the home zone is playing (the server's 409 "Lounge is playing"). */
    fun stayed(error: String): String =
        error.trim().removeSuffix(".").ifEmpty { "The home zone is playing" } + ", so your queue stayed on the phone."

    /** The log's line for a 2xx: what moved, or why nothing did. */
    fun said(leaving: Boolean, moved: Boolean, name: String, why: String, pending: Boolean = false): String = when {
        pending -> "home: the phone's queue waits for the home zone to be back in Roon"
        moved && leaving -> "away: $name's queue is on this phone, paused"
        moved -> "home: this phone's queue is on $name, paused"
        leaving -> "away: no zone's queue taken: ${why.ifEmpty { "the server said nothing to move" }}"
        else -> "home: the phone's queue stays on it: ${why.ifEmpty { "the server said nothing to move" }}"
    }
}

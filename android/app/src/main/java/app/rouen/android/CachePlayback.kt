package app.rouen.android

/** Cache decisions never authorize a new Play. A timer limits how long an
 * unanswered tap may start sound, independently of a song already playing. */
internal object CachePlayback {
    fun bridgeStop(reportedEmpty: Boolean, confirmedAudio: Boolean, playingCache: Boolean) =
        reportedEmpty && !confirmedAudio && playingCache

    fun pendingJoin(previewOnly: Boolean, now: Long, deadline: Long) = previewOnly && now < deadline

    fun expire(now: Long, until: Long, audible: Boolean) = !audible && until in 1..now
    fun stillStalled(active: Boolean, sameRequest: Boolean, sameSong: Boolean, moved: Long, drift: Long) =
        active && sameRequest && sameSong && moved == 0L && drift in -1000L..1000L

    // A restore can report a moving clock before Roon applies the saved seek.
    fun awaitingSeek(saved: Long, remote: Long, elapsed: Long) =
        saved > 2000 && remote >= 0 && remote < elapsed + 2000 && saved - remote > 2000

    fun restoreOffset(saved: Long, played: Long, streamOrigin: Long, base: Long) =
        maxOf(base, saved + played.coerceAtLeast(0L) - streamOrigin)

    fun keepLocal(trackLeft: Long, fileLeft: Long, matched: Boolean, liveReady: Boolean): Boolean {
        if (fileLeft <= 0) return false
        if (!matched || !liveReady) return true
        // Complete files finish on the local decoder. Only a partial file
        // needs a mid-track handoff. Allow for frame and duration rounding.
        return trackLeft > 0 && fileLeft + 500 >= trackLeft
    }
}

// One opportunity per tap, consumed by the first successful session check.
internal class CachedPlayRetry {
    private var track: LastTrack? = null
    private var deadline = 0L

    private var flushed = false

    fun arm(item: LastTrack?, now: Long) {
        flushed = false
        track = item
        deadline = now + 15_000L
    }

    // Roon flushes the suspended decoder while opening. A flush during
    // audible startup is provisional until the session check answers.
    fun workerStop(audible: Boolean, now: Long, openingUntil: Long) {
        if (audible && now < openingUntil && track != null) flushed = true
        else cancel()
    }

    fun needsCheck(now: Long) = flushed && now < deadline

    fun cancel() { track = null; flushed = false }

    fun take(now: Long, paused: LastTrack?): Boolean {
        val original = track ?: return false
        cancel()
        return now < deadline && paused != null && original.sameOccurrence(paused) &&
            ResumeStart.replayMatches(original, paused)
    }
}

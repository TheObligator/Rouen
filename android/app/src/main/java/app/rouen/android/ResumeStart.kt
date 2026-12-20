package app.rouen.android

import kotlin.math.abs

/** Only a definite refusal before dispatch permits a second attempt. */
internal enum class ResumeReply {
    ACCEPTED, REFRESH, FAILED;

    companion object {
        fun read(reply: Api.Reply?) = when {
            reply == null -> FAILED
            reply.code in 200..299 && reply.json()?.optBoolean("ok") == true -> ACCEPTED
            reply.code == 409 && reply.json()?.optBoolean("refresh") == true -> REFRESH
            else -> FAILED
        }
    }
}

/** Permission for one explicit Play, including a cache lookup that finishes after confirmation. */
internal class ResumeStart {
    private var approved: LastTrack? = null
    private var request = -1L
    private var until = 0L

    fun confirm(track: LastTrack, token: Long, deadline: Long) {
        approved = track
        request = token
        until = deadline
    }

    fun allowed(track: LastTrack?, token: Long, now: Long) =
        track != null && approved === track && request == token && now < until

    companion object {
        fun ready(connected: Boolean, recent: Boolean, buffered: Long) =
            if (connected) buffered > 0 else recent && buffered >= 350

        // Report only the live decoder's clock. The clip can already be several seconds ahead.
        fun waitingForAudio(confirmed: Boolean, playingClip: Boolean, base: Long, buffered: Long) =
            confirmed && playingClip && base == 0L && buffered == 0L

        fun replayMatches(track: LastTrack, zone: LastTrack?) =
            zone != null && track.matches(zone) && track.album.isNotBlank() &&
                abs(track.position - zone.position) <= 1500 && abs(track.length - zone.length) <= 3000

        fun target(start: Long, delta: Long, measured: Long, stored: Long): Long? {
            val duration = if (measured > 0) minOf(measured, stored) else stored
            return (start + delta).takeIf { it >= 0 && it + 3000 <= duration }
        }
    }
}

/** A small, opt-in companion log. No recording, device, address or account identifiers. */
internal object ResumeTrace {
    private val lines = ArrayDeque<String>()
    private var enabled = false
    private var storage: android.content.SharedPreferences? = null
    @Synchronized fun restore(context: android.content.Context) {
        val prefs = context.getSharedPreferences("playback-trace", 0)
        storage = prefs
        enabled = prefs.getBoolean("enabled", false)
        if (enabled) {
            lines.addAll(prefs.getString("recent", "").orEmpty().lines().filter { it.isNotBlank() }.takeLast(99))
            record("Playback process started ${BuildConfig.VERSION_NAME}")
        }
    }

    @Synchronized fun enabled() = if (PlaybackBridge.standalone) enabled else AppLog.on

    @Synchronized fun enable(on: Boolean) {
        enabled = on
        if (!on) lines.clear()
        storage?.edit()?.putBoolean("enabled", on)?.putString("recent", snapshot())?.apply()
    }

    @Synchronized fun record(event: String) {
        if (!PlaybackBridge.standalone) {
            AppLog.line("PLAYER", event)
            return
        }
        if (!enabled) return
        if (lines.size == 100) lines.removeFirst()
        lines.addLast("${android.os.SystemClock.elapsedRealtime()} $event")
        storage?.edit()?.putString("recent", snapshot())?.apply()
    }

    @Synchronized fun snapshot() = lines.joinToString("\n")
}

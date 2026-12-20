package app.rouen.android

/** Main-thread owner. File, session and song positions are separate coordinates.
 * A new decoder (including a rejoin of the same id) needs a new anchor. */
internal class AudibleSession {
    enum class Source { IDLE, LOCAL, CLIP, LIVE }
    data class Sample(val at: Long, val stream: Long, val track: LastTrack)
    val next = NextSong()
    val skips = SkipGuard()
    var worker = ""
    var epoch = ""
        private set
    var id: Any? = null
        private set
    var origin = 0L
        private set
    var source = Source.IDLE
        private set
    var last: Sample? = null
        private set
    private var segmentStart: Long? = null
    private var minimum = Long.MAX_VALUE
    private var underrun: Long? = null
    private var started = false

    fun open(session: Any?, offset: Long) {
        epoch = worker
        id = session
        origin = offset
        select(if (session == null) Source.IDLE else Source.LIVE)
        last = null
        segmentStart = null
        minimum = Long.MAX_VALUE
        underrun = null
        started = false
    }

    fun select(value: Source) {
        if (source != value) {
            last = null
            segmentStart = null
        }
        source = value
    }

    fun stream(file: Long) = origin + file

    // Alignment changes which live samples we select, never how long the
    // listener has heard the clip. Force a new anchor on an actual boundary.
    fun label(song: LastTrack, file: Long, at: Long, boundary: Boolean = false): LastTrack {
        val prior = last
        val raw = stream(file)
        val same = !boundary && prior != null && prior.track.matches(song) &&
            prior.track.occurrence == song.occurrence && raw >= prior.stream &&
            song.length > 0 && prior.track.length == song.length
        if (!same) segmentStart = raw - song.position
        val projected = raw - (segmentStart ?: raw)
        val result = if (same) song.copy(position = projected.coerceIn(0L, song.length)) else song
        last = Sample(at, raw, result)
        return result
    }

    fun rendered(file: Long, at: Long): LastTrack? {
        val previous = last ?: return null
        if (epoch != worker || at < previous.at || stream(file) < previous.stream) return null
        return label(previous.track, file, at)
    }

    fun health(state: String, reserve: Long, now: Long, log: (String) -> Unit) {
        if (state == "playing") {
            minimum = minOf(minimum, reserve)
            started = true
        }
        if (state == "buffering" && started) {
            if (underrun == null) underrun = now
        } else {
            underrun?.let { log("Rebuffer " + (now - it) + " ms, ended " + state) }
            underrun = null
        }
        if (state == "paused" || state == "ended" || state == "stopped") {
            if (started) log("Minimum playing reserve " + minimum + " ms")
            minimum = Long.MAX_VALUE
            started = false
        }
    }
}

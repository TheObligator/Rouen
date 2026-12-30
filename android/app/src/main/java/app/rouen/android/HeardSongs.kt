package app.rouen.android

import java.io.File
import org.json.JSONObject

/**
 * Songs this phone has just played, kept so Previous can start them at once (dev/design/android-app.md, "Going back",
 * 2.1.1-t85). [ResumeCache] holds the song playing and the next one, and used to write over a song as soon as it was
 * done. Here its clip is moved aside instead, without copying or asking for more music.
 *
 * Kept: every song of the album playing and of the one before it, and the last [RECENT] songs whatever their album (a
 * playlist). Only a clip holding its whole song, for the same server. File worker only.
 */
internal class HeardSongs(private val root: File, private val buffer: ResumeBuffer, private val room: Long = ROOM) {
    private class Kept(val dir: File, val at: Long, val album: String, val bytes: Long)

    /** [slot]'s clip moved here, if it holds a whole song. The song is one that is no longer playing. */
    fun keep(slot: File, server: String, now: Long = System.currentTimeMillis()): Boolean {
        val meta = File(slot, META)
        if (!meta.isFile) return false
        val raw = meta.readText()
        val song = LastTrack.decode(raw, server) ?: return false
        val details = JSONObject(raw)
        if (song.length <= 0 || song.album.isBlank() || !details.has("rangeStart") || details.getLong("rangeStart") > EDGE_MS ||
            details.getLong("rangeEnd") < song.length - EDGE_MS) return false
        val name = if (details.optString("type") == "flac") "start.flac" else "start.ogg"
        val audio = File(slot, name)
        if (!audio.isFile || audio.length() != details.getLong("bytes")) return false
        val dir = File(root, DownloadPlan.key(song.title + "\n" + song.album, server + "\n" + song.artist + "\n" + song.length))
        // Already here: this may be the very file that is playing, so it is only made the newest.
        if (load(server, song.copy(position = 0)) == null) {
            dir.deleteRecursively()
            if (!dir.mkdirs() || !audio.renameTo(File(dir, name))) return false
            if (!meta.renameTo(File(dir, META))) { dir.deleteRecursively(); return false }
        }
        File(dir, META).setLastModified(now)
        prune(albumOf(song))
        return true
    }

    /** The clip of [song], from wherever in the queue it is played: the recording is what matters here. */
    fun load(server: String, song: LastTrack): ResumeBuffer.Clip? {
        val dir = File(root, DownloadPlan.key(song.title + "\n" + song.album, server + "\n" + song.artist + "\n" + song.length))
        val meta = File(dir, META)
        if (!meta.isFile) return null
        val first = JSONObject(meta.readText()).optLong("rangeStart")
        return buffer.load(dir, server, song.copy(position = maxOf(song.position, first), occurrence = ""), KEEP_MS)
    }

    /** [playing]: the album playing. Its songs stay, the album's heard before it, and the last few songs. */
    fun prune(playing: String) {
        val all = root.listFiles().orEmpty().mapNotNull { dir ->
            val meta = File(dir, META)
            val album = runCatching { JSONObject(meta.readText()) }.getOrNull()?.let(::albumOf)
            if (album == null) { dir.deleteRecursively(); null }
            else Kept(dir, meta.lastModified(), album, dir.listFiles().orEmpty().sumOf { it.length() })
        }.sortedByDescending { it.at }
        val before = all.firstOrNull { it.album != playing }?.album
        var used = 0L
        all.forEachIndexed { index, song ->
            val over = used + song.bytes > room
            if (over || (index >= RECENT && song.album != playing && song.album != before)) song.dir.deleteRecursively()
            else used += song.bytes
        }
    }

    companion object {
        const val RECENT = 10
        /** Two long albums as Opus take about 300 MB, as FLAC about 1 GB. The song heard longest ago goes first. */
        const val ROOM = 1024L * 1024 * 1024
        const val KEEP_MS = 7 * 86_400_000L
        private const val EDGE_MS = 1500L
        private const val META = "start.json"

        // A track's artist can differ within one album ("feat. ..."), its cover does not.
        fun albumOf(t: LastTrack) = t.album + "\n" + t.image.ifBlank { t.artist }
        private fun albumOf(j: JSONObject) = j.optString("album") + "\n" + j.optString("image").ifBlank { j.optString("artist") }
    }
}

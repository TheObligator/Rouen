package app.rouen.android

import org.json.JSONObject
import java.io.File

/** The queue is a hint for downloads, never a local playback command. */
internal object SongCache {
    fun bufferedToEnd(remaining: Long, reserve: Long) = remaining > 0 && reserve >= remaining

    fun upcoming(current: LastTrack, reply: JSONObject?): List<LastTrack>? {
        val items = reply?.optJSONArray("items") ?: return null
        fun song(index: Int): LastTrack? {
            val row = items.optJSONObject(index) ?: return null
            val t = LastTrack(row.optString("title"), row.optString("subtitle"), row.optString("album"),
                row.optLong("length") * 1000L, 0, if (row.isNull("image_key")) "" else row.optString("image_key"))
            return t.takeIf { it.title.isNotBlank() && it.artist.isNotBlank() && it.album.isNotBlank() }
        }
        val first = song(0) ?: return null
        if (!current.matches(first) || (first.length > 0 && current.length > 0 &&
            kotlin.math.abs(first.length - current.length) > 3000)) return null
        return (1..2).mapNotNull(::song)
    }

    // Manual albums live in separate storage. Only the active album may
    // keep tracks other than those still in the two upcoming slots.
    fun prune(root: File, server: String, current: LastTrack, next: List<LastTrack>) {
        fun key(t: LastTrack) = DownloadPlan.cacheKey(server, t.album, t.artist)
        val active = key(current)
        val retain = next.groupBy(::key)
        for (dir in root.listFiles().orEmpty()) {
            if (dir.name == active) continue
            val album = DownloadStore.read(dir)
            val files = retain[dir.name]?.mapNotNull { song ->
                album?.let { DownloadStore.resumeTrack(it, song)?.file }
            }.orEmpty()
            if (files.isEmpty()) dir.deleteRecursively()
            else dir.listFiles()?.filter { it.name != "album.json" && it.name !in files }?.forEach { it.delete() }
        }
    }
}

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
                row.optLong("length") * 1000L, 0, if (row.isNull("image_key")) "" else row.optString("image_key"),
                if (row.isNull("queue_item_id")) "" else row.optString("queue_item_id"))
            return t.takeIf { it.title.isNotBlank() && it.artist.isNotBlank() && it.album.isNotBlank() }
        }
        val first = song(0) ?: return null
        if (current.occurrence.isNotEmpty() && first.occurrence.isNotEmpty() && current.occurrence != first.occurrence) return null
        if (!current.matches(first) || (first.length > 0 && current.length > 0 &&
            kotlin.math.abs(first.length - current.length) > 3000)) return null
        // Preserve duplicate recordings at distinct queue positions. A stale
        // or incomplete first successor must never promote the second one.
        val result = mutableListOf<LastTrack>()
        val seen = mutableSetOf(first.occurrence)
        for (i in 1..2) {
            val row = song(i) ?: break
            if (row.occurrence.isNotEmpty() && !seen.add(row.occurrence)) break
            result.add(row)
        }
        return result
    }

    /** [active] is playing. The album that played before it, or null (dev/design/android-app.md, "Going back"). */
    fun before(root: File, active: String, now: Long = System.currentTimeMillis()): String? {
        // An album fetched for the queue has no such mark until one of its songs plays.
        fun mark(dir: File) = File(dir, PLAYED)
        File(root, active).takeIf { it.isDirectory }?.let { dir ->
            mark(dir).run { if (!exists()) createNewFile(); setLastModified(now) }
        }
        return root.listFiles().orEmpty().filter { it.name != active && mark(it).isFile }
            .maxByOrNull { mark(it).lastModified() }?.name
    }

    private const val PLAYED = "played"

    // Manual albums live in separate storage. Only the active album and the one
    // before it may keep tracks other than those still in the two upcoming slots.
    fun prune(root: File, server: String, current: LastTrack, next: List<LastTrack>) {
        fun key(t: LastTrack) = DownloadPlan.cacheKey(server, t.album, t.artist)
        val active = key(current)
        val before = before(root, active)
        val retain = next.groupBy(::key)
        for (dir in root.listFiles().orEmpty()) {
            if (dir.name == active || dir.name == before) continue
            val album = DownloadStore.read(dir)
            val files = retain[dir.name]?.mapNotNull { song ->
                album?.let { DownloadStore.resumeTrack(it, song)?.file }
            }.orEmpty()
            if (files.isEmpty()) dir.deleteRecursively()
            else dir.listFiles()?.filter { it.name != "album.json" && it.name !in files }?.forEach { it.delete() }
        }
    }
}

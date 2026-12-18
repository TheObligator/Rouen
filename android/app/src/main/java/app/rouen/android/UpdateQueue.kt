package app.rouen.android

import java.io.File
import org.json.JSONArray
import org.json.JSONObject

internal object UpdateQueue {
    class Saved(val order: List<String>, val albums: Map<String, DownloadStore.Album>)

    // Store the ordered ids separately so repeated tracks survive a replacement.
    fun encode(order: List<String>, albums: Map<String, DownloadStore.Album>): String {
        val ids = JSONArray()
        val sources = JSONObject()
        for (id in order) {
            ids.put(id)
            val key = LocalQueue.parse(id)?.first ?: continue
            if (sources.has(key)) continue
            val a = albums[key] ?: continue
            val tracks = JSONArray()
            for (t in a.tracks) tracks.put(JSONArray().put(t.n).put(t.title).put(t.length).put(t.file))
            sources.put(key, JSONArray().put(a.title).put(a.artist).put(a.imageKey).put(a.quality)
                .put(a.dir.path).put(a.stream).put(tracks))
        }
        return JSONArray().put(ids).put(sources).toString()
    }

    fun decode(raw: String): Saved {
        val data = JSONArray(raw)
        val ids = data.getJSONArray(0)
        val sources = data.getJSONObject(1)
        val restored = sources.keys().asSequence().associateWith { key ->
            val a = sources.getJSONArray(key)
            val list = a.getJSONArray(6)
            val tracks = (0 until list.length()).map {
                val t = list.getJSONArray(it)
                DownloadStore.Track(t.getInt(0), t.getString(1), 0, 0, t.getInt(2), 0L, "", t.getString(3), true)
            }
            DownloadStore.Album(key, a.getString(0), a.getString(1), a.getString(2), a.getString(3),
                "done", tracks, "", 0L, File(a.getString(4)), if (a.isNull(5)) null else a.getString(5))
        }
        return Saved((0 until ids.length()).map { ids.getString(it) }, restored)
    }
}

package app.rouen.android

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.io.File

class SongCacheTest {
    private val song = LastTrack("A", "Artist", "One", 240000, 50000, "art")

    @Test fun partialReserveIsNotACompletedSong() {
        assertFalse(SongCache.bufferedToEnd(120000, 30000))
        assertFalse(SongCache.bufferedToEnd(0, 30000))
        assertTrue(SongCache.bufferedToEnd(120000, 120000))
        assertTrue(SongCache.bufferedToEnd(120000, 121000))
    }

    @Test fun onlyTwoVerifiedSuccessorsInQueueOrder() {
        val response = JSONObject("""{"items":[
            {"title":"A","subtitle":"Artist","album":"One","length":240,"image_key":"art"},
            {"title":"B","subtitle":"Other","album":"Two","length":100},
            {"title":"C","subtitle":"Artist","album":"One","length":240},
            {"title":"D","subtitle":"Artist","album":"One","length":240}]}""")
        assertEquals(listOf("B","C"), SongCache.upcoming(song, response)!!.map { it.title })
        assertNull(SongCache.upcoming(song.copy(image="different"), response))
        assertNull(SongCache.upcoming(song.copy(length=50000), response))
        assertNull(SongCache.upcoming(song, null))
    }

    @Test fun duplicateRecordingsUseTheirOwnQueueOccurrence() {
        val response = JSONObject("""{"items":[
            {"queue_item_id":51,"title":"A","subtitle":"Artist","album":"One"},
            {"queue_item_id":52,"title":"A","subtitle":"Artist","album":"One"},
            {"queue_item_id":52,"title":"A","subtitle":"Artist","album":"One"}]}""")
        assertNull(SongCache.upcoming(song.copy(occurrence="50"), response))
        assertEquals("52", SongCache.upcoming(song.copy(occurrence="51"), response)!!.single().occurrence)
    }

    @Test fun evictOnlyObsoleteAutomaticAudio() {
        val root = kotlin.io.path.createTempDirectory().toFile()
        try {
            fun album(title: String): File {
                val key = DownloadPlan.cacheKey("server", title, "Artist")
                val dir = File(root, key)
                val tracks = listOf("A", "B").mapIndexed { i, name ->
                    DownloadStore.Track(i+1,name,1,i+1,240,10,"ogg","$name.ogg",true)
                }
                DownloadStore.save(DownloadStore.Album(key,title,"Artist","art","opus","done",tracks,"",0,dir))
                tracks.forEach { File(dir,it.file).writeText("audio") }
                return dir
            }
            val current = album("One")
            val upcoming = album("Two")
            val old = album("Three")
            SongCache.prune(root, "server", song, listOf(song.copy(title="B", album="Two")))
            assertTrue(File(current,"B.ogg").exists())
            assertTrue(File(upcoming,"B.ogg").exists())
            assertFalse(File(upcoming,"A.ogg").exists())
            assertFalse(old.exists())
            // The next album plays: the one before it stays whole, and the one before that goes.
            val third = album("Four")
            SongCache.prune(root, "server", song.copy(title="B", album="Two"), listOf(song.copy(album="Four")))
            assertTrue(File(current,"A.ogg").exists())
            assertTrue(File(current,"B.ogg").exists())
            SongCache.prune(root, "server", song.copy(album="Four"), emptyList())
            assertTrue(upcoming.exists())
            assertTrue(third.exists())
            assertFalse(current.exists())
        } finally { root.deleteRecursively() }
    }
}

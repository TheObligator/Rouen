package app.rouen.android

import java.io.File
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Test

class HeardSongsTest {
    private val home = kotlin.io.path.createTempDirectory().toFile()
    private val root = File(home, "heard")
    private val heard = HeardSongs(root, ResumeBuffer())
    private var clock = System.currentTimeMillis() - 3_600_000

    @After fun clean() { home.deleteRecursively() }

    private fun song(title: String, album: String = "One", artist: String = "Band") =
        LastTrack(title, artist, album, 200000, 0, "art-$album", "7")

    /** A clip as ResumeWindow leaves it: [from] to [to] of the song. */
    private fun slot(t: LastTrack, from: Long = 0, to: Long = t.length, bytes: Int = 1000): File {
        val dir = File(home, "slot").apply { deleteRecursively(); mkdirs() }
        File(dir, "start.ogg").writeBytes(ByteArray(bytes))
        val at = t.copy(position = from + 5000)
        File(dir, "start.json").writeText(JSONObject(at.encode("home")).put("type", "ogg").put("duration", to - from).put("offset", 5000)
            .put("bytes", bytes).put("rangeStart", from).put("rangeEnd", to).toString())
        return dir
    }
    private fun keep(t: LastTrack, store: HeardSongs = heard) = store.keep(slot(t), "home", ++clock)
    private fun has(t: LastTrack) = heard.load("home", t) != null

    @Test fun aFinishedSongStartsAgainFromItsBeginningAtAnyPlaceInTheQueue() {
        val a = song("A")
        val from = slot(a)
        assertTrue(heard.keep(from, "home", ++clock))
        assertFalse("moved, not copied", File(from, "start.ogg").exists())
        val clip = heard.load("home", a.copy(occurrence = "99"))!!
        assertEquals(0L, clip.offset)
        assertEquals(200000L, clip.duration)
        assertEquals(60000L, heard.load("home", a.copy(position = 60000))!!.offset)
        assertNull(heard.load("elsewhere", a))
        assertNull(heard.load("home", a.copy(artist = "Another band")))
    }

    @Test fun onlyAWholeSongIsKept() {
        assertFalse(heard.keep(slot(song("A"), from = 79000), "home"))
        assertFalse(heard.keep(slot(song("A"), to = 120000), "home"))
        assertFalse(heard.keep(slot(song("A")).also { File(it, "start.ogg").appendText("more") }, "home"))
        assertFalse(heard.keep(File(home, "nothing"), "home"))
        assertFalse(has(song("A")))
        // A clip can begin a page into the song. It starts there.
        assertTrue(heard.keep(slot(song("B"), from = 40), "home"))
        assertEquals(0L, heard.load("home", song("B"))!!.offset)
    }

    @Test fun theSongPlayingStartsAgainFromAClipThatBeginsJustInsideIt() {
        val buffer = ResumeBuffer()
        for (from in listOf(0L, 60L, 300L, 1500L)) assertEquals(0L, buffer.load(slot(song("A"), from), "home", song("A"))!!.offset)
        assertNull("its beginning is missing", buffer.load(slot(song("A"), 1501), "home", song("A")))
        assertNull("only a song asked from its start", buffer.load(slot(song("A"), 300), "home", song("A").copy(position = 100)))
    }

    @Test fun thisAlbumAndTheOneBeforeItStayWhole() {
        val albums = listOf("One", "Two", "Three").map { album -> (1..14).map { song("$album $it", album, "Band feat. $it") } }
        albums.flatten().forEach { assertTrue(keep(it)) }
        assertTrue(albums[0].none(::has))
        assertTrue(albums[1].all(::has))
        assertTrue(albums[2].all(::has))
    }

    @Test fun aPlaylistKeepsTheLastTenSongs() {
        val songs = (1..14).map { song("Song $it", "Album $it") }
        songs.forEach { keep(it) }
        assertEquals(songs.takeLast(HeardSongs.RECENT), songs.filter(::has))
    }

    @Test fun aSongHeardAgainIsTheNewestAndItsFileIsLeftAlone() {
        val a = song("A", "First")
        keep(a)
        val file = heard.load("home", a)!!.file
        val before = file.lastModified()
        (1..9).forEach { keep(song("Song $it", "Album $it")) }
        keep(a)
        (10..18).forEach { keep(song("Song $it", "Album $it")) }
        assertEquals(file, heard.load("home", a)!!.file)
        assertEquals(before, file.lastModified())
    }

    @Test fun theRoomIsBoundedAndTheSongHeardLongestAgoGoesFirst() {
        val small = HeardSongs(root, ResumeBuffer(), room = 5000)
        val songs = (1..6).map { song("Song $it") }
        songs.forEach { keep(it, small) }
        assertFalse(has(songs[0]))
        assertTrue(has(songs[5]))
        assertTrue(root.walk().filter { it.isFile }.sumOf { it.length() } <= 5000)
    }

    @Test fun aSongThatIsRemovedTakesNoRoomFromTheOnesThatStay() {
        val small = HeardSongs(root, ResumeBuffer(), room = 50_000)
        val old = song("B1", "Before")
        keep(old, small)
        assertTrue(small.keep(slot(song("X", "Other"), bytes = 100_000), "home", ++clock))
        (1..8).forEach { keep(song("P$it"), small) }
        keep(song("B2", "Before"), small)
        keep(song("P9"), small)
        assertFalse(has(song("X", "Other")))
        assertTrue(has(old))
    }

    @Test fun aWeekOldSongAndADamagedOneAreNotPlayed() {
        assertTrue(heard.keep(slot(song("A")), "home", System.currentTimeMillis() - HeardSongs.KEEP_MS - 1000))
        assertFalse(has(song("A")))
        keep(song("B"))
        heard.load("home", song("B"))!!.file.delete()
        assertFalse(has(song("B")))
    }
}

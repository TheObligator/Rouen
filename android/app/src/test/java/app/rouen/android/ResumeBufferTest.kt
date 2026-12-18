package app.rouen.android

import java.nio.ByteBuffer
import java.nio.ByteOrder
import org.junit.Assert.*
import org.junit.Test

class ResumeBufferTest {
    private fun page(n: Int, end: Long, payload: String): ByteArray {
        val page = ByteBuffer.allocate(28 + payload.length).order(ByteOrder.LITTLE_ENDIAN)
        page.put("OggS".toByteArray()).put(0).put(if (n == 0) 2 else 0)
        page.putLong(end).putInt(12).putInt(n).putInt(0).put(1).put(payload.length.toByte()).put(payload.toByteArray())
        return page.array()
    }
    @Test fun pauseKeepsAShortWindowFromTheRightSession() {
        val b = ResumeBuffer()
        val song = LastTrack("Song", "Artist", "Album", 120000, 24000, "art")
        b.open("5", 0)
        val first = page(0, 0, "OpusHead") + page(1, 0, "OpusTags")
        b.read(first, 0, 5)
        b.read(first, 5, first.size - 5)
        var received = first.size.toLong()
        for (i in 1..60) {
            val data = page(i + 1, i * 48000L, "sample-$i.")
            if (i == 35) b.open("5", received)
            b.read(data, 0, data.size)
            received += data.size
        }
        val dir = kotlin.io.path.createTempDirectory().toFile()
        try {
            b.save(dir, "home", "4", song, 32400)
            assertNull(b.load(dir, "home", song))
            b.save(dir, "home", "5", song, 32400)
            val clip = b.load(dir, "home", song)!!
            val raw = clip.first.readBytes().decodeToString()
            assertTrue(raw.contains("sample-33."))
            assertFalse(raw.contains("sample-30."))
            assertFalse(raw.contains("sample-55."))
            assertEquals(1400L, clip.second)
            assertNull(b.load(dir, "other", song))
            assertNull(b.load(dir, "home", song.copy(title = "Other")))
            assertNull(b.load(dir, "home", song.copy(position = 50000)))
            assertNull(b.load(dir, "home", song.copy(image = "other")))
            assertTrue(java.io.File(dir, "start.json").setLastModified(System.currentTimeMillis() - 90000000))
            assertNull(b.load(dir, "home", song))
            assertFalse(clip.first.exists())
            b.open("5", 876L)
            b.save(dir, "home", "5", song, 32400)
            assertNull(b.load(dir, "home", song))
            b.open("6", 0)
            b.read(ByteArray(27), 0, 27)
            b.save(dir, "home", "6", song, 32400)
            assertNull(b.load(dir, "home", song))
        } finally { dir.deleteRecursively() }
    }
}

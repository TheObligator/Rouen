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
            assertEquals(6400L, b.load(dir, "home", song.copy(position = 29000))!!.second)
            assertEquals(11400L, b.load(dir, "home", song.copy(position = 34000))!!.second)
            assertNull(b.load(dir, "home", song.copy(position = 37000)))
            assertNull(b.load(dir, "home", song.copy(position = 22000)))
            assertNull(b.load(dir, "home", song.copy(length = 100000)))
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

    @Test fun shortPagesRetainTheFullLoadAheadWindow() {
        val b = ResumeBuffer()
        val song = LastTrack("Song", "Artist", "Album", 700000, 32400)
        b.open("1", 0)
        fun feed(data: ByteArray) = b.read(data, 0, data.size)
        feed(page(0, 0, "OpusHead") + page(1, 0, "OpusTags"))
        for (i in 1..6000) feed(page(i + 1, i * 4800L, "page-$i."))
        val dir = kotlin.io.path.createTempDirectory().toFile()
        try {
            b.save(dir, "home", "1", song, song.position)
            val (file, offset) = b.load(dir, "home", song)!!
            assertEquals(1000L, offset)
            assertTrue(file.readBytes().decodeToString().contains("page-325."))
        } finally { dir.deleteRecursively() }
    }

    @Test fun losslessClipsRequireCompleteConsecutiveFramesWithValidChecksums() {
        // 3.5 seconds of stereo silence from FFmpeg at 48 kHz, without tags or padding.
        val stream = java.util.Base64.getDecoder().decode(
            "ZkxhQ4AAACISABIAAAAAAEpYC7gC8AAAAAAAAAAAAAAAAAAAAAAAAAAA//haGADWAAAAAAAABmb/+FoYAdEAAAAAAACR" +
            "E//4WhgC2AAAAAAAAKiJ//haGAPfAAAAAAAAP/z/+FoYBMoAAAAAAADbvf/4WhgFzQAAAAAAAEzI//haGAbEAAAAAAAA" +
            "dVL/+FoYB8MAAAAAAADiJ//4WhgI7gAAAAAAAD3V//haGAnpAAAAAAAAqqD/+FoYCuAAAAAAAACTOv/4WhgL5wAAAAAA" +
            "AARP//haGAzyAAAAAAAA4A7/+FoYDfUAAAAAAAB3e//4WhgO/AAAAAAAAE7h//haGA/7AAAAAAAA2ZT/+FoYEKYAAAAA" +
            "AABxAP/4WhgRoQAAAAAAAOZ1//haGBKoAAAAAAAA3+//+FoYE68AAAAAAABImv/4WhgUugAAAAAAAKzb//haGBW9AAAA" +
            "AAAAO67/+FoYFrQAAAAAAAACNP/4WhgXswAAAAAAAJVB//haGBieAAAAAAAASrP/+FoYGZkAAAAAAADdxv/4WhgakAAA" +
            "AAAAAORc//haGBuXAAAAAAAAcyn/+FoYHIIAAAAAAACXaP/4WhgdhQAAAAAAAAAd//haGB6MAAAAAAAAOYf/+FoYH4sA" +
            "AAAAAACu8v/4WhggNgAAAAAAAOiq//haGCExAAAAAAAAf9//+FoYIjgAAAAAAABGRf/4WhgjPwAAAAAAANEw//h6GCQI" +
            "P10AAAAAAADYTg==")
        fun clip(): FlacWindow.Clip {
            val window = FlacWindow()
            for (i in stream.indices step 7) window.read(stream, i, minOf(7, stream.size - i))
            assertNull(window.clip(2500, 15000))
            assertEquals(515L, window.clip(515, 15000, 515)!!.offset)
            return window.clip(515, 15000)!!
        }
        val result = clip()
        assertEquals(35L, result.offset)
        val bytes = java.io.ByteArrayOutputStream()
        result.write(bytes)
        val audio = bytes.toByteArray()
        assertEquals("fLaC", audio.decodeToString(0,4))
        assertEquals(0, audio[46].toInt())
        stream[stream.size / 2] = (stream[stream.size / 2].toInt() xor 1).toByte()
        assertTrue(runCatching { clip().write(bytes) }.isFailure)
    }
}

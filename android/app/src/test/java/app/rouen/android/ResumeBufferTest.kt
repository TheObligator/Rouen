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
    @Test fun overlapReadsCompleteOpusPacketsIncludingMultipleLacingValues() {
        val window = ResumeWindow()
        window.open("25", 0)
        val headers = page(0, 0, "OpusHead") + page(1, 0, "OpusTags")
        val packet = ByteArray(280) { it.toByte() }
        val data = headers + page(2, 1920, "").copyOf(26) + byteArrayOf(3, -1, 25, 2) + packet + byteArrayOf(3, 4)
        window.read("25", data, 0, data.size - 1)
        assertNull(window.opusPackets(50))
        window.read("25", data, data.size - 1, 1)
        assertArrayEquals(packet, window.opusPackets(1)!!.single())
        assertArrayEquals(byteArrayOf(3, 4), window.opusPackets(2)!!.last())
        window.open("25", data.size + 10L)
        assertNull(window.opusPackets(50))
    }

    @Test fun pauseKeepsAvailableSongFromTheRightSession() {
        val b = ResumeBuffer()
        val song = LastTrack("Song", "Artist", "Album", 120000, 24000, "art")
        b.open("5", 0)
        val first = page(0, 0, "OpusHead") + page(1, 0, "OpusTags")
        b.read("5", first, 0, 5)
        b.read("5", first, 5, first.size - 5)
        var received = first.size.toLong()
        for (i in 1..60) {
            val data = page(i + 1, i * 48000L, "sample-$i.")
            if (i == 35) b.open("5", received)
            b.read("5", data, 0, data.size)
            received += data.size
        }
        val dir = kotlin.io.path.createTempDirectory().toFile()
        try {
            b.save(dir, "home", "4", song, 32400)
            assertNull(b.load(dir, "home", song))
            b.save(dir, "home", "5", song, 32400)
            val clip = b.load(dir, "home", song)!!
            val occurrence = song.copy(occurrence = "queue-a")
            b.save(dir, "home", "5", occurrence, 32400)
            assertNull(b.load(dir, "home", occurrence.copy(occurrence = "queue-b")))
            assertEquals(occurrence, LastTrack.decode(occurrence.encode("home"), "home"))
            val raw = clip.file.readBytes().decodeToString()
            assertTrue(raw.contains("sample-33."))
            assertTrue(raw.contains("sample-28."))
            assertTrue(raw.contains("sample-55."))
            assertEquals(23400L, clip.offset)
            assertEquals(28400L, b.load(dir, "home", song.copy(position = 29000))!!.offset)
            assertEquals(33400L, b.load(dir, "home", song.copy(position = 34000))!!.offset)
            assertNotNull(b.load(dir, "home", song.copy(position = 44000)))
            assertNotNull(b.load(dir, "home", song.copy(position = 19000)))
            assertNull(b.load(dir, "home", song.copy(length = 100000)))
            assertNull(b.load(dir, "other", song))
            assertNull(b.load(dir, "home", song.copy(title = "Other")))
            assertNull(b.load(dir, "home", song.copy(position = 49000)))
            assertNull(b.load(dir, "home", song.copy(image = "other")))
            assertTrue(java.io.File(dir, "start.json").setLastModified(System.currentTimeMillis() - 90000000))
            assertNull(b.load(dir, "home", song))
            assertFalse(clip.file.exists())
            b.open("5", 876L)
            b.save(dir, "home", "5", song, 32400)
            assertNull(b.load(dir, "home", song))
            b.open("6", 0)
            b.read("6", ByteArray(27), 0, 27)
            b.save(dir, "home", "6", song, 32400)
            assertNull(b.load(dir, "home", song))
        } finally { dir.deleteRecursively() }
    }

    @Test fun pauseAtSixtyPercentSurvivesPreloadAndPositionCorrection() {
        val b = ResumeBuffer()
        val song = LastTrack("Song", "Artist", "Album", 240000, 144000, "art")
        fun feed(data: ByteArray) = b.read("9", data, 0, data.size)
        b.open("9", 0)
        feed(page(0, 0, "OpusHead") + page(1, 0, "OpusTags"))
        for (i in 1..1700) feed(page(i + 1, i * 4800L, "page-$i."))
        b.open("10", 0)
        val next = b.window("10")
        b.open("11", 0)
        assertNull(b.window("10"))
        b.open("10", 0)
        assertNotSame(next, b.window("10"))
        val dir = kotlin.io.path.createTempDirectory().toFile()
        try {
            b.save(dir, "home", "9", song, song.position)
            val clip = b.load(dir, "home", song)
            assertNotNull(clip)
            assertTrue(java.io.File(dir, "start.json").setLastModified(System.currentTimeMillis() - 180000))
            assertEquals(clip!!.offset - 1800, b.load(dir, "home", song.copy(position = 142200))!!.offset)
            assertNotNull(b.load(dir, "home", song.copy(position = 0)))
            assertNotNull(b.load(dir, "home", song.copy(position = 161000)))
            assertNotNull(b.load(dir, "home", song.copy(position = 163000)))
            assertNull(b.load(dir, "home", song.copy(position = 167001)))
            b.select("10")
            assertNull(b.window("9"))
            assertNotNull(b.window("10"))
        } finally { dir.deleteRecursively() }
    }

    @Test fun persistentSnapshotExcludesBothNeighboursAndReusesTheAudio() {
        val b = ResumeBuffer()
        b.open("1", 0)
        fun feed(data: ByteArray) = b.read("1", data, 0, data.size)
        feed(page(0, 0, "OpusHead") + page(1, 0, "OpusTags"))
        for (i in 1..3600) feed(page(i + 1, i * 4800L, "page-$i."))
        val dir = kotlin.io.path.createTempDirectory().toFile()
        try {
            val song = LastTrack("Long", "Artist", "Album", 240000, 180000)
            b.save(dir, "home", "1", song, 240000)
            val clip = ResumeBuffer().load(dir, "home", song)!!
            assertEquals(180000L, clip.offset)
            assertEquals(240000L, clip.duration)
            val raw = clip.file.readBytes().decodeToString()
            assertFalse(raw.contains("page-600."))
            assertTrue(raw.contains("page-601."))
            assertTrue(raw.contains("page-3000."))
            assertFalse(raw.contains("page-3001."))
            val (packets, base) = ResumeAlignment.slice(clip.file, clip.offset)!!
            assertEquals(176000L, base)
            assertEquals("page-2361.", packets.first().decodeToString())
            assertEquals("page-2620.", packets.last().decodeToString())
            val index = java.io.File(dir, "start.json")
            val original = index.readText()
            b.save(dir, "home", "1", song.copy(position=190000), 250000)
            assertEquals(original, index.readText())
            assertEquals(190000L, ResumeBuffer().load(dir,"home",song.copy(position=190000))!!.offset)
        } finally { dir.deleteRecursively() }
    }

    @Test fun nextSongKeepsItsOwnOffsetWithoutReplacingTheCurrentRecording() {
        val b = ResumeBuffer()
        b.open("1", 0)
        fun feed(data: ByteArray) = b.read("1", data, 0, data.size)
        feed(page(0, 0, "OpusHead") + page(1, 0, "OpusTags"))
        for (i in 1..2600) feed(page(i + 1, i * 4800L, "page-$i."))
        val dir = kotlin.io.path.createTempDirectory().toFile()
        val queued = java.io.File(dir,"next")
        try {
            val one = LastTrack("One","Artist","Album",120025,72000)
            val two = LastTrack("Two","Other","Album B",120000,0)
            b.save(dir,"home","1",one,72000)
            val original = b.load(dir,"home",one)!!.file.readBytes()
            b.save(queued,"home","1",two,120025)
            val resumed = ResumeBuffer()
            val next = resumed.load(queued,"home",two)!!
            assertEquals(25L, next.offset)
            assertEquals(51025L, resumed.load(queued,"home",two.copy(position=51000))!!.offset)
            assertArrayEquals(original, resumed.load(dir,"home",one)!!.file.readBytes())
            assertNull(resumed.load(queued,"other",two))
            assertNull(resumed.load(queued,"home",one))
            assertNull(resumed.load(queued,"home",two.copy(title="Reordered")))
        } finally { dir.deleteRecursively() }
    }

    @Test fun shortPagesRetainTheFullLoadAheadWindow() {
        val b = ResumeBuffer()
        val song = LastTrack("Song", "Artist", "Album", 700000, 32400)
        b.open("1", 0)
        fun feed(data: ByteArray) = b.read("1", data, 0, data.size)
        feed(page(0, 0, "OpusHead") + page(1, 0, "OpusTags"))
        for (i in 1..6000) feed(page(i + 1, i * 4800L, "page-$i."))
        val dir = kotlin.io.path.createTempDirectory().toFile()
        try {
            b.save(dir, "home", "1", song, song.position)
            val (file, offset) = b.load(dir, "home", song)!!
            assertEquals(32400L, offset)
            assertNotNull(ResumeBuffer().load(dir, "home", song.copy(position = 590000)))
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

package app.rouen.android

import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import org.json.JSONObject

/**
 * Reuse audio already in flight while a paused phone rejoins Roon. Rouen's Opus
 * encoder sends independent Ogg pages. Lossless uses fixed FLAC frames. Keep at most
 * one load-ahead window in memory and one short, expiring start in private cache.
 * Never request more music, or treat a stream as a downloadable album.
 */
internal class ResumeBuffer {
    private data class Page(val bytes: ByteArray, val start: Long, val end: Long)
    private val pages = ArrayDeque<Page>()
    private val headers = mutableListOf<ByteArray>()
    private var flac: FlacWindow? = null
    private var session = ""
    private var size = 0
    private var last = 0L
    private var nextByte = 0L
    private val page = ByteArray(65536)
    private var used = 0
    private var target = 27

    @Synchronized fun open(id: String, offset: Long) {
        if (id == session && offset > 0 && nextByte == offset) return
        session = if (offset == 0L) id else ""
        flac = null
        pages.clear()
        headers.clear()
        size = 0
        last = 0
        nextByte = 0
        used = 0
        target = 27
    }

    @Synchronized fun read(bytes: ByteArray, offset: Int, count: Int) = read(session, bytes, offset, count)

    @Synchronized fun read(id: String, bytes: ByteArray, offset: Int, count: Int) {
        if (session.isEmpty() || id != session) return
        var i = offset
        nextByte += count
        flac?.let {
            runCatching { it.read(bytes, offset, count) }.onFailure { open("", 0) }
            return
        }
        while (i < offset + count) {
            val n = minOf(target - used, offset + count - i)
            bytes.copyInto(page, used, i, i + n)
            i += n
            used += n
            if (used < target) return
            val segments = page[26].toInt() and 255
            if (used == 27) {
                if (headers.isEmpty() && page.decodeToString(0, 4) == "fLaC") {
                    val window = FlacWindow()
                    flac = window
                    runCatching {
                        window.read(page, 0, used)
                        window.read(bytes, i, offset + count - i)
                    }.onFailure { open("", 0) }
                    return
                }
                if (page.decodeToString(0, 4) != "OggS" || segments == 0 || page[5].toInt() and 1 != 0) {
                    open("", 0)
                    return
                }
                target += segments
            } else if (used == 27 + segments) {
                for (j in 27 until used) target += page[j].toInt() and 255
                if (target == used || page[used - 1] == (-1).toByte()) { open("", 0); return }
            } else {
                val b = page.copyOf(used)
                if (headers.size < 2) {
                    val expected = if (headers.isEmpty()) "OpusHead" else "OpusTags"
                    if (used < 35 + segments || b.decodeToString(27 + segments, 35 + segments) != expected) {
                        open("", 0)
                        return
                    }
                    headers.add(b)
                } else {
                    val end = ByteBuffer.wrap(b).order(ByteOrder.LITTLE_ENDIAN).getLong(6)
                    if (end <= last || end - last > 48000 * 3) { open("", 0); return }
                    pages.addLast(Page(b, last, end))
                    last = end
                    size += used
                    while (size > 24 * 1024 * 1024 || last - pages.first().start > 720L * 48000 || pages.size > 12000) size -= pages.removeFirst().bytes.size
                }
                used = 0
                target = 27
            }
        }
    }

    // Only complete pages, with a short decoder pre-roll. Rebase the stream
    // clock and page numbers. The original session and its bytes stay untouched.
    fun save(dir: File, server: String, id: String, song: LastTrack, position: Long) {
        val remaining = song.length - song.position
        if (remaining < 3000 || position < 0) return
        val lossless = synchronized(this) {
            if (session != id) return
            flac?.clip(position, minOf(15000L, remaining - 500), minOf(position, song.position, 1000L))
        }
        if (lossless != null) {
            store(dir, server, song, lossless.offset, lossless.duration, "flac", lossless.write)
            return
        }
        val (head, body) = synchronized(this) {
            if (session != id || headers.size != 2) return
            headers.toList() to pages.filter {
                it.end > (position - 1000) * 48 && it.end <= (position + minOf(15000L, remaining - 500)) * 48
            }
        }
        val start = body.firstOrNull()?.start ?: return
        if (start > position * 48 || body.last().end < (position + 2000) * 48) return
        store(dir, server, song, position - start / 48, (body.last().end-start)/48, "ogg") { out ->
            head.forEach { out.write(it) }
            body.forEachIndexed { i, p ->
                val copy = p.bytes.copyOf()
                val fields = ByteBuffer.wrap(copy).order(ByteOrder.LITTLE_ENDIAN)
                fields.putLong(6, p.end - start)
                fields.putInt(18, i + 2)
                fields.putInt(22, 0)
                if (i == body.lastIndex) copy[5] = 4
                var checksum = 0
                for (b in copy) checksum = (checksum shl 8) xor crc[((checksum ushr 24) xor b.toInt()) and 255]
                fields.putInt(22, checksum)
                out.write(copy)
            }
        }
    }

    private fun store(dir: File, server: String, song: LastTrack, offset: Long, duration: Long, type: String, write: (java.io.OutputStream) -> Unit) {
        if (duration - offset < 3000) return
        val data = File(dir, "start.$type")
        val meta = File(dir, "start.json")
        val temp = File(dir, "start.part")
        dir.mkdirs()
        temp.outputStream().buffered().use(write)
        if (meta.exists() && !meta.delete()) return
        if (!temp.renameTo(data)) return
        File(dir, if (type == "ogg") "start.flac" else "start.ogg").delete()
        meta.writeText(JSONObject(song.encode(server)).put("type",type).put("duration",duration).put("offset", offset)
            .put("bytes", data.length()).toString())
    }

    fun load(dir: File, server: String, song: LastTrack): Pair<File, Long>? {
        val meta = File(dir, "start.json")
        if (!meta.isFile) return null
        if (System.currentTimeMillis() - meta.lastModified() !in 0..86_400_000L) {
            meta.delete()
            File(dir, "start.ogg").delete()
            File(dir, "start.flac").delete()
            return null
        }
        val raw = meta.readText()
        val saved = LastTrack.decode(raw, server) ?: return null
        if (!song.matches(saved) || song.position - saved.position < -1500 ||
            kotlin.math.abs(song.length - saved.length) > 3000) return null
        val details = JSONObject(raw)
        val audio = File(dir, if (details.optString("type") == "flac") "start.flac" else "start.ogg")
        val offset = details.getLong("offset") + song.position - saved.position
        if (offset < 0 || offset + 3000 > details.optLong("duration", 0L) || !audio.isFile || audio.length() != details.getLong("bytes")) return null
        return audio to offset
    }

    companion object {
        private val crc = IntArray(256) { value ->
            var c = value shl 24
            repeat(8) { c = if (c < 0) (c shl 1) xor 0x04c11db7 else c shl 1 }
            c
        }
    }
}

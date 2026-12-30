package app.rouen.android

import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import org.json.JSONObject

/**
 * Reuse audio already in flight while a paused phone rejoins Roon. Rouen's Opus
 * encoder sends independent Ogg pages. Lossless uses fixed FLAC frames. Keep at most
 * the playing and preloaded streams in memory and two expiring songs in private cache.
 * Never request more music, or treat a stream as a downloadable album.
 */
internal class ResumeBuffer {
    private companion object { const val START_MS = 1500L }
    private var active = ""
    private var worker = ""
    private val originals = linkedMapOf<String, OriginalRange>()
    @Synchronized fun original(query: String): OriginalRange? {
        if (worker.isBlank() || query.isBlank()) return null
        return originals.getOrPut(query) {
            if (originals.size >= 2) originals.remove(originals.keys.first())
            OriginalRange()
        }
    }
    @Synchronized fun reset(epoch: String) {
        worker = epoch
        originals.clear()
        windows.values.forEach { it.open("", 0) }
        windows.clear()
        active = ""
    }
    private val windows = mutableMapOf<String, ResumeWindow>()

    // Media3 may read the next item before the current one is paused.
    @Synchronized fun select(id: String?) {
        active = id.orEmpty()
        windows.keys.retainAll(setOf(active))
    }

    @Synchronized fun open(id: String, offset: Long) {
        if (active.isEmpty()) active = id
        if (id != active) windows.keys.retainAll(setOf(active, id))
        windows.getOrPut(id) { ResumeWindow(worker) }.open(id, offset)
    }

    @Synchronized fun window(id: String) = windows[id]
    fun read(id: String, bytes: ByteArray, offset: Int, count: Int) {
        window(id)?.read(id, bytes, offset, count)
    }

    fun save(dir: File, server: String, id: String, song: LastTrack, position: Long) =
        window(id)?.save(dir, server, id, song, position)

    data class Clip(val file: File, val offset: Long, val duration: Long)

    fun load(dir: File, server: String, song: LastTrack, keepMs: Long = 86_400_000L, miss: (String) -> Unit = {}): Clip? {
        fun unavailable(reason: String): Clip? { miss(reason); return null }
        val meta = File(dir, "start.json")
        if (!meta.isFile) return unavailable("no clip")
        if (System.currentTimeMillis() - meta.lastModified() !in 0..keepMs) {
            meta.delete()
            File(dir, "start.ogg").delete()
            File(dir, "start.flac").delete()
            return unavailable("expired")
        }
        val raw = meta.readText()
        val saved = LastTrack.decode(raw, server) ?: return unavailable("invalid metadata")
        if (!song.matches(saved) || kotlin.math.abs(song.length - saved.length) > 3000) return unavailable("recording changed")
        if (song.occurrence.isNotBlank() && saved.occurrence.isNotBlank() &&
            song.occurrence != saved.occurrence) return unavailable("queue changed")
        val details = JSONObject(raw)
        if (details.optString("type") !in setOf("ogg", "flac")) return unavailable("codec")
        if (details.has("rangeStart") && (details.getLong("rangeStart") != saved.position - details.getLong("offset") ||
            details.getLong("rangeEnd") != details.getLong("rangeStart") + details.getLong("duration") ||
            details.getLong("rangeEnd") > saved.length + 1)) return unavailable("invalid range")
        val audio = File(dir, if (details.optString("type") == "flac") "start.flac" else "start.ogg")
        val exact = details.getLong("offset") + song.position - saved.position
        // A song asked from its start plays from a clip that begins just inside it.
        val offset = if (song.position == 0L && exact in -START_MS..-1L) 0L else exact
        if (offset < 0 || offset + 3000 > details.optLong("duration", 0L)) return unavailable("outside playable window")
        if (!audio.isFile || audio.length() != details.getLong("bytes")) return unavailable("missing or incomplete file")
        return Clip(audio, offset, details.getLong("duration"))
    }
}

internal class ResumeWindow(private val worker: String = "") {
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

    // Only the serial file worker accesses the last published snapshot. A
    // reopen invalidates it even if the server reused the same session id.
    @Volatile private var generation = 0L
    private data class Saved(val generation: Long, val server: String, val song: LastTrack,
                             val start: Long, val end: Long, val bytes: Long, val modified: Long)
    private val snapshots = mutableMapOf<File, Saved>()

    @Synchronized fun open(id: String, offset: Long) {
        if (id == session && offset > 0 && nextByte == offset) return
        generation++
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

    // Snapshot immutable pages briefly. Packet extraction and decoding stay off the audio loader.
    fun opusPackets(limit: Int): Array<ByteArray>? {
        val snapshot = synchronized(this) {
            if (headers.size != 2 || pages.firstOrNull()?.start != 0L) return null
            pages.take(limit)
        }
        val packets = ArrayList<ByteArray>()
        for (page in snapshot) {
            val b = page.bytes
            val end = 27 + (b[26].toInt() and 255)
            var start = end
            var at = start
            for (i in 27 until end) {
                val length = b[i].toInt() and 255
                at += length
                if (length < 255) {
                    if (at - start !in 1..1500) return null
                    packets.add(b.copyOfRange(start, at))
                    if (packets.size == limit) return packets.toTypedArray()
                    start = at
                }
            }
        }
        return packets.toTypedArray()
    }

    // Retain complete pages inside this song, including the section already heard. Rebase the stream
    // clock and page numbers. The original session and its bytes stay untouched.
    fun save(dir: File, server: String, id: String, song: LastTrack, position: Long) {
        val remaining = song.length - song.position
        if (remaining < 3000 || position < 0) return
        val revision = generation
        val lossless = synchronized(this) {
            if (session != id) return
            flac?.clip(position, remaining, minOf(position, song.position))
        }
        if (lossless != null) {
            store(dir, server, song, revision, position, lossless.offset, lossless.duration, "flac", lossless.write)
            return
        }
        val (head, body) = synchronized(this) {
            if (session != id || headers.size != 2) return
            headers.toList() to pages.filter {
                // At a non-page-aligned boundary retain the straddling page
                // for decoding and start playback inside it at the saved offset.
                (if (song.position == 0L) it.end > position * 48 else it.start >= (position - song.position) * 48) &&
                    it.end <= (position + remaining) * 48
            }
        }
        val start = body.firstOrNull()?.start ?: return
        if (start > position * 48 || body.last().end < (position + 2000) * 48) return
        store(dir, server, song, revision, position, position - start / 48, (body.last().end-start)/48, "ogg") { out ->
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

    private fun store(dir: File, server: String, song: LastTrack, revision: Long, position: Long, offset: Long, duration: Long, type: String, write: (java.io.OutputStream) -> Unit) {
        if (duration - offset < 3000) return
        val data = File(dir, "start.$type")
        val meta = File(dir, "start.json")
        val start = position - offset
        val end = start + duration
        val old = snapshots[dir]
        // Do not rewrite tens of MB every ten seconds when only the playhead moved.
        if (old != null && old.generation == revision && old.server == server && old.song.matches(song) &&
            old.song.occurrence == song.occurrence && old.song.length == song.length && old.start <= start && old.end >= end &&
            old.bytes == data.length() && meta.isFile && old.modified == data.lastModified() &&
            kotlin.math.abs(old.song.position + position - old.start - song.position) <= 1000L) {
            return
        }
        val temp = File(dir, "start.part")
        dir.mkdirs()
        val pending = File(dir, "index.part")
        try {
            temp.outputStream().buffered().use(write)
            val first = song.position - offset
            pending.writeText(JSONObject(song.encode(server)).put("type", type).put("duration", duration)
                .put("offset", offset).put("bytes", temp.length()).put("source", "stream")
                .put("worker", worker).put("session", session).put("generation", revision)
                .put("rangeStart", first).put("rangeEnd", first + duration).toString())
            // Only publish a completed pair. A crash between renames leaves a miss.
            if (generation != revision || (meta.exists() && !meta.delete())) return
            if (!temp.renameTo(data) || !pending.renameTo(meta)) return
            File(dir, if (type == "ogg") "start.flac" else "start.ogg").delete()
        } finally {
            temp.delete()
            pending.delete()
        }
        snapshots[dir] = Saved(revision, server, song.copy(position = song.position - offset), start, end, data.length(), data.lastModified())
    }

    companion object {
        private val crc = IntArray(256) { value ->
            var c = value shl 24
            repeat(8) { c = if (c < 0) (c shl 1) xor 0x04c11db7 else c shl 1 }
            c
        }
    }
}

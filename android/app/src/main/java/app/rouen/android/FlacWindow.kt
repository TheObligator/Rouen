package app.rouen.android

import java.io.OutputStream

/** A bounded window of FFmpeg fixed-block FLAC. Only complete, consecutive
 * frames are eligible. A damaged frame invalidates the clip, never the stream. */
internal class FlacWindow {
    private var header: ByteArray? = null
    private var block = 0
    private var rate = 0
    private var number = 0
    private var size = 0
    private val frames = ArrayDeque<ByteArray>()
    private val pending = ByteArray(256 * 1024)
    private var used = 0
    private var scan = 6
    private var metadata = 4

    fun read(bytes: ByteArray, offset: Int, count: Int) {
        var pos = offset
        while (pos < offset + count) {
            val n = minOf(offset + count - pos, pending.size - used)
            require(n > 0)
            bytes.copyInto(pending, used, pos, pos+n)
            used += n
            pos += n
            if (header == null && !headers()) continue
            while (scan + 16 <= used) {
                if (u(scan) != 255 || u(scan+1) != 248 || frameNumber(scan) != number + 1) {
                    scan++
                    continue
                }
                require(frameNumber(0) == number)
                val frame = pending.copyOf(scan)
                frames.addLast(frame)
                size += frame.size
                number++
                while (size > 64 * 1024 * 1024 || frames.size.toLong() * block > 720L * rate)
                    size -= frames.removeFirst().size
                consume(scan)
                scan = 6
            }
        }
    }

    private fun u(i: Int) = pending[i].toInt() and 255
    private fun consume(n: Int) {
        pending.copyInto(pending, 0, n, used)
        used -= n
    }

    private fun headers(): Boolean {
        if (used < 42) return false
        require(u(4) and 127 == 0 && u(7) == 34)
        block = u(10) * 256 + u(11)
        rate = (u(18) shl 12) or (u(19) shl 4) or (u(20) shr 4)
        require(block >= 16 && block == u(8)*256 + u(9) && rate in 8000..192000)
        while (used >= metadata + 4) {
            val end = metadata + 4 + (u(metadata+1) shl 16) + (u(metadata+2) shl 8) + u(metadata+3)
            if (used < end) return false
            val done = u(metadata) >= 128
            metadata = end
            if (done) {
                header = pending.copyOf(42).also { it[4] = 0x80.toByte() }
                consume(end)
                return true
            }
        }
        return false
    }

    private fun frameNumber(at: Int): Int {
        if (u(at) != 255 || u(at+1) != 248) return -1
        val first = u(at+4)
        if (first < 128) return first
        val len = first.countLeadingZeroBitsInverted()
        if (len !in 2..6) return -1
        var v = first and (127 shr len)
        for (i in 1 until len) {
            val b = u(at+4+i)
            if (b and 192 != 128) return -1
            v = (v shl 6) or (b and 63)
        }
        return v
    }

    /** Snapshot the selected frames under the buffer lock. Rebuild checksums on the file worker. */
    fun clip(position: Long, duration: Long, pre: Long = 0L): Clip? {
        val h = header?.copyOf() ?: return null
        val unit = 1000L * block
        val round = if (pre == 0L) 0L else unit - 1
        val first = maxOf(number - frames.size, (((position - pre) * rate + round) / unit).toInt())
        val last = minOf(number, ((position+duration) * rate / 1000 / block).toInt())
        val base = number - frames.size
        if (first * block.toLong() * 1000 / rate > position || first < base || last * block.toLong() * 1000 / rate < position + 2000) return null
        val selected = frames.subList(first-base,last-base).toList()
        val samples = selected.size.toLong() * block
        h.fill(0,12,18)
        h[21] = (h[21].toInt() and 240).toByte()
        for (i in 0..3) h[25-i] = (samples ushr (8*i)).toByte()
        h.fill(0,26,42)
        return Clip(position - first * block.toLong()*1000/rate, samples * 1000 / rate) { out ->
            out.write(h)
            selected.forEachIndexed { index, frame -> out.write(rebase(frame, index)) }
        }
    }

    class Clip(val offset: Long, val duration: Long, val write: (OutputStream) -> Unit)

    companion object {
        private fun Int.countLeadingZeroBitsInverted() = (this xor 255).countLeadingZeroBits() - 24
        private val crc16 = IntArray(256) { byte ->
            var v = byte shl 8
            repeat(8) { v = (v shl 1) xor (if (v and 32768 != 0) 0x8005 else 0) }
            v and 65535
        }
        private fun crc(data: ByteArray, end: Int, width: Int): Int {
            var v = 0
            if (width == 16) {
                for (i in 0 until end) v = (v shl 8) xor crc16[((v ushr 8) xor data[i].toInt()) and 255]
                return v and 65535
            }
            val polynomial = 7
            for (i in 0 until end) {
                v = v xor ((data[i].toInt() and 255) shl (width - 8))
                repeat(8) { v = (v shl 1) xor (if (v and (1 shl (width-1)) != 0) polynomial else 0) }
            }
            return v and ((1 shl width) - 1)
        }

        private fun rebase(frame: ByteArray, index: Int): ByteArray {
            require(crc(frame,frame.size,16) == 0)
            val old = maxOf(1, (frame[4].toInt() and 255).countLeadingZeroBitsInverted())
            val id = when {
                index < 128 -> byteArrayOf(index.toByte())
                index < 2048 -> byteArrayOf((192 or (index shr 6)).toByte(), (128 or (index and 63)).toByte())
                index < 65536 -> byteArrayOf((224 or (index shr 12)).toByte(),
                    (128 or ((index shr 6) and 63)).toByte(), (128 or (index and 63)).toByte())
                else -> error("Unexpected FLAC block size")
            }
            val result = ByteArray(frame.size - old + id.size)
            frame.copyInto(result,0,0,4)
            id.copyInto(result,4)
            frame.copyInto(result,4+id.size,4+old)
            val code = frame[2].toInt() and 255
            val extra = when (code shr 4) { 6 -> 1; 7 -> 2; else -> 0 } +
                when (code and 15) { 12 -> 1; 13,14 -> 2; else -> 0 }
            val check = 4 + id.size + extra
            result[check] = crc(result,check,8).toByte()
            val sum = crc(result,result.size-2,16)
            result[result.size-2] = (sum shr 8).toByte()
            result[result.size-1] = sum.toByte()
            return result
        }
    }
}

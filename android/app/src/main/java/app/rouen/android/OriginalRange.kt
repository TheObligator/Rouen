package app.rouen.android

/** A short unmodified prefix for extractor reopens. No edited Ogg headers,
 * other sessions or suffix representations may enter this byte sequence. */
internal class OriginalRange(private val limit: Int = 2 * 1024 * 1024) {
    private var bytes = ByteArray(0)
    private var count = 0
    @Synchronized fun contains(position: Long) = position in 0L until count.toLong()

    @Synchronized fun read(position: Long, target: ByteArray, offset: Int, length: Int): Int {
        if (!contains(position)) return 0
        val start = position.toInt()
        val n = minOf(count - start, length)
        bytes.copyInto(target, offset, start, start + n)
        return n
    }

    @Synchronized fun append(position: Long, source: ByteArray, offset: Int, length: Int) {
        if (position != count.toLong() || count >= limit) return
        val n = minOf(length, limit - count)
        if (count + n > bytes.size) bytes = bytes.copyOf(minOf(limit, maxOf(65536, count + n, bytes.size * 2)))
        source.copyInto(bytes, count, offset, offset + n)
        count += n
    }
}

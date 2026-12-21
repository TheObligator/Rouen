package app.rouen.android

import org.junit.Assert.*
import org.junit.Test

class ShareLogTest {
    @Test fun keepsTimingFiltersPrivateDataAndBoundsThePreview() {
        val text = ShareLog.format("https://example.invalid/api/test?title=private", "cookie=private\nOutput underrun 880 ms", 100, 20)
        assertTrue(text.contains("Unix ms 100, elapsed ms 20"))
        assertTrue(text.contains("Output underrun 880 ms"))
        assertFalse(text.contains("example.invalid"))
        assertFalse(text.contains("private"))
        val large = ShareLog.format("曲\n".repeat(40000), "時\n".repeat(20000), 100, 20)
        assertTrue(large.toByteArray().size < 256 * 1024)
    }
}

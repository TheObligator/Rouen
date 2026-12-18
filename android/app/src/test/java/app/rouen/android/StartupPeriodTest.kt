package app.rouen.android

import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.source.MediaPeriod
import androidx.media3.exoplayer.source.SampleStream
import java.lang.reflect.Proxy
import org.junit.Assert.*
import org.junit.Test

@UnstableApi
class StartupPeriodTest {
    @Test fun forwardOnlyInsideTheBufferWithNoNetworkSeek() {
        val skipped = mutableListOf<Long>()
        val stream = Proxy.newProxyInstance(javaClass.classLoader, arrayOf(SampleStream::class.java)) { _, method, args ->
            check(method.name == "skipData")
            skipped.add(args[0] as Long)
            1
        } as SampleStream
        val inner = Proxy.newProxyInstance(javaClass.classLoader, arrayOf(MediaPeriod::class.java)) { _, method, args ->
            when (method.name) {
                "getBufferedPositionUs" -> 5_000_000L
                "selectTracks" -> {
                    assertEquals(0L, args[4])
                    java.lang.reflect.Array.set(args[2], 0, stream)
                    0L
                }
                else -> error("Unexpected network call ${method.name}")
            }
        } as MediaPeriod
        val period = StartupPeriod(inner)
        assertEquals(1_000_000L, period.selectTracks(arrayOfNulls(1), BooleanArray(1), arrayOfNulls(1),
            BooleanArray(1), 1_000_000L))
        assertEquals(2_500_000L, period.seekToUs(2_500_000))
        assertEquals(2_500_000L, period.seekToUs(1_500_000))
        assertEquals(2_500_000L, period.seekToUs(6_000_000))
        assertEquals(listOf(2_500_000L), skipped)
    }
}

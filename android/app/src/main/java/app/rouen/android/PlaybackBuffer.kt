package app.rouen.android

import androidx.media3.common.C
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.LoadControl
import androidx.media3.exoplayer.upstream.DefaultAllocator

/** The route is established after player construction and can change during a session. */
internal class PlaybackBuffer(private val home: () -> Boolean) {
    fun requiredMs(rebuffering: Boolean) = when {
        home() -> if (rebuffering) 1_500 else 750
        rebuffering -> AWAY_REBUFFER_MS
        else -> AWAY_START_MS
    }

    @UnstableApi
    fun loadControl(): LoadControl = object : DefaultLoadControl(
        DefaultAllocator(true, C.DEFAULT_BUFFER_SEGMENT_SIZE),
        90_000, 10 * 60_000, AWAY_START_MS, AWAY_REBUFFER_MS,
        64 * 1024 * 1024, false, DEFAULT_BACK_BUFFER_DURATION_MS, DEFAULT_RETAIN_BACK_BUFFER_FROM_KEYFRAME
    ) {
        // Preserve Media3's byte limit and live-offset exceptions while allowing earlier LAN starts.
        override fun shouldStartPlayback(parameters: LoadControl.Parameters): Boolean =
            super.shouldStartPlayback(parameters) ||
                parameters.bufferedDurationUs >= requiredMs(parameters.rebuffering) * 1000L * parameters.playbackSpeed
    }

    companion object {
        private const val AWAY_START_MS = 2_000
        private const val AWAY_REBUFFER_MS = 3_000

        // Retry before the reserve is exhausted only if the server has decoded more
        // audio than the phone has. Allow for the encoder and container's final pages.
        fun retryEarly(playing: Boolean, reserveMs: Long, serverLeadMs: Long) =
            playing && reserveMs < 25000L && serverLeadMs >= 3000L

        // A quiet read is expected while the encoder waits for Roon's next stream.
        fun starving(playWhenReady: Boolean, buffering: Boolean, reserveMs: Long) =
            playWhenReady && (buffering || reserveMs < 3_000L)
    }
}

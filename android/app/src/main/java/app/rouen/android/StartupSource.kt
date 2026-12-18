package app.rouen.android

import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.SeekParameters
import androidx.media3.exoplayer.source.MediaPeriod
import androidx.media3.exoplayer.source.MediaSource
import androidx.media3.exoplayer.source.SampleStream
import androidx.media3.exoplayer.source.WrappingMediaSource
import androidx.media3.exoplayer.trackselection.ExoTrackSelection
import androidx.media3.exoplayer.upstream.Allocator

/**
 * Growing streams have no seek table. Media3's progressive period resets a seek
 * to zero even with the requested samples in memory. During startup only, move
 * the sample cursor forward inside the queue. Leave the network load running
 * and the timeline unseekable. Normal user seeks still go through Roon.
 */
@UnstableApi
internal class StartupSource(source: MediaSource) : WrappingMediaSource(source) {
    override fun createPeriod(id: MediaSource.MediaPeriodId, allocator: Allocator, startPositionUs: Long): MediaPeriod =
        StartupPeriod(super.createPeriod(id, allocator, 0))

    override fun releasePeriod(mediaPeriod: MediaPeriod) = super.releasePeriod((mediaPeriod as StartupPeriod).inner)
}

@UnstableApi
internal class StartupPeriod(val inner: MediaPeriod) : MediaPeriod by inner {
    private var selected = emptyList<SampleStream>()
    private var last = 0L

    override fun prepare(callback: MediaPeriod.Callback, positionUs: Long) {
        inner.prepare(object : MediaPeriod.Callback {
            override fun onPrepared(mediaPeriod: MediaPeriod) = callback.onPrepared(this@StartupPeriod)
            override fun onContinueLoadingRequested(source: MediaPeriod) = callback.onContinueLoadingRequested(this@StartupPeriod)
        }, 0)
    }

    override fun selectTracks(selections: Array<out ExoTrackSelection?>, mayRetainStreamFlags: BooleanArray,
                              streams: Array<out SampleStream?>, streamResetFlags: BooleanArray, positionUs: Long): Long {
        val initial = selected.isEmpty()
        val at = inner.selectTracks(selections, mayRetainStreamFlags, streams, streamResetFlags, if (initial) 0 else positionUs)
        selected = streams.filterNotNull()
        // For a rejoin, decode from the beginning with the renderer start set
        // to the last reported session time. Earlier samples are decode-only.
        last = if (initial) positionUs else at
        return last
    }

    override fun getAdjustedSeekPositionUs(positionUs: Long, seekParameters: SeekParameters) = positionUs

    override fun seekToUs(positionUs: Long): Long {
        if (positionUs > last && positionUs <= inner.bufferedPositionUs && selected.isNotEmpty()) {
            selected.forEach { it.skipData(positionUs) }
            last = positionUs
        }
        return last
    }
}

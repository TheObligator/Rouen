package app.rouen.android

import android.os.SystemClock
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.SilenceMediaSource
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertTrue
import org.junit.Test

class PlaybackIdleTest {
    @Test fun mediaOutputBlocksReplacementEvenForOfflinePlayback() {
        val runner = InstrumentationRegistry.getInstrumentation()
        val context = runner.targetContext
        lateinit var player: ExoPlayer
        runner.runOnMainSync {
            player = ExoPlayer.Builder(context).build()
            player.setMediaSource(SilenceMediaSource(60000000L))
            player.prepare()
            player.play()
        }
        try {
            val deadline = SystemClock.elapsedRealtime() + 5000L
            while (!PlaybackInstaller.busy(context) && SystemClock.elapsedRealtime() < deadline) SystemClock.sleep(50)
            assertTrue(PlaybackInstaller.busy(context))
            // For the cross-package test, hold audio open during an in-place UI upgrade.
            val hold = InstrumentationRegistry.getArguments().getString("upgradeWindowMs")?.toLong() ?: 0L
            if (hold > 0) {
                SystemClock.sleep(hold)
                assertTrue(PlaybackInstaller.busy(context))
            }
        } finally {
            runner.runOnMainSync { player.release() }
        }
    }
}

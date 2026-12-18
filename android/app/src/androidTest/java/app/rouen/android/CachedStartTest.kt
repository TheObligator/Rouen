package app.rouen.android

import android.content.ComponentName
import android.os.SystemClock
import androidx.media3.session.MediaController
import androidx.media3.session.SessionToken
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.TimeUnit

class CachedStartTest {
    @Test fun coldStartShowsLastSongAndPlaysCachedFileWithoutServer() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val c = instrumentation.targetContext
        // Only run against a disposable installation with no configured household.
        assumeTrue(c.packageName.endsWith(".artworktest") && Prefs.server(c) == null)
        val server = "127.0.0.1:1"
        Prefs.save(c, server, "Test", "opus")
        val song = LastTrack("Cached song", "Band", "Album", 12000, 2000)
        Prefs.remember(c, server, song)
        val key = DownloadPlan.cacheKey(server, song.album, song.artist)
        val dir = File(DownloadStore.cacheRoot(c), key)
        val track = DownloadStore.Track(1, song.title, 1, 1, 12, 192000, "wav", "001.wav", true)
        DownloadStore.save(DownloadStore.Album(key, song.album, song.artist, "", "original", "done",
            listOf(track), "", 1, dir))
        val wav = ByteBuffer.allocate(192044).order(ByteOrder.LITTLE_ENDIAN)
        wav.put("RIFF".toByteArray()).putInt(192036).put("WAVEfmt ".toByteArray()).putInt(16)
            .putShort(1).putShort(1).putInt(8000).putInt(16000).putShort(2).putShort(16)
            .put("data".toByteArray()).putInt(192000)
        val audio = File(dir, track.file)
        val token = SessionToken(c, ComponentName(c, PlayerService::class.java))
        val controller = MediaController.Builder(c, token).setApplicationLooper(c.mainLooper).buildAsync().get(15, TimeUnit.SECONDS)
        fun awaitState(predicate: () -> Boolean) {
            val deadline = SystemClock.elapsedRealtime() + 8000
            while (SystemClock.elapsedRealtime() < deadline) {
                var ready = false
                instrumentation.runOnMainSync { ready = predicate() }
                if (ready) return
                SystemClock.sleep(50)
            }
            fail("Timed out: ${PlayerService.snapshot()}")
        }
        try {
            awaitState { controller.mediaMetadata.title == song.title && controller.currentMediaItem != null }
            // Finish the download after the paused timeline has been published.
            audio.writeBytes(wav.array())
            instrumentation.runOnMainSync {
                assertFalse(controller.playWhenReady)
                assertEquals(song.position, controller.currentPosition)
                controller.play()
            }
            awaitState { controller.isPlaying && controller.currentMediaItem?.mediaId == "cached-start" && controller.currentPosition > 2500 }
            instrumentation.runOnMainSync { controller.pause() }
            awaitState { !controller.playWhenReady && controller.mediaMetadata.title == song.title }
            awaitState { (Prefs.lastTrack(c)?.position ?: 0) > 2100 }
        } finally { instrumentation.runOnMainSync { controller.release() } }
    }
}

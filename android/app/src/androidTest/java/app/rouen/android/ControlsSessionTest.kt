package app.rouen.android

import android.media.session.MediaController
import android.media.session.PlaybackState
import android.os.Bundle
import android.os.SystemClock
import androidx.media3.session.MediaController as SessionController
import androidx.media3.session.SessionResult
import com.google.common.util.concurrent.Futures
import androidx.media3.common.Player
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.SilenceMediaSource
import androidx.media3.session.MediaLibraryService.MediaLibrarySession
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.util.concurrent.CopyOnWriteArrayList

/** Drive the same platform media session that car hosts see, without a Roon server or real audio. */
class ControlsSessionTest {
    @Test fun streamReplacementKeepsPreviewArtworkAndRejectsLateCovers() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        instrumentation.runOnMainSync {
            val inner = ExoPlayer.Builder(instrumentation.targetContext).build()
            try {
                val player = RoonPlayer(inner) {}
                val bytes = byteArrayOf(1, 2)
                val preview = RoonPlayer.Now("Song", "Band", "Album", TrackProgress(240000, 93000), bytes)
                inner.setMediaSource(SilenceMediaSource(240000000L), 93000)
                player.setNow(preview)
                inner.setMediaSource(SilenceMediaSource(240000000L))
                assertArrayEquals(bytes, player.mediaMetadata.artworkData)
                val live = preview.copy(art = null)
                player.setNow(live)
                assertArrayEquals(bytes, player.mediaMetadata.artworkData)
                val replacement = byteArrayOf(3, 4)
                player.setCover(live, replacement)
                assertArrayEquals(replacement, player.mediaMetadata.artworkData)
                player.setNow(live.copy(title = "Next"))
                player.setCover(live, bytes)
                assertNull(player.mediaMetadata.artworkData)
            } finally { inner.release() }
        }
    }

    @Test fun platformControlsFollowTheActivePlayer() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val context = instrumentation.targetContext
        lateinit var inner: ExoPlayer
        lateinit var player: RoonPlayer
        lateinit var session: MediaLibrarySession
        lateinit var controller: MediaController
        val albums = CopyOnWriteArrayList<String>()
        val requests = CopyOnWriteArrayList<JSONObject>()
        val sample = RoonPlayer.Now("Song", "Band", "Album", TrackProgress(240000, 93000), null,
            TrackControls.fromRoon(JSONObject("""{"controls":{"track":"song","seekable":true,"loop":"disabled","shuffle":false}}""")))
        instrumentation.runOnMainSync {
            inner = ExoPlayer.Builder(context).build()
            player = RoonPlayer(inner, { requests.add(it) }) { error("Unexpected control: $it") }
            val controls = object : CarControls() {
                override fun checkAlbum(title: String, artist: String, done: (Boolean, Boolean) -> Unit) =
                    done(true, title == "Album")
                override fun albumCommand(player: Player, action: String) =
                    Futures.immediateFuture(SessionResult(SessionResult.RESULT_SUCCESS)).also { albums.add(action) }
            }
            session = MediaLibrarySession.Builder(context, player, controls).build()
            controls.attach(session)
            controller = MediaController(context, session.platformToken)
            inner.setMediaSource(SilenceMediaSource(1200000000L), 300000)
            inner.prepare()
            player.setNow(sample.copy(controls = null))
        }
        // MediaLibraryService.addSession connects this controller to publish custom actions to the platform.
        val notification = SessionController.Builder(context, session.token)
            .setConnectionHints(Bundle().apply { putBoolean(SessionController.KEY_MEDIA_NOTIFICATION_CONTROLLER_FLAG, true) })
            .setApplicationLooper(context.mainLooper)
            .buildAsync()
        try {
            fun await(description: String, ready: () -> Boolean) {
                val deadline = SystemClock.elapsedRealtime() + 4000
                while (!ready() && SystemClock.elapsedRealtime() < deadline) SystemClock.sleep(50)
                assertTrue("$description, state=${controller.playbackState}, sent=$requests", ready())
            }
            fun seekEnabled() = (controller.playbackState?.actions ?: 0L) and PlaybackState.ACTION_SEEK_TO != 0L
            fun buttons() = controller.playbackState?.customActions.orEmpty().map { it.action.substringAfterLast('.') }
            val remote = controller.transportControls
            fun tap(name: String) = remote.sendCustomAction("app.rouen.android.$name", null)
            await("legacy server") { notification.isDone && controller.playbackState?.position == 93000L }
            assertFalse(seekEnabled())
            assertTrue(buttons().isEmpty())
            instrumentation.runOnMainSync { player.setNow(sample) }
            await("seek and custom actions") { seekEnabled() && buttons().containsAll(listOf("BACK_10", "FORWARD_10", "SHUFFLE", "REPEAT")) }
            val albumIds = listOf("SKIP_ALBUM", "ADD_ALBUM", "REMOVE_ALBUM")
            await("album actions") { buttons().containsAll(albumIds) }
            val icons = controller.playbackState!!.customActions.filter { it.action.endsWith("_ALBUM") }.map { it.icon }
            assertEquals(setOf(R.drawable.album_skip, R.drawable.album_add, R.drawable.album_exclude), icons.toSet())
            albumIds.forEach { tap(it) }
            await("album commands") { albums.toList() == listOf("skip", "add", "remove") }
            instrumentation.runOnMainSync { player.setNow(sample.copy(album = "Owned")) }
            await("library album") { "ADD_ALBUM" !in buttons() && "REMOVE_ALBUM" in buttons() }
            instrumentation.runOnMainSync { player.setNow(sample) }
            val transport = PlaybackState.ACTION_SKIP_TO_NEXT or PlaybackState.ACTION_SKIP_TO_PREVIOUS
            assertEquals(transport, controller.playbackState!!.actions and transport)
            remote.seekTo(67000)
            await("absolute seek") { requests.size == 1 }
            remote.fastForward()
            remote.rewind()
            tap("BACK_10")
            tap("FORWARD_10")
            tap("SHUFFLE")
            await("shuffle state") { controller.playbackState!!.customActions.any { it.name.toString() == "Turn shuffle off" } }
            repeat(3) { tap("REPEAT") }
            await("transport and custom commands") { requests.size == 9 }
            assertTrue(requests.all { it.getString("track") == "song" })
            assertEquals(listOf(67, 77, 67, 57, 67), requests.take(5).map { it.getInt("value") })
            assertEquals(listOf(true, "loop", "loop_one", "disabled"), requests.drop(5).map { it.get("value") })
            instrumentation.runOnMainSync {
                assertEquals(300000L, inner.currentPosition)
                player.setNow(sample.copy(controls = sample.controls!!.copy(seekable = false)))
            }
            await("non-seekable song") { !seekEnabled() && buttons().toSet() == setOf("SHUFFLE", "REPEAT") + albumIds }
            instrumentation.runOnMainSync {
                player.seekTo(1000)
                player.setNow(sample.copy(progress = TrackProgress(0, 0)))
                assertFalse(player.isCurrentMediaItemSeekable)
                player.setNow(sample)
                player.setUnreachable("Disconnected")
                player.seekForward()
            }
            await("offline controls") { buttons().isEmpty() && !seekEnabled() }
            instrumentation.runOnMainSync { player.setUnreachable(null); player.clearNow() }
            await("no stale actions") { buttons().isEmpty() }
            instrumentation.runOnMainSync {
                player.local = true
                player.seekTo(12000)
                player.repeatMode = Player.REPEAT_MODE_ONE
                player.shuffleModeEnabled = true
                assertEquals(12000L, inner.currentPosition)
                assertEquals(Player.REPEAT_MODE_ONE, inner.repeatMode)
                assertTrue(inner.shuffleModeEnabled)
                player.local = false
                assertEquals(Player.REPEAT_MODE_OFF, inner.repeatMode)
                assertFalse(inner.shuffleModeEnabled)
            }
            assertEquals(9, requests.size)
        } finally {
            instrumentation.runOnMainSync { SessionController.releaseFuture(notification); session.release(); inner.release() }
        }
    }
}

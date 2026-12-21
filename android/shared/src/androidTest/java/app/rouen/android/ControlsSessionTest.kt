package app.rouen.android

import android.media.MediaMetadata
import android.media.session.MediaController
import android.media.session.PlaybackState
import android.os.Bundle
import android.os.SystemClock
import androidx.media3.session.MediaController as SessionController
import androidx.media3.session.MediaSession
import androidx.media3.session.SessionResult
import com.google.common.util.concurrent.Futures
import androidx.media3.common.MediaItem
import androidx.media3.common.Player
import androidx.media3.common.Timeline
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.SilenceMediaSource
import androidx.media3.session.MediaLibraryService.MediaLibrarySession
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/** Drive the same platform media session that car hosts see, without a Roon server or real audio. */
class ControlsSessionTest {
    @Test fun replacingRoonStreamKeepsTheSongInTheCarSession() {
        val runner = InstrumentationRegistry.getInstrumentation()
        val context = runner.targetContext
        runner.runOnMainSync {
            val inner = ExoPlayer.Builder(context).build()
            val player = RoonPlayer(inner) {}
            val session = MediaSession.Builder(context, player).build()
            try {
                val car = MediaController(context, session.platformToken)
                fun open(id: Int) {
                    val source = SilenceMediaSource(180000000L)
                    source.updateMediaItem(source.mediaItem.buildUpon().setMediaId("rouen-session-$id").build())
                    inner.setMediaSource(source)
                    inner.prepare()
                }
                open(1)
                val current = RoonPlayer.Now("Song", "Band", "Album", TrackProgress(180000, 43000), null)
                player.setNow(current)
                val titles = mutableListOf<String?>()
                val states = mutableListOf<Int>()
                player.addListener(object : Player.Listener {
                    override fun onEvents(player: Player, events: Player.Events) {
                        assertFalse(player.currentTimeline.isEmpty)
                        assertNotNull(player.currentMediaItem)
                        states.add(player.playbackState)
                        titles.add(player.mediaMetadata.title?.toString())
                    }
                })
                inner.preparePreview(LastTrack("Song", "Band", "Album", 180000, 43000))
                player.setNow(current)
                assertFalse(inner.playWhenReady)
                open(2)
                player.clearNow(keepDisplay = true)
                assertFalse(player.albumReady)
                open(3)
                assertEquals("Song", car.metadata!!.getString(MediaMetadata.METADATA_KEY_TITLE))
                player.setNow(current.copy(title = "Next"))
                assertTrue(states.isNotEmpty())
                assertFalse(states.contains(Player.STATE_IDLE))
                assertTrue(titles.all { it == "Song" || it == "Next" })
                assertEquals("Next", car.metadata!!.getString(MediaMetadata.METADATA_KEY_TITLE))
            } finally { session.release(); inner.release() }
        }
    }

    @Test fun repeatedRecordingChangesOccurrenceOnlyAtTheAudibleBoundary() {
        val runner = InstrumentationRegistry.getInstrumentation()
        val context = runner.targetContext
        runner.runOnMainSync {
            val inner = ExoPlayer.Builder(context).build()
            val player = RoonPlayer(inner) { error("Unexpected control: $it") }
            val session = MediaSession.Builder(context, player).build()
            try {
                val car = MediaController(context, session.platformToken)
                val source = SilenceMediaSource(600000000L)
                source.updateMediaItem(source.mediaItem.buildUpon().setMediaId("rouen-session-8").build())
                inner.setMediaSource(source, 167000)
                val one = LastTrack("Repeat", "Artist", "Album", 180000, 167000, occurrence = "1")
                val two = one.copy(position = 13000, occurrence = "2")
                val clock = AudibleSession()
                clock.open(8, 0)
                fun publish(song: LastTrack) {
                    player.setNow(RoonPlayer.Now(song.title, song.artist, song.album,
                        TrackProgress(song.length, song.position), null, occurrence = song.occurrence))
                }
                publish(clock.label(one, 167000, 0))
                val before = car.metadata!!.getString(MediaMetadata.METADATA_KEY_MEDIA_ID)
                assertTrue(clock.next.defer(8, one, two, 0, 180000))
                fun report(ms: Long) = clock.next.report(JSONObject().put("session", 8)
                    .put("position", ms).put("state", "playing"), ms - 167000)
                assertFalse(report(179999))
                assertEquals(before, car.metadata!!.getString(MediaMetadata.METADATA_KEY_MEDIA_ID))
                assertTrue(report(180000))
                publish(clock.label(two.copy(position = clock.next.elapsed(180000)), 180000, 13000, true))
                assertNotEquals(before, car.metadata!!.getString(MediaMetadata.METADATA_KEY_MEDIA_ID))
                assertEquals(0L, car.playbackState!!.position)
            } finally { session.release(); inner.release() }
        }
    }

    @Test fun consecutiveSongsInOneStreamReachTheCarAsDistinctItems() {
        val runner = InstrumentationRegistry.getInstrumentation()
        val context = runner.targetContext
        runner.runOnMainSync {
            val inner = ExoPlayer.Builder(context).build()
            val player = RoonPlayer(inner) { error("Unexpected control: $it") }
            val session = MediaSession.Builder(context, player).build()
            try {
                val car = MediaController(context, session.platformToken)
                val source = SilenceMediaSource(1200000000L)
                source.updateMediaItem(source.mediaItem.buildUpon().setMediaId("rouen-session-7").build())
                inner.setMediaSource(source, 300000)
                val first = RoonPlayer.Now("First", "Band", "Album", TrackProgress(240000, 239000), null)
                player.setNow(first)
                val firstId = car.metadata!!.getString(MediaMetadata.METADATA_KEY_MEDIA_ID)
                val transitions = mutableListOf<String>()
                var updates = 0
                player.addListener(object : Player.Listener {
                    override fun onMediaItemTransition(item: MediaItem?, reason: Int) {
                        transitions.add(item!!.mediaId)
                    }
                    override fun onEvents(player: Player, events: Player.Events) {
                        if (events.contains(Player.EVENT_MEDIA_METADATA_CHANGED)) updates++
                    }
                })
                val next = first.copy(title = "Second", progress = TrackProgress(180000, 0))
                player.setNow(next)
                val current = car.metadata!!
                assertEquals("Second", current.getString(MediaMetadata.METADATA_KEY_TITLE))
                val id = current.getString(MediaMetadata.METADATA_KEY_MEDIA_ID)
                assertNotEquals(firstId, id)
                assertEquals(id, player.currentMediaItem!!.mediaId)
                assertEquals(id, player.currentTimeline.getWindow(0, Timeline.Window()).mediaItem.mediaId)
                assertEquals("Second", player.getMediaItemAt(0).mediaMetadata.title)
                assertEquals(0L, car.playbackState!!.position)
                val second = player.currentMediaItem
                val tick = next.copy(progress = TrackProgress(180000, 1000))
                player.setNow(tick.copy(progress = TrackProgress(180000, 850)), artworkOwner = tick)
                assertEquals(1, updates)
                player.setCover(tick, byteArrayOf(3, 4))
                assertEquals(850L, player.currentPosition)
                assertEquals(second, player.currentMediaItem)
                assertEquals(2, updates)
                assertEquals(listOf(id), transitions)
                assertEquals("rouen-session-7", inner.currentMediaItem!!.mediaId)
                assertEquals(300000L, inner.currentPosition)
            } finally { session.release(); inner.release() }
        }
    }

    @Test fun connectedControllerSeesTheNextSongWhileAudioKeepsPlaying() {
        val runner = InstrumentationRegistry.getInstrumentation()
        val context = runner.targetContext
        lateinit var inner: ExoPlayer
        lateinit var player: RoonPlayer
        lateinit var session: MediaSession
        val first = RoonPlayer.Now("First", "Band", "Album", TrackProgress(240000, 239000), null)
        val second = first.copy(title = "Second", progress = TrackProgress(180000, 0))
        val playing = CountDownLatch(1)
        runner.runOnMainSync {
            inner = ExoPlayer.Builder(context).build()
            player = RoonPlayer(inner) { error("Unexpected control: $it") }
            val source = SilenceMediaSource(1200000000L)
            source.updateMediaItem(source.mediaItem.buildUpon().setMediaId("rouen-session-1").build())
            inner.setMediaSource(source)
            inner.addListener(object : Player.Listener {
                override fun onIsPlayingChanged(isPlaying: Boolean) { if (isPlaying) playing.countDown() }
            })
            player.setNow(first)
            session = MediaSession.Builder(context, player).build()
            inner.prepare()
            inner.play()
        }
        val future = SessionController.Builder(context, session.token).setApplicationLooper(context.mainLooper).buildAsync()
        try {
            val remote = future.get(5, TimeUnit.SECONDS)
            assertTrue(playing.await(5, TimeUnit.SECONDS))
            val moved = CountDownLatch(1)
            val artwork = CountDownLatch(1)
            val titles = mutableListOf<String>()
            runner.runOnMainSync {
                assertEquals("First", remote.currentMediaItem?.mediaMetadata?.title)
                remote.addListener(object : Player.Listener {
                    override fun onMediaItemTransition(item: MediaItem?, reason: Int) {
                        titles.add(item?.mediaMetadata?.title.toString())
                        moved.countDown()
                    }
                    override fun onMediaMetadataChanged(metadata: androidx.media3.common.MediaMetadata) {
                        if (metadata.artworkData != null) artwork.countDown()
                    }
                })
                player.setNow(second)
            }
            assertTrue("Missing remote song change", moved.await(2, TimeUnit.SECONDS))
            runner.runOnMainSync { player.setCover(second, byteArrayOf(1, 2)) }
            assertTrue("Missing artwork", artwork.await(2, TimeUnit.SECONDS))
            runner.runOnMainSync {
                assertEquals(listOf("Second"), titles)
                assertEquals("Second", remote.mediaMetadata.title)
                assertTrue(inner.isPlaying)
            }
        } finally {
            runner.runOnMainSync { SessionController.releaseFuture(future); session.release(); inner.release() }
        }
    }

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

    @Test fun albumButtonsFollowCacheAndLiveHandoffs() {
        val runner = InstrumentationRegistry.getInstrumentation()
        val context = runner.targetContext
        val players = mutableListOf<ExoPlayer>()
        lateinit var session: MediaLibrarySession
        lateinit var controller: MediaController
        val controls = object : CarControls() {
            override fun checkAlbum(title: String, artist: String, done: (AlbumState) -> Unit) = done(AlbumState.AVAILABLE)
            override fun albumCommand(player: Player, action: String) =
                Futures.immediateFuture(SessionResult(SessionResult.RESULT_SUCCESS))
        }
        fun fresh(): RoonPlayer {
            val inner = ExoPlayer.Builder(context).build()
            players.add(inner)
            inner.setMediaSource(SilenceMediaSource(1200000000L))
            inner.prepare()
            return RoonPlayer(inner) { error("Unexpected control: $it") }
        }
        val song = RoonPlayer.Now("Song", "Band", "Album", TrackProgress(240000, 0), null,
            TrackControls("song", true, false, "disabled"))
        runner.runOnMainSync {
            session = MediaLibrarySession.Builder(context, fresh(), controls).build()
            controls.attach(session)
            controller = MediaController(context, session.platformToken)
        }
        val notification = SessionController.Builder(context, session.token)
            .setConnectionHints(Bundle().apply { putBoolean(SessionController.KEY_MEDIA_NOTIFICATION_CONTROLLER_FLAG, true) })
            .setApplicationLooper(context.mainLooper).buildAsync()
        try {
            notification.get(4, TimeUnit.SECONDS)
            repeat(2) {
                runner.runOnMainSync {
                    val previous = session.player as RoonPlayer
                    val current = fresh()
                    controls.replacePlayer(session, current)
                    current.setNow(song)
                    previous.setNow(song.copy(controls = null))
                }
                val deadline = SystemClock.elapsedRealtime() + 3000
                fun buttons() = controller.playbackState?.customActions.orEmpty().map { it.action.substringAfterLast('.') }
                while ("ADD_ALBUM" !in buttons() && SystemClock.elapsedRealtime() < deadline) SystemClock.sleep(40)
                assertTrue("missing controls: ${buttons()}", buttons().containsAll(listOf("SKIP_ALBUM", "ADD_ALBUM",
                    "REMOVE_ALBUM", "BACK_10", "FORWARD_10", "SHUFFLE", "REPEAT")))
            }
        } finally {
            runner.runOnMainSync { SessionController.releaseFuture(notification); session.release(); players.forEach { it.release() } }
        }
    }

    @Test fun platformControlsFollowTheActivePlayer() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val context = instrumentation.targetContext
        lateinit var inner: ExoPlayer
        lateinit var player: RoonPlayer
        lateinit var session: MediaLibrarySession
        lateinit var controller: MediaController
        lateinit var updateSave: (String, CarControls.AlbumState) -> Unit
        var firstLookup = true
        lateinit var stale: (CarControls.AlbumState) -> Unit
        val albums = CopyOnWriteArrayList<String>()
        val requests = CopyOnWriteArrayList<JSONObject>()
        val sample = RoonPlayer.Now("Song", "Band", "Album", TrackProgress(240000, 93000), null,
            TrackControls.fromRoon(JSONObject("""{"controls":{"track":"song","seekable":true,"loop":"disabled","shuffle":false}}""")))
        instrumentation.runOnMainSync {
            inner = ExoPlayer.Builder(context).build()
            player = RoonPlayer(inner, { requests.add(it) }) { error("Unexpected control: $it") }
            val controls = object : CarControls() {
                init { updateSave = { title, state -> saveChanged(title, "Band", state) } }
                override fun checkAlbum(title: String, artist: String, done: (AlbumState) -> Unit) {
                    when {
                        firstLookup -> { firstLookup = false; done(AlbumState.UNKNOWN) }
                        title == "Delayed" -> stale = done
                        title == "Album" -> done(AlbumState.AVAILABLE)
                        else -> done(AlbumState.SAVED)
                    }
                }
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
            val dimmed = listOf("DIM_BACK_10", "DIM_FORWARD_10", "DIM_SKIP", "DIM_BAN", "DIM_ADD", "DIM_REMOVE", "DIM_SHUFFLE", "DIM_REPEAT")
            await("dimmed while disconnected") { buttons() == dimmed }
            instrumentation.runOnMainSync { player.setNow(sample) }
            await("seek and custom actions") { seekEnabled() && buttons().containsAll(listOf("BACK_10", "FORWARD_10", "SHUFFLE", "REPEAT")) }
            val albumIds = listOf("SKIP_ALBUM", "ADD_ALBUM", "REMOVE_ALBUM", "BAN_SONG")
            await("library lookup failed") { "DIM_ADD" in buttons() && "DIM_REMOVE" in buttons() }
            await("album actions recover without a track change") { buttons().containsAll(albumIds) }
            val icons = controller.playbackState!!.customActions.filter { it.action.endsWith("_ALBUM") }.map { it.icon }
            assertEquals(setOf(R.drawable.album_skip, R.drawable.album_add, R.drawable.album_exclude), icons.toSet())
            dimmed.forEach { tap(it) }
            albumIds.forEach { tap(it) }
            await("album commands") { albums.toList() == listOf("skip", "add", "remove", "ban") }
            instrumentation.runOnMainSync { updateSave("Album", CarControls.AlbumState.WAITING) }
            await("pending confirmation") { "SAVING_ALBUM" in buttons() && "ADD_ALBUM" !in buttons() }
            instrumentation.runOnMainSync { updateSave("Album", CarControls.AlbumState.SAVED) }
            await("confirmed without changing track") { "SAVED_ALBUM" in buttons() }
            instrumentation.runOnMainSync {
                player.setNow(sample.copy(album = "Delayed"))
                player.setNow(sample.copy(album = "Owned"))
                stale(CarControls.AlbumState.AVAILABLE)
                updateSave("Album", CarControls.AlbumState.AVAILABLE)
            }
            await("saved album indicator") { "SAVED_ALBUM" in buttons() && "ADD_ALBUM" !in buttons() && "REMOVE_ALBUM" in buttons() }
            val saved = controller.playbackState!!.customActions.single { it.action.endsWith(".SAVED_ALBUM") }
            assertEquals(R.drawable.album_add_dim, saved.icon)
            assertEquals("Album saved in Roon library", saved.name.toString())
            tap("SAVED_ALBUM")
            tap("ADD_ALBUM")
            tap("SKIP_ALBUM")
            await("only skip reaches the player") { albums.toList() == listOf("skip", "add", "remove", "ban", "skip") }
            instrumentation.runOnMainSync { player.setNow(sample) }
            await("unsaved album") { "ADD_ALBUM" in buttons() && "SAVED_ALBUM" !in buttons() }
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
            await("non-seekable song") { !seekEnabled() && buttons().toSet() == setOf("SHUFFLE", "REPEAT", "DIM_BACK_10", "DIM_FORWARD_10") + albumIds }
            instrumentation.runOnMainSync {
                player.seekTo(1000)
                player.setNow(sample.copy(progress = TrackProgress(0, 0)))
                assertFalse(player.isCurrentMediaItemSeekable)
                player.setNow(sample)
                player.setUnreachable("Disconnected")
                player.seekForward()
            }
            await("offline controls") { buttons() == dimmed && !seekEnabled() }
            instrumentation.runOnMainSync { player.setUnreachable(null); player.clearNow() }
            await("no stale actions") { buttons() == dimmed }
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

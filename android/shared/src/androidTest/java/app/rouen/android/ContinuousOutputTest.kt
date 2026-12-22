package app.rouen.android

import android.net.Uri
import android.os.SystemClock
import androidx.media3.common.MediaItem
import androidx.media3.common.Player
import androidx.media3.session.MediaSession
import android.media.session.MediaController
import android.media.session.PlaybackState
import androidx.media3.exoplayer.ExoPlayer
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.*
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.random.Random

class ContinuousOutputTest {
    private fun wav(pcm: ByteArray, file: File): MediaItem {
        val header = ByteBuffer.allocate(44).order(ByteOrder.LITTLE_ENDIAN)
        header.put("RIFF".toByteArray()).putInt(pcm.size + 36).put("WAVEfmt ".toByteArray())
            .putInt(16).putShort(1).putShort(1).putInt(48000).putInt(96000)
            .putShort(2).putShort(16).put("data".toByteArray()).putInt(pcm.size)
        file.writeBytes(header.array() + pcm)
        return MediaItem.fromUri(Uri.fromFile(file))
    }

    @Test fun ambiguousClipEndKeepsTheFirstLiveFrames() {
        val test = InstrumentationRegistry.getInstrumentation()
        val context = test.targetContext
        val duration = 15927L
        val clip = wav(ByteArray(duration.toInt() * 96), File(context.cacheDir, "tail.wav"))
        // Each millisecond has its own marker. There is no correlatable overlap.
        val markers = ByteBuffer.allocate(48000 * 96).order(ByteOrder.LITTLE_ENDIAN)
        repeat(48000) { ms -> repeat(48) { markers.putShort(ms.toShort()) } }
        val stream = wav(markers.array(), File(context.cacheDir, "live.wav"))
        val rendered = ByteArrayOutputStream()
        val output = ContinuousOutput { rendered.write(ByteArray(it.remaining()).also(it::get)) }
        val worker = java.util.concurrent.Executors.newSingleThreadExecutor()
        lateinit var local: ExoPlayer
        lateinit var remote: ExoPlayer
        lateinit var live: LiveStart
        var fallback = false
        test.runOnMainSync {
            local = output.build(context)
            remote = output.build(context)
            local.volume = 0f
            remote.volume = 0f
            val song = LastTrack("One", "Artist", "Album", 525000, 525000 - duration)
            live = LiveStart(android.os.Handler(android.os.Looper.getMainLooper()), ResumeBuffer(),
                { output }, worker, { remote }, { player, item, at ->
                    val source = androidx.media3.exoplayer.source.DefaultMediaSourceFactory(context)
                    player.setMediaSource(StartupSource(source.createMediaSource(item)), at)
                }, { player, _, _, _ -> output.activate(player); player.play() },
                {}, {}, {}, { _, _, _, _ -> }, { fallback = true })
            local.setMediaItem(clip)
            local.prepare()
            local.play()
            live.begin(local, 0, duration, song, org.json.JSONObject().put("session", 1),
                stream.localConfiguration!!.uri.toString())
            live.confirm(song)
        }
        try {
            val limit = SystemClock.elapsedRealtime() + duration + 6000
            val cut = duration.toInt() * 96
            while (rendered.size() < cut + 96000 && SystemClock.elapsedRealtime() < limit) SystemClock.sleep(50)
            test.runOnMainSync {
                assertFalse(fallback)
                assertTrue("Live clock ${remote.currentPosition}", remote.currentPosition in duration..duration + 2000)
            }
            val audio = rendered.toByteArray()
            assertTrue("Output stopped at ${audio.size / 96} ms", audio.size >= cut + 96000)
            assertArrayEquals(markers.array().copyOfRange(cut, cut + 96000), audio.copyOfRange(cut, cut + 96000))
        } finally {
            test.runOnMainSync {
                val pending = live.owns(1)
                live.cancel()
                if (!pending) output.release(remote)
                output.release(local)
                output.close()
            }
            worker.shutdownNow()
        }
    }

    @Test fun twoRealDecodersSubmitEveryFrameOnce() {
        exercise("wav")
        val assets = InstrumentationRegistry.getInstrumentation().context.assets
        if (assets.list("")?.contains("reference.pcm") == true) {
            exercise("flac")
            exercise("ogg")
        }
    }

    // A byte-perfect stream can still stutter if the renderer waits for half
    // the output buffer to drain between bursts. Count distinct refill windows
    // after startup, allowing occasional scheduling jitter on a busy emulator.
    @Test fun sustainedOpusPlaybackRefillsTheDeviceRegularly() {
        val test = InstrumentationRegistry.getInstrumentation()
        val context = test.targetContext
        org.junit.Assume.assumeTrue(test.context.assets.list("")?.contains("first.ogg") == true)
        val file = File(context.cacheDir, "steady.ogg")
        test.context.assets.open("first.ogg").use { file.writeBytes(it.readBytes()) }
        val windows = mutableSetOf<Long>()
        var start = -1L
        val output = ContinuousOutput {
            val now = SystemClock.elapsedRealtime()
            if (start < 0) start = now
            val elapsed = now - start
            if (elapsed in 500L until 2500L) windows.add(elapsed / 50)
        }
        lateinit var player: ExoPlayer
        test.runOnMainSync {
            player = output.build(context)
            player.volume = 0f
            player.setMediaItem(MediaItem.fromUri(Uri.fromFile(file)))
            player.prepare()
            player.play()
        }
        try {
            val deadline = SystemClock.elapsedRealtime() + 6000
            var position = 0L
            while (position < 2600 && SystemClock.elapsedRealtime() < deadline) {
                SystemClock.sleep(50)
                test.runOnMainSync { position = player.currentPosition }
            }
            assertTrue("Opus playback stopped at $position ms", position >= 2600)
        } finally {
            test.runOnMainSync { output.release(player); output.close() }
        }
        assertTrue("Audio reached the sink in only ${windows.size}/40 windows", windows.size >= 25)
    }

    private fun exercise(codec: String) {
        val test = InstrumentationRegistry.getInstrumentation()
        val context = test.targetContext
        val original = if (codec == "wav") Random(1234).nextBytes(96000 * 4)
            else test.context.assets.open("reference.pcm").use { it.readBytes() }
        fun item(name: String, start: Int): MediaItem {
            val file = File(context.cacheDir, "$name.$codec")
            if (codec == "wav") return wav(original.copyOfRange(start, original.size), file)
            test.context.assets.open(file.name).use { file.writeBytes(it.readBytes()) }
            return MediaItem.fromUri(Uri.fromFile(file))
        }
        val first = item("first", 0)
        val second = item("second", 2134)
        val rendered = ByteArrayOutputStream()
        val output = ContinuousOutput { rendered.write(ByteArray(it.remaining()).also(it::get)) }
        lateinit var a: ExoPlayer
        lateinit var b: ExoPlayer
        lateinit var wrapper: RoonPlayer
        lateinit var session: MediaSession
        lateinit var car: MediaController
        val pauses = mutableListOf<Boolean>()
        test.runOnMainSync {
            a = output.build(context)
            b = output.build(context)
            a.volume = 0f
            b.volume = 0f
            a.setMediaItem(first)
            b.setMediaItem(second)
            a.prepare()
            b.prepare()
            wrapper = RoonPlayer(a) { error("Unexpected command $it") }
            session = MediaSession.Builder(context, wrapper).build()
            car = MediaController(context, session.platformToken)
            wrapper.addListener(object : Player.Listener {
                override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) { pauses.add(playWhenReady) }
            })
            a.play()
        }
        var probes = 0
        var matches = 0
        var joined = false
        var position = 0L
        var error = ""
        try {
            val until = SystemClock.elapsedRealtime() + 7000
            while (SystemClock.elapsedRealtime() < until && position < 1750) {
                var probe: (() -> ContinuousOutput.Match?)? = null
                test.runOnMainSync {
                    if (!joined && a.currentPosition > 300 && b.playbackState == Player.STATE_READY)
                        probe = output.probe(a, b, requireStarted = true)
                    position = if (joined) b.currentPosition else a.currentPosition
                    error = "$codec a=${a.playbackState} b=${b.playbackState} ${a.playerError} ${b.playerError} pos=$position"
                }
                if (probe != null) probes++
                val match = probe?.invoke()
                if (match != null) matches++
                if (match != null) test.runOnMainSync {
                    if (!b.playWhenReady) {
                        assertNull(match.commit())
                        b.play()
                        return@runOnMainSync
                    }
                    val delta = match.commit()
                    if (delta != null) {
                        assertTrue("Bad clock mapping $delta", delta in -24L..-20L)
                        joined = true
                        assertTrue(b.isPlaying)
                        wrapper.follow(b, a.currentPosition + delta)
                        a.pause()
                    }
                }
                SystemClock.sleep(25)
            }
            assertTrue("$error $probes probes $matches matches ${output.diagnostic(a)} ${output.diagnostic(b)}", joined)
            assertTrue(error, position >= 1750)
            test.runOnMainSync {
                assertSame(wrapper, session.player)
                assertTrue(wrapper.isPlaying)
                assertEquals(PlaybackState.STATE_PLAYING, car.playbackState!!.state)
                assertFalse(pauses.contains(false))
            }
            val audio = rendered.toByteArray()
            assertTrue(error, audio.size >= 96000 * 17 / 10)
            if (codec == "wav") assertArrayEquals(original.copyOf(audio.size), audio)
            else if (codec == "flac") {
                val reference = ByteBuffer.wrap(original).order(ByteOrder.LITTLE_ENDIAN).asShortBuffer()
                val pcm = ByteBuffer.wrap(audio).order(ByteOrder.LITTLE_ENDIAN).asFloatBuffer()
                assertTrue(pcm.remaining() >= 48000 * 17 / 10)
                while (pcm.hasRemaining()) assertEquals(reference.get() / 32768f, pcm.get(), 0f)
            }
            else {
                val reference = ByteBuffer.wrap(original).order(ByteOrder.LITTLE_ENDIAN).asShortBuffer()
                val pcm = ByteBuffer.wrap(audio).order(ByteOrder.LITTLE_ENDIAN).asFloatBuffer()
                assertTrue(pcm.remaining() >= 48000 * 17 / 10)
                // Every 10 ms of audio must still match the same source frames.
                for (i in 0 until 80000 step 480) {
                    var errorPower = 0.0
                    var power = 0.0
                    for (j in i until i + 480) {
                        val x = reference[j] / 32768.0
                        val e = x - pcm[j]
                        errorPower += e * e
                        power += x * x
                    }
                    assertTrue("Opus at $i, error ${errorPower / power}", errorPower < power * .10)
                }
            }
        } finally {
            test.runOnMainSync { session.release(); a.release(); b.release(); output.close() }
        }
    }

    @Test fun liveOutageUsesBackupWhileTheOriginalStillPlaysAndRejectsLateLookups() {
        val test = InstrumentationRegistry.getInstrumentation()
        val context = test.targetContext
        val original = Random(990).nextBytes(96000 * 6)
        val first = wav(original.copyOf(96000 * 3), File(context.cacheDir, "live.wav"))
        val file = File(context.cacheDir, "backup.wav")
        wav(original, file)
        val rendered = ByteArrayOutputStream()
        val output = ContinuousOutput { rendered.write(ByteArray(it.remaining()).also(it::get)) }
        val main = android.os.Handler(android.os.Looper.getMainLooper())
        val work = java.util.concurrent.Executors.newSingleThreadExecutor()
        val release = java.util.concurrent.CountDownLatch(1)
        val ready = java.util.concurrent.CountDownLatch(1)
        lateinit var a: ExoPlayer
        var b: ExoPlayer? = null
        var aligned = false
        var advanced = false
        val cover = OutageCover(main, work, { _, track ->
            ready.countDown()
            release.await(2, java.util.concurrent.TimeUnit.SECONDS)
            ResumeCache.Audio(Uri.fromFile(file), track.position, 6000, "album")
        }, { output.build(context).also { it.volume = 0f } }, { output })
        try {
            test.runOnMainSync {
                a = output.build(context)
                a.volume = 0f
                a.setMediaItem(first)
                a.prepare()
                a.play()
            }
            var started = false
            val deadline = SystemClock.elapsedRealtime() + 5500
            while (!started && SystemClock.elapsedRealtime() < deadline) {
                test.runOnMainSync { started = a.isPlaying && a.currentPosition in 300..1600 }
                SystemClock.sleep(30)
            }
            assertTrue(started)
            fun arm(cancel: Boolean) {
                val track = LastTrack("song", "artist", "album", 6000, a.currentPosition)
                repeat(2) {
                    cover.watch(a, "local", track, SystemClock.elapsedRealtime(), { true }) { cached, _, _, _, matched ->
                        if (cancel) error("A cancelled lookup took the output")
                        advanced = a.isPlaying
                        aligned = matched
                        b = cached
                        cached.play()
                        a.pause()
                    }
                }
            }
            test.runOnMainSync { arm(true) }
            assertTrue(ready.await(1, java.util.concurrent.TimeUnit.SECONDS))
            test.runOnMainSync {
                cover.cancel()
                arm(false)
            }
            release.countDown()
            var position = 0L
            while (position < 3400 && SystemClock.elapsedRealtime() < deadline) {
                test.runOnMainSync { position = b?.currentPosition ?: 0L }
                SystemClock.sleep(40)
            }
            assertTrue("No verified early switch at $position", aligned && advanced)
            assertTrue(position >= 3400)
            val audio = rendered.toByteArray()
            assertArrayEquals(original.copyOf(audio.size), audio)
        } finally {
            release.countDown()
            test.runOnMainSync { cover.cancel(); b?.release(); a.release(); output.close() }
            work.shutdownNow()
        }
    }

    @Test fun partialFileRejoinsTheLiveStreamBeforeItEnds() {
        val test = InstrumentationRegistry.getInstrumentation()
        val context = test.targetContext
        val original = Random(98).nextBytes(96000 * 6)
        val first = wav(original.copyOf(96000 * 3), File(context.cacheDir, "start.wav"))
        val file = File(context.cacheDir, "remote.wav")
        wav(original.copyOfRange(2134, original.size), file)
        val rendered = ByteArrayOutputStream()
        val output = ContinuousOutput { rendered.write(ByteArray(it.remaining()).also(it::get)) }
        val main = android.os.Handler(android.os.Looper.getMainLooper())
        val work = java.util.concurrent.Executors.newSingleThreadExecutor()
        val done = java.util.concurrent.CountDownLatch(1)
        lateinit var cached: ExoPlayer
        var active: ExoPlayer? = null
        var joined = false
        val live = LiveStart(main, ResumeBuffer(), { output }, work, {
            output.build(context).also { it.volume = 0f }
        }, { player, item, at -> player.setMediaItem(item, at) }, { next, cmd, _, _ ->
            joined = cached.isPlaying && next.isPlaying && cmd.has("joinedAt")
            output.activate(next)
            next.play()
            active = next
            output.release(cached)
            done.countDown()
        }, {}, {}, {}, { _, _, _, _ -> }) { done.countDown() }
        try {
            test.runOnMainSync {
                val track = LastTrack("song", "artist", "album", 6000, 0)
                cached = output.build(context)
                cached.volume = 0f
                cached.setMediaItem(first)
                cached.prepare()
                cached.play()
                live.begin(cached, 0, 3000, track, org.json.JSONObject().put("session", 7), Uri.fromFile(file).toString())
                live.confirm(track)
            }
            assertTrue(done.await(5, java.util.concurrent.TimeUnit.SECONDS))
            assertTrue("Used a clock-only fallback", joined)
            val deadline = SystemClock.elapsedRealtime() + 5000
            while (rendered.size() < 96000 * 4 && SystemClock.elapsedRealtime() < deadline) SystemClock.sleep(40)
            val audio = rendered.toByteArray()
            assertTrue(audio.size >= 96000 * 4)
            assertArrayEquals(original.copyOf(audio.size), audio)
        } finally {
            test.runOnMainSync { live.cancel(); output.release(active ?: cached); output.close() }
            work.shutdownNow()
        }
    }
}

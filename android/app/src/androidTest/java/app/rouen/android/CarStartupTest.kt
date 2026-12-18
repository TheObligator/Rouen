package app.rouen.android

import android.content.ComponentName
import android.media.browse.MediaBrowser
import android.os.Bundle
import androidx.test.platform.app.InstrumentationRegistry
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import org.junit.Assert.assertTrue
import org.junit.Test

class CarStartupTest {
    @Test fun coldBrowserReceivesNavigationWithoutAnActivity() = browse(false)

    @Test fun companionBrowser() = browse(true)

    @Test fun carBeforePhone() {
        val c = InstrumentationRegistry.getInstrumentation().targetContext
        org.junit.Assume.assumeTrue(android.os.Build.VERSION.SDK_INT >= 29 && PlaybackSetup.present(c))
        PlaybackSetup.select(c, false)
        PlaybackSetup.select(c, true)
        if (InstrumentationRegistry.getArguments().getString("fixture") == "true")
            Prefs.save(c, "10.0.2.2:18399", "Test phone", Prefs.OPUS)
        browse(true, configure = false)
        assertTrue(PlaybackSetup.routed(c))
        assertTrue("Built-in player also started", PlayerService.current == null)
    }

    @Test fun reconnectAfterUpdate() {
        val c = InstrumentationRegistry.getInstrumentation().targetContext
        org.junit.Assume.assumeTrue(InstrumentationRegistry.getArguments().getString("checkUpdate") == "true")
        assertTrue(PlaybackSetup.routed(c))
        browse(true, configure = false)
        val state = org.json.JSONObject(PlaybackBridge.call(c, "localState"))
        assertTrue(state.getString("state") == "playing" && state.getInt("count") == 2)
    }

    private fun browse(companion: Boolean, configure: Boolean = true) {
        val runner = InstrumentationRegistry.getInstrumentation()
        val c = runner.targetContext
        if (Prefs.server(c) == null) Prefs.save(c, "127.0.0.1:1", "Offline test", Prefs.OPUS)
        if (companion && configure) {
            org.junit.Assume.assumeTrue(android.os.Build.VERSION.SDK_INT >= 29)
            if (InstrumentationRegistry.getArguments().getString("fixture") == "true")
                Prefs.save(c, "10.0.2.2:18399", "Test phone", Prefs.OPUS)
            org.junit.Assume.assumeTrue(PlaybackSetup.present(c))
            PlaybackSetup.select(c, true)
            assertTrue(PlaybackBridge.sync(c, false))
            PlaybackSetup.configured(c)
        }
        val ready = CountDownLatch(1)
        var controller: android.media.session.MediaController? = null
        lateinit var browser: MediaBrowser
        runner.runOnMainSync {
            browser = MediaBrowser(c, ComponentName(c, PlayerService::class.java),
                object : MediaBrowser.ConnectionCallback() {
                    override fun onConnected() {
                        controller = android.media.session.MediaController(c, browser.sessionToken)
                        if (companion && controller?.packageName != PlaybackBridge.PLAYER) return
                        browser.subscribe(browser.root, object : MediaBrowser.SubscriptionCallback() {
                            override fun onChildrenLoaded(id: String, children: MutableList<MediaBrowser.MediaItem>) {
                                if (children.any { it.isBrowsable }) ready.countDown()
                            }
                        })
                    }
                }, Bundle.EMPTY)
            browser.connect()
        }
        try {
            assertTrue("No Android Auto folders", ready.await(8, TimeUnit.SECONDS))
            val args = InstrumentationRegistry.getArguments()
            if (!configure && args.getString("fixture") == "true" && args.getString("stream") == "true") {
                val car = requireNotNull(controller)
                val playing = android.media.session.PlaybackState.STATE_PLAYING
                Thread.sleep(args.getString("delayMs")?.toLong() ?: 1500)
                car.transportControls.play()
                val deadline = android.os.SystemClock.elapsedRealtime() + 6000
                while (car.playbackState?.state != playing && android.os.SystemClock.elapsedRealtime() < deadline)
                    Thread.sleep(100)
                assertTrue("Car never started the stream", car.playbackState?.state == playing)
                Thread.sleep(2000)
                assertTrue("Play switched back to Pause", car.playbackState?.state == playing)
            }
            if (!configure && InstrumentationRegistry.getArguments().getString("controls") == "true") {
                val controls = requireNotNull(controller).transportControls
                fun await(state: String) {
                    val deadline = android.os.SystemClock.elapsedRealtime() + 4000
                    while (android.os.SystemClock.elapsedRealtime() < deadline) {
                        if (org.json.JSONObject(PlaybackBridge.call(c, "localState")).optString("state") == state) return
                        Thread.sleep(100)
                    }
                    throw AssertionError("Car never reached $state")
                }
                await("playing")
                controls.pause()
                await("paused")
                controls.play()
                await("playing")
            }
        }
        finally { runner.runOnMainSync { browser.disconnect() } }
    }
}

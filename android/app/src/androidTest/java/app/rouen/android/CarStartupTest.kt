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

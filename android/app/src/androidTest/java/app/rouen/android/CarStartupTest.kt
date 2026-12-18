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
    @Test fun coldBrowserReceivesNavigationWithoutAnActivity() {
        val runner = InstrumentationRegistry.getInstrumentation()
        val c = runner.targetContext
        if (Prefs.server(c) == null) Prefs.save(c, "127.0.0.1:1", "Offline test", Prefs.OPUS)
        val ready = CountDownLatch(1)
        lateinit var browser: MediaBrowser
        runner.runOnMainSync {
            browser = MediaBrowser(c, ComponentName(c, PlayerService::class.java),
                object : MediaBrowser.ConnectionCallback() {
                    override fun onConnected() {
                        browser.subscribe(browser.root, object : MediaBrowser.SubscriptionCallback() {
                            override fun onChildrenLoaded(id: String, children: MutableList<MediaBrowser.MediaItem>) {
                                if (children.any { it.isBrowsable }) ready.countDown()
                            }
                        })
                    }
                }, Bundle.EMPTY)
            browser.connect()
        }
        try { assertTrue("No Android Auto folders", ready.await(8, TimeUnit.SECONDS)) }
        finally { runner.runOnMainSync { browser.disconnect() } }
    }
}

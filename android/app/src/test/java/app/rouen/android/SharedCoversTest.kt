package app.rouen.android

import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.IOException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

class SharedCoversTest {
    @get:Rule val tmp = TemporaryFolder()
    private val address = "/api/image/aa?size=300"
    private val jpeg = Api.Image("image/jpeg", "public, immutable, max-age=3600", byteArrayOf(1,2,3))
    private fun cache() = SharedCovers(CoverCache(tmp.root, { 1_000_000L }))

    @Test fun hotCoversRespectByteLimitLoginAndExpiry() {
        var now = 10L
        val disk = CoverCache(tmp.root, { 100000L }, { now })
        disk.accelerate(4L) { it.run() }
        val covers = SharedCovers(disk)
        fun get(key: String) = covers.image("home", key, address, 2000, null)
        for (login in listOf("a", "b")) covers.image("home", login, address, 2000) {
            Api.Image("image/jpeg", "max-age=1", jpeg.body)
        }
        tmp.root.listFiles()!!.forEach { it.delete() }
        assertNull(get("a"))
        assertNotNull(get("b"))
        now += 1000
        assertNull(get("b"))
    }

    @Test fun sharedByServerLoginAndSizeOnly() {
        val c = cache()
        var reads = 0
        fun read(server: String, login: String?, url: String) =
            c.image(server, login, url, 2000) { reads++; jpeg }?.body
        assertArrayEquals(jpeg.body, read("home", "one", address))
        assertArrayEquals(jpeg.body, read("home", "one", address))
        assertEquals(1, reads)
        assertNull(c.image("home", null, address, 2000, null))
        assertArrayEquals(jpeg.body, cache().image("home", "one", address, 2000, null)?.body)
        read("home", "one", "/api/image/aa?size=150")
        read("home", "two", address)
        read("other", "one", address)
        assertEquals(4, reads)
        c.clear()
        assertNull(c.image("home", "one", address, 2000, null))
    }

    @Test fun noStoreAndFailedLoadsAreRetried() {
        val c = cache()
        repeat(2) {
            val out = c.image("home", null, address, 500) { Api.Image("image/jpeg", "no-store", jpeg.body) }
            assertArrayEquals(jpeg.body, out?.body)
            assertNull(c.image("home", null, address, 500, null))
        }
        assertThrows(IOException::class.java) { c.image("home", null, address, 500) { throw IOException() } }
        assertNull(c.image("home", null, address, 500) { Api.Image("text/html", "max-age=60", jpeg.body) })
        assertArrayEquals(jpeg.body, c.image("home", null, address, 500) { jpeg }?.body)
    }

    @Test fun aTimedOutWaiterDoesNotCancelTheFetchOrRepopulateAfterClear() {
        val c = cache()
        val pool = Executors.newSingleThreadExecutor()
        val started = CountDownLatch(1)
        val release = CountDownLatch(1)
        try {
            val first = pool.submit<CoverCache.Hit?> {
                c.image("s", null, address, 3000) {
                    started.countDown()
                    assertTrue(release.await(5, TimeUnit.SECONDS))
                    jpeg
                }
            }
            assertTrue(started.await(3, TimeUnit.SECONDS))
            assertNull(c.image("s", null, address, 10) { error("duplicated the request") })
            c.clear()
            release.countDown()
            assertArrayEquals(jpeg.body, first.get(3, TimeUnit.SECONDS)?.body)
            assertNull(c.image("s", null, address, 100, null))
        } finally { release.countDown(); pool.shutdownNow() }
    }

    @Test fun downloadedArtIsDecodedOnceUntilTheFileChanges() {
        val c = cache()
        val file = tmp.newFolder("album").resolve("cover.jpg")
        file.writeBytes(jpeg.body)
        var decodes = 0
        fun thumb() = c.thumbnail(file) { decodes++; file.readBytes() }
        repeat(2) { assertArrayEquals(jpeg.body, thumb()) }
        assertEquals(1, decodes)
        file.writeBytes(byteArrayOf(4))
        assertArrayEquals(byteArrayOf(4), thumb())
        assertEquals(2, decodes)
        file.delete()
        assertNull(thumb())
    }
}

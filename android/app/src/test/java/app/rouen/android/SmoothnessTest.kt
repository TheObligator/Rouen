package app.rouen.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

class SmoothnessTest {
    @Test fun pageImagesCanonicalizesTileBandSizes() {
        assertEquals("/api/image/abc?size=500", PageImages.canonicalize("/api/image/abc?size=80"))
        assertEquals("/api/image/abc?size=500", PageImages.canonicalize("/api/image/abc?size=120"))
        assertEquals("/api/image/abc?size=500", PageImages.canonicalize("/api/image/abc?size=300"))
        assertEquals("/api/image/abc?size=500", PageImages.canonicalize("/api/image/abc?size=512"))
        assertEquals("/api/image/abc?size=800", PageImages.canonicalize("/api/image/abc?size=800"))
        assertEquals("/api/image/abc", PageImages.canonicalize("/api/image/abc"))
    }

    @Test fun relayResetConnectionsClosesActiveKeepAlivePipe() {
        val backend = ServerSocket(0)
        val accepted = CountDownLatch(1)
        val backendThread = Thread {
            runCatching {
                backend.accept().use { s ->
                    accepted.countDown()
                    s.getInputStream().read() // blocks until closed
                }
            }
        }.apply { isDaemon = true; start() }

        val probePort = ServerSocket(0).use { it.localPort }
        val relay = Relay(probePort, { InetSocketAddress("127.0.0.1", backend.localPort) })
        assertTrue(relay.start())
        try {
            val client = Socket("127.0.0.1", probePort)
            client.soTimeout = 2000
            assertTrue("backend accepted relayed socket", accepted.await(2, TimeUnit.SECONDS))
            relay.resetConnections()
            // Reading from client must terminate immediately (EOF or IOException), not hang until timeout.
            val closed = try {
                client.getInputStream().read() == -1
            } catch (_: IOException) {
                true
            }
            assertTrue("active keep-alive socket was severed on route change", closed)
            client.close()
        } finally {
            relay.stop()
            backend.close()
            backendThread.interrupt()
        }
    }
}

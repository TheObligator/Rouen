package app.rouen.android

import android.app.job.JobScheduler
import android.content.Context
import android.net.NetworkCapabilities
import android.os.Build
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Android takes the job that wakes the closed app at home ([HomeJob], queue-transfer.md §2.5), on any Wi-Fi and nothing
 * else. Run with the device's Wi-Fi off, it leaves the job waiting: with a Rouen at [server], killing the app and turning
 * Wi-Fi on must bring it `POST /api/phone/give`. (`-e server host:port`; the trip is dated now.)
 */
class HomeJobTest {
    private val c: Context = InstrumentationRegistry.getInstrumentation().targetContext
    private val server = InstrumentationRegistry.getArguments().getString("server") ?: "10.0.2.2:3399"

    @Test fun awayLeavesAJobForTheNextWifi() {
        Prefs.save(c, server, "Test phone", Prefs.OPUS)
        Prefs.setAwayAt(c, System.currentTimeMillis())
        HomeJob.watch(c, fresh = true)
        val jobs = c.getSystemService(JobScheduler::class.java).allPendingJobs.filter { it.service.className == HomeJob::class.java.name }
        assertEquals(1, jobs.size)
        if (Build.VERSION.SDK_INT >= 28) {
            assertTrue(jobs[0].requiredNetwork!!.hasTransport(NetworkCapabilities.TRANSPORT_WIFI))
            assertFalse("with a VPN up it would never run", jobs[0].requiredNetwork!!.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN))
        }
        if (Build.VERSION.SDK_INT >= 31) assertTrue("runs though the phone sleeps", jobs[0].isExpedited)
        HomeJob.watch(c, fresh = false)
        assertEquals("one is enough", 1, c.getSystemService(JobScheduler::class.java).allPendingJobs.count { it.id == jobs[0].id })
        assertNotEquals(0L, Prefs.awayAt(c))
        Thread.sleep(500)   // the preferences reach the disk before the run ends
    }
}

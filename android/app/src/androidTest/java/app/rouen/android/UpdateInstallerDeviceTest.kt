package app.rouen.android

import android.os.Binder
import android.os.IBinder
import android.os.Parcel
import android.os.ParcelFileDescriptor
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.*
import org.junit.Test
import java.io.File

class UpdateInstallerDeviceTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    @Test fun idleCommandTrafficDoesNotPreventPlaybackReportingItsOwnIdleState() {
        if (android.os.Build.VERSION.SDK_INT < 34) return
        val modern = PlaybackInstaller.idleConstraints(true)
        assertFalse(modern.isAppNotInteractingRequired)
        assertTrue(modern.isAppNotTopVisibleRequired)
        assertTrue(modern.isNotInCallRequired)
        val legacy = PlaybackInstaller.idleConstraints(false)
        assertTrue(legacy.isAppNotInteractingRequired)
        assertTrue(legacy.isNotInCallRequired)
    }

    @Test fun verifyTheBundledPlayerAndRejectWrongVersionsAndTargets() {
        val apk = File.createTempFile("bundle", ".apk", context.cacheDir)
        try {
            context.assets.open("playback.apk").use { input -> apk.outputStream().use { input.copyTo(it) } }
            UpdateApk.verify(context, apk, true, BuildConfig.VERSION_NAME)
            assertTrue(runCatching { UpdateApk.verify(context, apk, false, BuildConfig.VERSION_NAME) }.isFailure)
            assertTrue(runCatching { UpdateApk.verify(context, apk, true, "wrong") }.isFailure)
            assertTrue(runCatching {
                UpdateApk.verify(context, File(context.applicationInfo.sourceDir), false, BuildConfig.VERSION_NAME)
            }.isFailure)
        } finally { apk.delete() }
    }

    @Test fun eachTargetStreamsAnEntireApkAcrossBinderAndRequiresAnAcknowledgement() {
        val apk = File(context.applicationInfo.sourceDir)
        for (player in listOf(false, true)) {
            val receiver = object : Binder() {
                override fun onTransact(code: Int, data: Parcel, reply: Parcel?, flags: Int): Boolean {
                    assertEquals(IBinder.FIRST_CALL_TRANSACTION, code)
                    data.enforceInterface(RouenInstallService.TOKEN)
                    assertEquals(player, data.readInt() == 1)
                    assertEquals(apk.length(), data.readLong())
                    val input = ParcelFileDescriptor.AutoCloseInputStream(ParcelFileDescriptor.CREATOR.createFromParcel(data))
                    val hash = java.security.MessageDigest.getInstance("SHA-256")
                    fun digest(stream: java.io.InputStream) = stream.use {
                        val buf = ByteArray(65536)
                        while (true) {
                            val count = it.read(buf)
                            if (count == -1) break
                            hash.update(buf, 0, count)
                        }
                        hash.digest()
                    }
                    assertArrayEquals(digest(apk.inputStream()), digest(input))
                    checkNotNull(reply).writeNoException()
                    reply.writeInt(if (player) 1 else 0)
                    return true
                }
            }
            val expected = if (player) UpdateInstaller.Result.INSTALLED else UpdateInstaller.Result.FAILED
            assertEquals(expected, UpdateInstaller.send(receiver, apk, player))
        }
    }
}

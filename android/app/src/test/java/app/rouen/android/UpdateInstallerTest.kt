package app.rouen.android

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class UpdateInstallerTest {
    @Test fun onlyPinnedReleaseLocationsAndChecksumsAreAccepted() {
        val version = "2.1.1-t58"
        val url = "https://github.com/TheObligator/Rouen/releases/download/android-$version/rouen-android.apk"
        val digest = "a3".repeat(32)
        assertTrue(UpdateApk.validFeed(version, url, digest))
        assertFalse(UpdateApk.validFeed(version, url.replace("TheObligator", "other"), digest))
        assertFalse(UpdateApk.validFeed(version, url + "?file=other", digest))
        assertFalse(UpdateApk.validFeed("2.1.1-t59", url, digest))
        assertFalse(UpdateApk.validFeed(version, url, ""))
        assertFalse(UpdateApk.validFeed(version, url, "z".repeat(64)))
        assertFalse(UpdateApk.validFeed("../../x", url.replace(version, "../../x"), digest))
    }

    @Test fun packageManagerReadsStdinForTheCallingProfileAndOnlyAttributesPlaybackToRouen() {
        val install = listOf("/system/bin/pm", "install", "-r", "--user", "10", "--pkg")
        org.junit.Assert.assertEquals(install + listOf("app.rouen.android", "-S", "1234"),
            RouenInstallService.installCommand(false, "10", 1234))
        org.junit.Assert.assertEquals(install + listOf("app.rouen.android.player", "-i", "app.rouen.android", "-S", "4321"),
            RouenInstallService.installCommand(true, "10", 4321))
    }

    @Test fun shizukuCanOnlyAutoUpdateAnOlderExistingPlayer() {
        fun canInstall(installed: Long? = 56, sdk: Int = 35, access: Boolean = true, approval: Boolean = false) =
            PlaybackInstaller.eligible(sdk, installed, 57, false, false, approval, access)
        assertTrue(canInstall())
        assertTrue(canInstall(sdk = 29))
        assertFalse(canInstall(sdk = 28))
        assertFalse(canInstall(null))
        assertFalse(canInstall(57))
        assertFalse(canInstall(58))
        assertFalse(canInstall(access = false))
        // A standard installer requesting confirmation before Shizuku connects
        // must not permanently block the background update.
        assertTrue(canInstall(approval = true))
        assertFalse(canInstall(approval = true, access = false))
        assertFalse(canInstall(installed = null, approval = true))
    }
}

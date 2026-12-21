package app.rouen.android

import android.content.Context
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.content.pm.PackageInfoCompat
import java.io.File

/** Keep the updater limited to this fork's versioned releases and its embedded companion. */
internal object UpdateApk {
    private val versionPattern = Regex("""\d+\.\d+\.\d+(?:-(?:beta|t)\d+)?""")
    private val digestPattern = Regex("[0-9a-f]{64}")

    fun validFeed(version: String, url: String, digest: String) =
        versionPattern.matches(version) && digestPattern.matches(digest) &&
            url == "https://github.com/TheObligator/Rouen/releases/download/android-$version/rouen-android.apk"

    @Suppress("DEPRECATION")
    fun verify(c: Context, apk: File, player: Boolean, version: String) {
        val pm = c.packageManager
        val flags = if (Build.VERSION.SDK_INT >= 28) PackageManager.GET_SIGNING_CERTIFICATES else PackageManager.GET_SIGNATURES
        fun signers(info: PackageInfo) = (if (Build.VERSION.SDK_INT >= 28)
            info.signingInfo?.apkContentsSigners else info.signatures)?.toSet().orEmpty()
        val installed = pm.getPackageInfo(PlaybackBridge.UI, flags)
        val candidate = checkNotNull(pm.getPackageArchiveInfo(apk.path, flags)) { "Unreadable APK" }
        val expected = if (player) PlaybackBridge.PLAYER else PlaybackBridge.UI
        check(candidate.packageName == expected && candidate.versionName == version) { "Unexpected package or version" }
        val code = PackageInfoCompat.getLongVersionCode(candidate)
        val current = PackageInfoCompat.getLongVersionCode(installed)
        check(if (player) code == current else code > current) { "Invalid update version" }
        val signing = signers(installed)
        check(signing.isNotEmpty() && signing == signers(candidate)) { "Unexpected APK signer" }
    }
}

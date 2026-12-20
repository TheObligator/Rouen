package app.rouen.android

import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test

class PhoneHelloTest {
    @Test fun initialHelloAndReconnectIdentifyTheRunningPackage() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val installed = context.packageManager.getPackageInfo(context.packageName, 0)
        for (verify in listOf(false, true)) {
            val hello = PhoneLink.helloBody(JSONObject().put("device_id", "phone").put("link_id", "link"), "Pixel", "opus", verify)
            assertEquals("link", hello.getString("link_id"))
            assertEquals(verify, hello.has("verify"))
            val android = hello.getJSONObject("android")
            assertEquals(context.packageName, android.getString("package_name"))
            assertEquals(installed.versionName, android.getString("version"))
            @Suppress("DEPRECATION")
            assertEquals(installed.versionCode, android.getInt("version_code"))
        }
    }
}

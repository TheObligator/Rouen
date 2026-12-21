package app.rouen.android

import android.os.Binder
import android.os.IBinder
import android.os.Parcel
import android.os.ParcelFileDescriptor
import java.util.concurrent.TimeUnit
import kotlin.system.exitProcess

/** Shizuku creates this Binder in a separate, non-daemon process. Never exported as an Android service. */
class RouenInstallService : Binder() {
    companion object {
        const val TOKEN = "app.rouen.android.install"
        private const val DESTROY = 16777115 // Shizuku user-service lifecycle transaction

        // -S alone selects stdin. Android 15 treats a trailing dash as an unknown option.
        internal fun installCommand(player: Boolean, user: String, length: Long) = buildList {
            val target = if (player) PlaybackBridge.PLAYER else PlaybackBridge.UI
            addAll(listOf("/system/bin/pm", "install", "-r", "--user", user, "--pkg", target))
            if (player) addAll(listOf("-i", PlaybackBridge.UI))
            addAll(listOf("-S", length.toString()))
        }
    }

    override fun onTransact(code: Int, data: Parcel, reply: Parcel?, flags: Int): Boolean {
        if (code == DESTROY) exitProcess(0)
        if (code != IBinder.FIRST_CALL_TRANSACTION || reply == null) return super.onTransact(code, data, reply, flags)
        data.enforceInterface(TOKEN)
        val player = data.readInt() == 1
        val length = data.readLong()
        val uid = getCallingUid()
        val user = (uid / 100000).toString() // Android's per-user UID range
        val success = ParcelFileDescriptor.AutoCloseInputStream(ParcelFileDescriptor.CREATOR.createFromParcel(data)).use { input ->
            require(length > 0)
            val packages = ProcessBuilder("/system/bin/pm", "list", "packages", "-U", "--user", user, PlaybackBridge.UI).start()
            try {
                check(packages.waitFor(5, TimeUnit.SECONDS) && packages.exitValue() == 0)
                check(packages.inputStream.bufferedReader().useLines { lines ->
                    lines.any { it.trim() == "package:${PlaybackBridge.UI} uid:$uid" }
                })
            } finally { packages.destroy() }
            val command = installCommand(player, user, length)
            val pm = ProcessBuilder(command).redirectErrorStream(true).start()
            try {
                pm.outputStream.use { check(input.copyTo(it, 65536) == length) }
                pm.waitFor(100, TimeUnit.SECONDS) && pm.exitValue() == 0 &&
                    pm.inputStream.bufferedReader().useLines { lines -> lines.any { it.trim() == "Success" } }
            } finally { pm.destroy() }
        }
        reply.writeNoException()
        reply.writeInt(if (success) 1 else 0)
        return true
    }
}

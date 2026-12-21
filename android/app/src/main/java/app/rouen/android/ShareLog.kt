package app.rouen.android

import android.app.Activity
import android.app.AlertDialog
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.os.SystemClock
import android.webkit.CookieManager
import android.widget.Toast
import androidx.core.content.FileProvider
import org.json.JSONObject
import java.io.File
import java.io.RandomAccessFile
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/** The user reviews the same bounded text that will leave the phone. */
internal object ShareLog {
    private val work = Executors.newSingleThreadExecutor()
    private val busy = AtomicBoolean()
    private fun folder(c: Context) = File(c.cacheDir, "log-reports")

    fun clear(c: Context) {
        work.execute { folder(c).listFiles()?.forEach { it.delete() } }
    }

    private fun recent(file: File): String {
        if (!file.exists()) return ""
        return RandomAccessFile(file, "r").use {
            val size = it.length()
            val bytes = ByteArray(minOf(size, 48000L).toInt())
            it.seek(size - bytes.size)
            it.readFully(bytes)
            val text = bytes.toString(Charsets.UTF_8)
            if (size == bytes.size.toLong()) text else text.substringAfter('\n', "")
        }
    }

    internal fun format(lines: String, trace: String, wall: Long, elapsed: Long): String {
        fun clean(text: String) = text.lineSequence().joinToString("\n") { LogRedact.line(it) }
        return "Rouen Android ${BuildConfig.VERSION_NAME}\nUnix ms $wall, elapsed ms $elapsed\n" +
            "\nPlayback (elapsed ms)\n" + clean(trace).takeLast(14000) +
            "\n\nRecent app log\n" + clean(lines).takeLast(36000)
    }

    fun preview(a: Activity) {
        if (!AppLog.on || !busy.compareAndSet(false, true)) return
        val server = Prefs.server(a)
        work.execute {
            val report = runCatching {
                val trace = if (PlaybackBridge.remote) PlaybackBridge.call(a, "resumeTrace") else "Built-in player"
                val dir = File(a.filesDir, "applog")
                val current = recent(File(dir, "current.log"))
                val prior = if (current.length < 36000) recent(File(dir, "previous.log")) else ""
                format((prior + current).takeLast(36000), trace, System.currentTimeMillis(), SystemClock.elapsedRealtime())
            }.getOrNull()
            a.runOnUiThread {
                busy.set(false)
                if (!AppLog.on || a.isFinishing || a.isDestroyed) return@runOnUiThread
                if (report == null) return@runOnUiThread notice(a, "Couldn’t read the log. Try again.")
                val dialog = AlertDialog.Builder(a).setTitle("Share playback log")
                    .setMessage("Review these recent diagnostics. Sending to Rouen replaces the previous report on your server. It expires after 24 hours.\n\n$report")
                    .setNegativeButton("Cancel", null)
                    .setNeutralButton("Other apps") { _, _ -> share(a, report, null) }
                if (server != null) dialog.setPositiveButton("Send to Rouen") { _, _ -> share(a, report, server) }
                dialog.show()
            }
        }
    }

    private fun share(a: Activity, report: String, server: String?) {
        if (!AppLog.on || !busy.compareAndSet(false, true)) return
        work.execute {
            val result = runCatching {
                check(AppLog.on)
                if (server == null) {
                    val dir = folder(a)
                    dir.mkdirs()
                    dir.listFiles()?.forEach { it.delete() }
                    val file = File.createTempFile("rouen-log-", ".txt", dir)
                    file.writeText(report)
                    val uri = FileProvider.getUriForFile(a, a.packageName + ".files", file)
                    val send = Intent(Intent.ACTION_SEND).setType("text/plain")
                        .putExtra(Intent.EXTRA_STREAM, uri).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                    send.clipData = ClipData.newRawUri("Rouen log", uri)
                    return@runCatching Intent.createChooser(send, "Share playback log")
                }
                val route = checkNotNull(Away.active(a))
                check(route.server == server && Prefs.server(a) == server)
                val api = Api(route.base, CookieManager.getInstance(), PageRelay.loginBase(route.base), server)
                val response = api.post("/api/phone/shared-log", JSONObject().put("report", report), 10000)
                check(response.code == 200)
                response.json()?.getString("receipt")?.takeIf { it.matches(Regex("[0-9A-F]{8}")) }
            }.getOrNull()
            a.runOnUiThread {
                busy.set(false)
                if (a.isFinishing || a.isDestroyed) return@runOnUiThread
                when (result) {
                    is Intent -> if (AppLog.on) runCatching { a.startActivity(result) }
                        .onFailure { notice(a, "Couldn’t open Android sharing.") }
                    is String -> AlertDialog.Builder(a).setTitle("Log sent to Rouen")
                        .setMessage("Report $result is on your server for 24 hours. Include this code in chat to identify the report.")
                        .setNeutralButton("Copy code") { _, _ ->
                            runCatching {
                                val clipboard = a.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                                clipboard.setPrimaryClip(ClipData.newPlainText("Rouen report", result))
                            }.onFailure { notice(a, "Couldn’t copy the code. Your report is $result.") }
                        }
                        .setPositiveButton("Done", null).show()
                    else -> notice(a, "Couldn’t share the log. Check the server connection or use Save log.")
                }
            }
        }
    }

    private fun notice(a: Activity, message: String) = Toast.makeText(a, message, Toast.LENGTH_LONG).show()
}

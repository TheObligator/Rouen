package app.rouen.android

import android.content.ContentProvider
import android.content.ContentValues
import android.content.Context
import android.database.Cursor
import android.net.Uri
import android.os.Bundle
import android.os.ParcelFileDescriptor
import android.webkit.CookieManager
import java.io.FileNotFoundException
import java.io.FileOutputStream

/**
 * Read-only artwork ContentProvider for Android Auto (Gearhead / Automotive Media):
 * serves album covers from [PageImages] on demand so [CarLibrary.onGetChildren] returns browse lists
 * immediately instead of blocking up to 8 seconds downloading inline cover bytes.
 */
class CarCoverProvider : ContentProvider() {

    override fun onCreate(): Boolean = true

    override fun getType(uri: Uri): String = "image/jpeg"

    override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor {
        if (mode != "r") throw FileNotFoundException("Read-only")
        val ctx = context ?: throw FileNotFoundException("No context")
        val segs = uri.pathSegments
        if (segs.size < 3 || segs[0] != "cover") throw FileNotFoundException("Invalid path")
        val size = segs[1].toIntOrNull()?.coerceIn(64, 800) ?: 300
        val key = segs[2].takeIf { it.isNotBlank() } ?: throw FileNotFoundException("Missing key")
        val server = Prefs.server(ctx) ?: throw FileNotFoundException("No server")
        val way = Away.active(ctx)?.takeIf { it.server == server }
        val base = way?.base ?: Prefs.base(server)
        val api = Api(base, CookieManager.getInstance(), PageRelay.loginBase(base), server)
        val bytes = PageImages.cachedCover(api, key)
            ?: (if (way?.reach == Way.Reach.YES) runCatching { PageImages.cover(api, key, size, 8_000) }.getOrNull() else null)
            ?: throw FileNotFoundException("Cover unavailable")
        return openPipeHelper(uri, "image/jpeg", Bundle.EMPTY, bytes) { output, _, _, _, data ->
            runCatching { FileOutputStream(output.fileDescriptor).use { it.write(data) } }
        }
    }

    override fun query(u: Uri, p: Array<out String>?, s: String?, sa: Array<out String>?, so: String?): Cursor? = null
    override fun insert(u: Uri, v: ContentValues?): Uri? = null
    override fun delete(u: Uri, s: String?, sa: Array<out String>?): Int = 0
    override fun update(u: Uri, v: ContentValues?, s: String?, sa: Array<out String>?): Int = 0

    companion object {
        fun uri(context: Context, key: String, size: Int = 300): Uri =
            Uri.Builder()
                .scheme("content")
                .authority("${context.packageName}.carcover")
                .appendPath("cover")
                .appendPath(size.toString())
                .appendPath(key)
                .build()
    }
}

package app.rouen.android

import android.content.Context
import android.net.Uri
import android.webkit.CookieManager
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import java.io.ByteArrayInputStream
import java.io.File
import java.io.IOException
import java.util.concurrent.atomic.AtomicInteger

/**
 * The page's images from Rouen answered from the phone (dev/design/phone-page.md §3.3, S3; device-cache.md §3.3;
 * 2.0.10-t43). The page asks for its images as before; an image request (one whose Accept names an image: an <img> or
 * a CSS background) to an /api/ address of the page's own is answered from the [CoverCache] when it holds the image,
 * otherwise fetched from Rouen here, through the way in use and with the login ([Api]), kept when Rouen's answer says it
 * may be, and answered. The same on Wi-Fi and on mobile data: an image is fetched once, whichever.
 *
 * Anything else, and an image Rouen does not answer with a 200 (not reached, not logged in, not there), goes on through
 * the page's address as before ([PageRelay]), so nothing here can show less than the page showed without it. Every
 * other /api/ answer is Rouen's, live, each time (§3.4).
 */
object PageImages {
    private const val FETCH_MS = 15_000
    private const val MB = 1L shl 20

    private lateinit var cache: CoverCache
    private lateinit var shared: SharedCovers
    private val fromPhone = AtomicInteger()
    private val fromRouen = AtomicInteger()

    /** Begun once by RouenApp before any activity or service. */
    fun start(c: Context) {
        val a = c.applicationContext
        cache = CoverCache(File(a.cacheDir, "covers"), { (Prefs.choice(a, PhoneChoices.COVER_CACHE_MB) as Int) * MB })
        shared = SharedCovers(cache)
    }

    /** What the cache holds now, in bytes (Settings → Downloads & Offline → Cover cache). */
    fun held(): Long = cache.held()

    /** A smaller room chosen: kept within it at once. */
    fun trim() { cache.trim() }

    /** Clear: every image dropped, to be fetched again as it is shown. */
    fun clear() {
        shared.clear()
        AppLog.line("PAGE", "the cover cache cleared")
    }

    /** The WebView's request for an image under /api/ ([PageFiles.answer] has checked the address), or null to let it go on. */
    fun answer(c: Context, request: WebResourceRequest, path: String): WebResourceResponse? {
        val accept = request.requestHeaders.entries.firstOrNull { it.key.equals("Accept", ignoreCase = true) }?.value ?: return null
        if (!accept.trimStart().startsWith("image/", ignoreCase = true)) return null
        val address = (request.url.encodedPath ?: path) + (request.url.encodedQuery?.let { "?$it" } ?: "")
        val server = Prefs.server(c) ?: return null
        val way = Away.active(c)?.takeIf { it.server == server }
        val base = way?.base ?: Prefs.base(server)
        val api = Api(base, CookieManager.getInstance(), PageRelay.loginBase(base), server)
        val hit = try {
            image(api, address, FETCH_MS, !PageRelay.offline && way?.reach == Way.Reach.YES)
        } catch (_: IOException) { null } ?: return null   // the relay retries as before
        return respond(hit.type, hit.body)
    }

    internal fun cachedCover(api: Api, key: String): ByteArray? {
        if (key.isBlank()) return null
        for (size in listOf(300, 512, 600)) {
            image(api, "/api/image/${Uri.encode(key)}?size=$size", 0, false)?.let { return it.body }
        }
        return null
    }

    fun cover(api: Api, key: String, size: Int, timeout: Int): ByteArray? =
        image(api, "/api/image/${Uri.encode(key)}?size=$size", timeout, true)?.body

    fun thumbnail(file: File, decode: () -> ByteArray?): ByteArray? = shared.thumbnail(file, decode)

    private fun image(api: Api, address: String, timeout: Int, online: Boolean): CoverCache.Hit? {
        val login = api.cookie()
        var fetched = false
        val fetch = {
            fetched = true
            api.image(address, timeout, login)
        }
        val hit = shared.image(api.server, Way.sessionValue(login), address, timeout, if (online) fetch else null)
        if (hit != null) count(if (fetched) fromRouen else fromPhone)
        return hit
    }

    private fun respond(type: String, body: ByteArray) =
        WebResourceResponse(type, null, 200, "OK", mapOf("Cache-Control" to "no-cache"), ByteArrayInputStream(body))

    /** Every 200 images, report how many needed their own download and what the cache holds. */
    private fun count(which: AtomicInteger) {
        which.incrementAndGet()
        val phone = fromPhone.get()
        val rouen = fromRouen.get()
        if ((phone + rouen) % 200 == 0) AppLog.line("PAGE", "images: $phone from the phone, $rouen from Rouen; the cover cache holds ${held() / MB} MB")
    }
}

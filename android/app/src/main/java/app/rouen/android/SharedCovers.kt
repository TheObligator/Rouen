package app.rouen.android

import java.io.File

/** One disk budget and one outstanding fetch per cover, including cold starts from Android Auto. */
internal class SharedCovers(private val cache: CoverCache) {
    private val loads = InFlight<Pair<Long, String>, CoverCache.Hit>()
    @Volatile private var generation = 0L

    @Synchronized fun clear() {
        generation++
        cache.clear()
    }

    fun image(server: String, session: String?, address: String, timeout: Int,
              fetch: (() -> Api.Image?)?): CoverCache.Hit? {
        // The cache hashes the entire key before writing it. No login is stored in a file.
        val key = "remote\u0000$server\u0000${session.orEmpty()}\u0000$address"
        return cached(key, timeout, fetch)
    }

    /** Auto's small JPEG is disposable. The original stays beside its downloaded tracks. */
    fun thumbnail(file: File, decode: () -> ByteArray?): ByteArray? {
        if (!file.isFile) return null
        val key = "auto\u0000${file.path}\u0000${file.lastModified()}:${file.length()}"
        return cached(key, 8000) {
            decode()?.let { Api.Image("image/jpeg", "max-age=31536000, immutable", it) }
        }?.body
    }

    private fun cached(key: String, timeout: Int, fetch: (() -> Api.Image?)?): CoverCache.Hit? {
        val epoch = generation
        if (fetch == null) return cache.get(key)
        return loads.join(epoch to key, timeout) {
            cache.get(key)?.let { return@join it }
            val image = fetch() ?: return@join null
            val type = image.type?.substringBefore(';')?.trim()?.lowercase() ?: return@join null
            if (!type.startsWith("image/") || image.body.isEmpty()) return@join null
            synchronized(this) {
                // Clear may have run while the server was answering.
                if (epoch == generation) cache.put(key, type, image.cacheControl, image.body)
            }
            CoverCache.Hit(type, image.body)
        }
    }
}

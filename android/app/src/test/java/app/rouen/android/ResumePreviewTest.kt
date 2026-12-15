package app.rouen.android

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class ResumePreviewTest {
    private fun reply() = JSONObject("""{"preview":{"offset":1600000000,"zone_or_output_id":"phone",
        "kind":"play_now","preview":true,"now_playing":{"line1":"North","line2":"Band",
        "line3":"Night","seek_position":92,"length":245,"image_key":"art"}}}""")

    @Test fun pausedTimelineKeepsSelection() {
        val p = ResumePreview.read(reply())!!
        assertEquals("North", p.title)
        assertEquals("Band", p.artist)
        assertEquals("Night", p.album)
        assertEquals(92000L, p.positionMs)
        assertEquals(245000L, p.durationMs)
        assertEquals("art", p.cover)
        assertEquals(1600000000, p.request.getInt("offset"))
    }

    @Test fun missingOrUnmarkedSessionIsIgnored() {
        assertNull(ResumePreview.read(null))
        assertNull(ResumePreview.read(JSONObject()))
        val r = reply()
        r.getJSONObject("preview").put("preview",false)
        assertNull(ResumePreview.read(r))
    }
}

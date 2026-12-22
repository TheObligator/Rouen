package app.rouen.android

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class ResumePreviewTest {
    @Test fun lastTrackIsDisplayOnlyAndScopedToServer() {
        val song = LastTrack("North", "Band", "Night", 245000, 92000)
        val cached = song.encode("home")
        assertEquals(song, LastTrack.decode(cached, "home"))
        assertNull(LastTrack.decode(cached, "other"))
        assertNull(LastTrack.decode("broken", "home"))
        assertNull(ResumePreview.read(JSONObject(cached)))
        assertNull(ResumePreview.fromZone(JSONObject(cached)))
    }

    private fun reply() = JSONObject("""{"preview":{"offset":1600000000,"zone_or_output_id":"phone",
        "kind":"play_now","preview":true,"now_playing":{"line1":"North","line2":"Band",
        "line3":"Night","seek_position":92,"length":245,"image_key":"art"}}}""")

    @Test fun onlyFreshMatchingAudioCanStartDuringRefresh() {
        val item = ResumePreview.read(reply())!!
        val song = item.track()
        assertTrue(item.canStartDuringRefresh(song, 1000, 16000))
        assertFalse(item.canStartDuringRefresh(song, null, 16000))
        assertFalse(item.canStartDuringRefresh(song, 1000, 31001))
        assertFalse(item.canStartDuringRefresh(song.copy(position = 0), 1000, 16000))
        assertFalse(item.canStartDuringRefresh(song.copy(title = "West"), 1000, 16000))
    }

    @Test fun fractionalPauseSurvivesBothServerResponses() {
        val data = reply()
        data.getJSONObject("preview").getJSONObject("now_playing").put("seek_position", 92.875)
        assertEquals(92875L, ResumePreview.read(data)!!.positionMs)
        val zone = JSONObject("""{"zone_id":"phone","state":"paused","title":"North","seek":92.875,"length":245}""")
        assertEquals(92875L, ResumePreview.fromZone(zone)!!.positionMs)
    }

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

    @Test fun existingQueueUsesTransportAndKeepsPosition() {
        val zone = JSONObject("""{"zone_id":"phone","state":"paused","title":"North","seek":92,"length":245}""")
        val item = ResumePreview.fromZone(zone)!!
        assertTrue(item.live)
        assertFalse(ResumePreview.read(reply())!!.live)
        assertEquals(92000L, item.positionMs)
        assertNull(ResumePreview.fromZone(zone.put("state", "playing")))
        assertNull(ResumePreview.fromZone(zone.put("state", "stopped").put("title", JSONObject.NULL)))
    }

    @Test fun earlyPlayCanFollowTheNewerHomeQueueButNeverStartsOnBrowseOrAfterCancellation() {
        val old = LastTrack("Last night","Band","Album",123000,10000)
        val data = reply()
        val phone = ResumePreview.read(data)!!
        assertFalse(phone.acceptsPlay(old, 100, 200))
        assertTrue(phone.acceptsPlay(LastTrack("North","Band","Night",245000,92000), 100, 200))
        data.getJSONObject("preview").put("from_home",true)
        val home = ResumePreview.read(data)!!
        assertTrue(home.acceptsPlay(old, 100, 200))
        assertFalse(home.acceptsPlay(old, 100, 0))
        assertFalse(home.acceptsPlay(old, 200, 200))
    }

    @Test fun missingOrUnmarkedSessionIsIgnored() {
        assertNull(ResumePreview.read(null))
        assertNull(ResumePreview.read(JSONObject()))
        val r = reply()
        r.getJSONObject("preview").put("preview",false)
        assertNull(ResumePreview.read(r))
    }
}

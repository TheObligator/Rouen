package app.rouen.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The queue follows the phone (Handover.kt, dev/design/queue-transfer.md §2.5): the rules HomeAway asks by. */
class HandoverTest {

    @Test fun `home is the page's home network, and only a way that reaches Rouen decides anything`() {
        assertEquals(true, Handover.homeOf(Way.Kind.HOME, Way.Reach.YES, true))
        assertEquals(false, Handover.homeOf(Way.Kind.ENGINE, Way.Reach.YES, null))
        assertEquals(false, Handover.homeOf(Way.Kind.DIRECT, Way.Reach.YES, false))
        assertEquals("home's address through a VPN off the server's subnet is away", false, Handover.homeOf(Way.Kind.HOME, Way.Reach.YES, false))
        assertNull("still connecting", Handover.homeOf(Way.Kind.ENGINE, Way.Reach.CONNECTING, null))
        assertNull("not reaching Rouen", Handover.homeOf(Way.Kind.HOME, Way.Reach.NO, true))
    }

    @Test fun `a crossing is a change from the way last decided, and the first of a run is only noted`() {
        assertEquals(Handover.Crossing.LEAVING, Handover.crossing(true, false))
        assertEquals(Handover.Crossing.ARRIVING, Handover.crossing(false, true))
        assertEquals(Handover.Crossing.NONE, Handover.crossing(true, true))
        assertEquals("opened already away", Handover.Crossing.NONE, Handover.crossing(null, false))
        assertEquals(Handover.Crossing.NONE, Handover.crossing(null, true))
        assertEquals("a way that decides nothing", Handover.Crossing.NONE, Handover.crossing(true, null))
    }

    @Test fun `opened at home after a trip - Android closed the app on the way, and the trip it kept still counts`() {
        // The owner's night of 2027-01-01: last seen away at 02:46, started afresh at home at 06:22.
        val away = 1_798_800_000_000L
        val now = away + 216 * 60_000L
        assertTrue(Handover.owed(away, now))
        assertEquals(Handover.Crossing.ARRIVING, Handover.crossing(null, true, owed = true))
        assertEquals("opened away again", Handover.Crossing.NONE, Handover.crossing(null, false, owed = true))
        assertEquals("nothing decided yet", Handover.Crossing.NONE, Handover.crossing(null, null, owed = true))
        assertEquals("asked already in this stay", Handover.Crossing.NONE, Handover.crossing(true, true, owed = true))
    }

    @Test fun `a trip is remembered for a day`() {
        val now = 1_798_800_000_000L
        assertTrue(Handover.owed(now, now))
        assertTrue(Handover.owed(now - Handover.OWED_FOR_MS, now))
        assertFalse("a queue from days ago", Handover.owed(now - Handover.OWED_FOR_MS - 1, now))
        assertFalse("never away, or settled", Handover.owed(0, now))
        assertFalse("a clock that went back", Handover.owed(now + 1_000, now))
    }

    @Test fun `woken by Wi-Fi with the app closed - asks at home, and looks again later anywhere else`() {
        assertEquals(Handover.Wake.ASK, Handover.wake(owed = true, playerRuns = false) { true })
        assertEquals("a cafe's Wi-Fi", Handover.Wake.LATER, Handover.wake(owed = true, playerRuns = false) { false })
        assertEquals("the player sees the phone arrive", Handover.Wake.LATER, Handover.wake(owed = true, playerRuns = true) { throw AssertionError("looked") })
        assertEquals("no trip, or settled", Handover.Wake.END, Handover.wake(owed = false, playerRuns = false) { throw AssertionError("looked") })
    }

    @Test fun `woken again - a quarter of an hour on another Wi-Fi, and up to an hour when home doesn't answer`() {
        assertEquals(listOf(15L, 15L, 30L, 60L, 60L), listOf(0, 1, 2, 3, 90).map { Handover.wifiAgainMs(it) / 60_000 })
    }

    @Test fun `only an answer about the queue settles a trip - not a login still to come, nor no answer`() {
        assertTrue(Handover.settles(200))
        assertTrue("the home zone is playing", Handover.settles(409))
        assertTrue(Handover.settles(400))
        assertFalse("not logged in yet", Handover.settles(401))
        assertFalse("the phone's zone not in Roon yet", Handover.settles(503))
        assertFalse(Handover.settles(null))
    }

    @Test fun `leaving takes the queue only when the phone was at home in the last 10 minutes`() {
        val now = 50_000_000L
        assertTrue(Handover.leaving(now - 60_000, now))
        assertTrue(Handover.leaving(now - Handover.HOME_WITHIN_MS, now))
        assertFalse("asleep at home overnight", Handover.leaving(now - Handover.HOME_WITHIN_MS - 1, now))
        assertFalse("never at home this run", Handover.leaving(0, now))
        assertFalse("a clock that went back", Handover.leaving(now + 1_000, now))
    }

    @Test fun `an answer - 2xx done, 4xx the answer, none or 5xx asked again, for 2 minutes leaving and 30 s home`() {
        assertEquals(Handover.Next.DONE, Handover.next(200))
        assertEquals(Handover.Next.STOP, Handover.next(409))
        assertEquals(Handover.Next.STOP, Handover.next(400))
        assertEquals("the phone's zone not in Roon yet", Handover.Next.AGAIN, Handover.next(503))
        assertEquals(Handover.Next.AGAIN, Handover.next(null))
        assertEquals(120_000L, Handover.LEAVE_TRIES * Handover.AGAIN_MS)
        assertEquals(30_000L, Handover.ARRIVE_TRIES * Handover.AGAIN_MS)
    }

    @Test fun `what is said - the toast for a home zone playing, and each outcome for the log`() {
        assertEquals("Lounge is playing, so your queue stayed on the phone.", Handover.stayed("Lounge is playing"))
        assertEquals("Lounge is playing, so your queue stayed on the phone.", Handover.stayed("Lounge is playing."))
        assertEquals("The home zone is playing, so your queue stayed on the phone.", Handover.stayed(" "))
        assertEquals("away: Lounge's queue is on this phone, paused", Handover.said(true, true, "Lounge", ""))
        assertEquals("home: this phone's queue is on Kitchen, paused", Handover.said(false, true, "Kitchen", ""))
        assertEquals("away: no zone's queue taken: Transfer Queue is off", Handover.said(true, false, "", "Transfer Queue is off"))
        assertEquals("home: the phone's queue stays on it: the server said nothing to move", Handover.said(false, false, "", ""))
        assertEquals("home: the phone's queue waits for the home zone to be back in Roon", Handover.said(false, false, "", "waiting for the default home zone", pending = true))
    }
}

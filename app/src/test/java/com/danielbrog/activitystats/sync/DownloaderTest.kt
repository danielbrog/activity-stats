package com.danielbrog.activitystats.sync

import com.danielbrog.activitystats.data.ActivityEntity
import com.danielbrog.activitystats.data.SyncState
import com.danielbrog.activitystats.location.FixStatus
import com.danielbrog.activitystats.location.GpsData
import java.io.IOException
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class DownloaderTest {

    private val user = "user-1"
    private val track = listOf(
        GpsData(1, 1_000L, 43.65, -79.38, 5f, 5f, FixStatus.Kept),
        GpsData(2, 2_000L, 43.66, -79.38, 5f, 5f, FixStatus.Kept, stretch = 1),
    )

    /** "Now", on the same clock as syncedAt. Rides below are synced a little before it. */
    private var clock = 10_000_000L

    private fun cloud(
        id: String,
        syncedAt: Long,
        updatedAt: Long = syncedAt,
        deletedAt: Long? = null,
        title: String = "Ride $id",
    ) = CloudRide(
        id = id, type = "ride", startedAt = 1_000L, endedAt = 2_000L, distanceMeters = 100.0,
        movingTimeMs = 1_000L, elapsedTimeMs = 1_000L, avgSpeedMps = 5.0, maxSpeedMps = 6.0,
        title = title, updatedAt = updatedAt, deletedAt = deletedAt, syncedAt = syncedAt,
    )

    /** An in-memory database with the same rules as the real queries. */
    private class FakeStore(rides: List<ActivityEntity> = emptyList()) : DownloadStore {
        val rides = rides.associateBy { it.id }.toMutableMap()
        val points = mutableMapOf<String, List<GpsData>>()

        override suspend fun getActivity(id: String) = rides[id]

        override suspend fun saveDownloadedRide(ride: ActivityEntity, fixes: List<GpsData>) {
            check(ride.id !in rides) { "saved twice" }
            rides[ride.id] = ride
            points[ride.id] = fixes
        }

        override suspend fun applyCloudCopy(id: String, cloud: CloudCopy): Boolean {
            val current = rides.getValue(id)
            if (current.updatedAt >= cloud.updatedAt) return false
            rides[id] = current.copy(
                title = cloud.title,
                deletedAt = cloud.deletedAt,
                updatedAt = cloud.updatedAt,
                syncState = SyncState.SYNCED,
            )
            return true
        }
    }

    private class FakeCursor(var saved: Pair<String, Long>? = null) : SyncCursor {
        val history = mutableListOf<Long>()
        override suspend fun get(userId: String) = saved?.takeIf { it.first == userId }?.second ?: 0L
        override suspend fun set(userId: String, syncedAt: Long) {
            saved = userId to syncedAt
            history += syncedAt
        }
    }

    /**
     * A server listing [pages] of rides, each page's cursor being its index, filtered by `since`
     * the way the real query is (syncedAt > since). Records every listing asked for.
     */
    private class FakeApi(val pages: List<List<CloudRide>>) : SyncApi {
        /** Rides listed as unreadable (null), and tracks answered with this error code. */
        val unreadable = mutableSetOf<String>()
        val trackErrors = mutableMapOf<String, Int>()

        val listings = mutableListOf<Pair<Long, String?>>()
        val missingTracks = mutableSetOf<String>()
        val brokenTracks = mutableSetOf<String>()
        val refusedTracks = mutableSetOf<String>()

        /** After this many more downloads, the day's limit is reached. */
        var downloadsLeft = Int.MAX_VALUE
        val downloads = mutableListOf<String>()
        var failListingAt: Int? = null

        override suspend fun listActivities(since: Long, page: String?): CloudPage {
            listings += since to page
            val index = page?.toInt() ?: 0
            if (failListingAt == index) throw IOException("offline")
            val next = if (index + 1 < pages.size) "${index + 1}" else null
            val items = pages[index].filter { it.syncedAt > since }
            return CloudPage(items.map { ride -> ride.takeIf { it.id !in unreadable } }, next)
        }

        override suspend fun downloadTrack(id: String): ByteArray? {
            if (id in missingTracks) return null
            trackErrors[id]?.let { throw retryFor(it) }
            if (downloadsLeft-- <= 0) throw DownloadLimitReachedException(resetsAt = LIMIT_RESETS_AT)
            downloads += id
            if (id in refusedTracks) throw RejectedException(413)
            return if (id in brokenTracks) {
                "not gzip".toByteArray()
            } else {
                TrackFile.encode(
                    listOf(
                        GpsData(1, 1_000L, 43.65, -79.38, 5f, 5f, FixStatus.Kept),
                        GpsData(2, 2_000L, 43.66, -79.38, 5f, 5f, FixStatus.Kept, stretch = 1),
                    ),
                )
            }
        }

        override suspend fun putActivity(id: String, summary: RideSummary) = error("not used by the download")
        override suspend fun uploadTrack(id: String, bytes: ByteArray) = error("not used by the download")
    }

    private fun downloader(store: DownloadStore, api: FakeApi, cursor: FakeCursor) =
        Downloader(store, api, cursor, now = { clock })

    private fun run(store: FakeStore, api: FakeApi, cursor: FakeCursor, stillSignedIn: () -> Boolean = { true }) =
        runBlocking { downloader(store, api, cursor).downloadChanges(user, stillSignedIn) }

    @Test
    fun aFreshPhoneGetsEveryRideWithItsTrack() {
        val store = FakeStore()
        val api = FakeApi(listOf(listOf(cloud("a", 10), cloud("b", 20)), listOf(cloud("c", 30))))
        val cursor = FakeCursor()
        val report = run(store, api, cursor)

        assertEquals(3, report.downloaded)
        assertEquals(setOf("a", "b", "c"), store.rides.keys)
        assertEquals(track, store.points.getValue("a"))
        val saved = store.rides.getValue("a")
        assertEquals(user, saved.userId)
        assertEquals(SyncState.SYNCED, saved.syncState)
        assertTrue(saved.trackUploaded)
        assertEquals(user to 30L, cursor.saved)
    }

    @Test
    fun eachRunReadsBackOverTheOverlapAndKeepsSinceAcrossPages() {
        val saved = 1_000_000L
        val api = FakeApi(listOf(listOf(cloud("a", saved + 10)), listOf(cloud("b", saved + 20))))
        run(FakeStore(), api, FakeCursor(user to saved))
        val since = saved - Downloader.OVERLAP_MS
        assertEquals(listOf(since to null, since to "1"), api.listings)
    }

    @Test
    fun aRideListedLateBehindTheCursorIsStillFound() {
        // The cloud's index showed b before a, though a was saved first: the cursor already
        // passed a when it appeared.
        val store = FakeStore()
        val cursor = FakeCursor()
        run(store, FakeApi(listOf(listOf(cloud("b", 2_000)))), cursor)
        run(store, FakeApi(listOf(listOf(cloud("a", 1_000), cloud("b", 2_000)))), cursor)
        assertEquals(setOf("a", "b"), store.rides.keys)
    }

    @Test
    fun aSkippedRideSharingATimeWithASavedOneIsStillFetched() {
        // a and b were saved in the same millisecond; the first run gets a and skips b, so the
        // cursor already sits at b's time.
        val store = FakeStore()
        val cursor = FakeCursor()
        val api = FakeApi(listOf(listOf(cloud("a", clock - 1_000), cloud("b", clock - 1_000)))).apply {
            missingTracks += "b"
        }
        assertEquals(listOf("b"), run(store, api, cursor).tryAgain)
        api.missingTracks.clear()
        run(store, api, cursor)
        assertEquals(setOf("a", "b"), store.rides.keys)
    }

    @Test
    fun theCursorNeverMovesBack() {
        val saved = 1_000_000L
        val cursor = FakeCursor(user to saved)
        // The overlap brings back a ride older than the cursor.
        run(FakeStore(), FakeApi(listOf(listOf(cloud("old", saved - 60_000)))), cursor)
        assertEquals(user to saved, cursor.saved)
        assertTrue(cursor.history.isEmpty())
    }

    @Test
    fun aNetworkFailureKeepsTheProgressMadeSoFar() {
        val store = FakeStore()
        val api = FakeApi(listOf(listOf(cloud("a", 10), cloud("b", 20)), listOf(cloud("c", 30)))).apply {
            failListingAt = 1
        }
        val cursor = FakeCursor()
        try {
            run(store, api, cursor)
            fail("Expected the failure to reach the worker, so it retries")
        } catch (_: IOException) {
        }
        assertEquals(setOf("a", "b"), store.rides.keys)
        assertEquals(user to 20L, cursor.saved)
    }

    @Test
    fun aRecentlyMissingTrackIsTriedAgainAndTheRestStillCome() {
        val store = FakeStore()
        val api = FakeApi(
            listOf(listOf(cloud("a", clock - 3_000), cloud("b", clock - 2_000), cloud("c", clock - 1_000))),
        )
            .apply { missingTracks += "b" }
        val cursor = FakeCursor()
        val report = run(store, api, cursor)
        // b is never saved without its points, and the next run tries it again.
        assertEquals(listOf("b"), report.tryAgain)
        assertTrue(report.skipped.isEmpty())
        assertEquals(setOf("a", "c"), store.rides.keys)
        assertEquals(user to clock - 3_000, cursor.saved)
    }

    @Test
    fun aServerErrorOnOneTrackHoldsTheCursorAndTheRestStillCome() {
        // An hour apart, so only the held cursor, not the overlap, can bring b back.
        val hour = 3_600_000L
        val pages = listOf(listOf(cloud("a", hour), cloud("b", 2 * hour)), listOf(cloud("c", 3 * hour)))
        val store = FakeStore()
        val api = FakeApi(pages).apply { trackErrors["b"] = 500 }
        val cursor = FakeCursor()
        val report = run(store, api, cursor)
        assertEquals(listOf("b"), report.tryAgain)
        assertEquals(2, report.downloaded)
        assertEquals(setOf("a", "c"), store.rides.keys)
        assertEquals(user to hour, cursor.saved)

        api.trackErrors.clear()
        val next = run(store, api, cursor)
        assertEquals(1, next.downloaded) // only b: c is already here
        assertEquals(setOf("a", "b", "c"), store.rides.keys)
        assertEquals(user to 3 * hour, cursor.saved)
    }

    @Test
    fun aFailingRideInTheOverlapLeavesTheCursorWhereItWas() {
        val saved = 1_000_000L
        val api = FakeApi(listOf(listOf(cloud("late", saved - 60_000), cloud("new", saved + 60_000))))
            .apply { trackErrors["late"] = 500 }
        val cursor = FakeCursor(user to saved)
        val store = FakeStore()
        run(store, api, cursor)
        assertEquals(setOf("new"), store.rides.keys)
        assertTrue(cursor.history.isEmpty())
    }

    @Test
    fun aSlowDownOrRefusedSignInOnATrackStopsTheDownload() {
        for (code in listOf(401, 403, 429)) {
            val store = FakeStore()
            val api = FakeApi(listOf(listOf(cloud("a", 10), cloud("b", 20)))).apply { trackErrors["a"] = code }
            assertThrows("$code", IOException::class.java) { run(store, api, FakeCursor()) }
            assertTrue("$code", store.rides.isEmpty())
        }
    }

    @Test
    fun serverErrorsInARowStopTheRideDownload() {
        val max = ServerErrorStreak.MAX_IN_A_ROW
        val rides = (1..max + 2).map { cloud("$it", it * 10L) }
        val api = FakeApi(listOf(rides)).apply { rides.forEach { trackErrors[it.id] = 503 } }
        val cursor = FakeCursor()
        val report = run(FakeStore(), api, cursor)
        assertEquals(max, report.tryAgain.size)
        // Not "more": that would queue the next run straight away, again and again.
        assertFalse(report.more)
        assertNull(cursor.saved)
    }

    @Test
    fun anUnreadableRideIsPassedOverAndReadAgain() {
        val hour = 3_600_000L
        val pages = listOf(listOf(cloud("a", hour)), listOf(cloud("odd", 2 * hour), cloud("c", 3 * hour)))
        val store = FakeStore()
        val api = FakeApi(pages).apply { unreadable += "odd" }
        val cursor = FakeCursor()
        val report = run(store, api, cursor)
        assertEquals(1, report.unreadable)
        assertTrue(report.tryAgain.isEmpty()) // it won't change in minutes
        assertEquals(setOf("a", "c"), store.rides.keys)
        assertEquals(user to hour, cursor.saved)

        // An updated app can read it.
        api.unreadable.clear()
        run(store, api, cursor)
        assertEquals(setOf("a", "odd", "c"), store.rides.keys)
        assertEquals(user to 3 * hour, cursor.saved)
    }

    @Test
    fun aTrackMissingForOverAnHourIsSkippedSoItCantBlockTheRest() {
        val store = FakeStore()
        val old = clock - Downloader.MISSING_TRACK_GIVE_UP_MS - 1
        val api = FakeApi(listOf(listOf(cloud("lost", old), cloud("next", old + 1)))).apply { missingTracks += "lost" }
        val report = run(store, api, FakeCursor())
        assertEquals(listOf("lost"), report.skipped)
        assertEquals(setOf("next"), store.rides.keys)
    }

    @Test
    fun aTrackThatCantBeHadSkipsJustThatRide() {
        val store = FakeStore()
        val api = FakeApi(
            listOf(listOf(cloud("broken", 10), cloud("refused", 20), cloud("fine", 30))),
        ).apply {
            brokenTracks += "broken"
            refusedTracks += "refused"
        }
        val report = run(store, api, FakeCursor())
        assertEquals(listOf("broken", "refused"), report.skipped)
        assertEquals(setOf("fine"), store.rides.keys)
    }

    @Test
    fun theDailyDownloadLimitStopsBeforeTheRideItRefusedAndSaysWhenItResets() {
        val store = FakeStore()
        val api = FakeApi(listOf(listOf(cloud("a", 10), cloud("b", 20), cloud("c", 30)))).apply { downloadsLeft = 1 }
        val cursor = FakeCursor()
        val report = run(store, api, cursor)

        assertEquals(Downloader.Report(1, 0, emptyList(), limitResetsAt = LIMIT_RESETS_AT), report)
        assertEquals(setOf("a"), store.rides.keys)
        // Not past b: the first run after the reset fetches it, and c after it.
        assertEquals(user to 10L, cursor.saved)
        assertEquals(listOf("a"), api.downloads)

        api.downloadsLeft = Int.MAX_VALUE
        val next = run(store, api, cursor)
        assertNull(next.limitResetsAt)
        assertEquals(setOf("a", "b", "c"), store.rides.keys)
        assertEquals(user to 30L, cursor.saved)
    }

    @Test
    fun aRenameBeforeTheRideTheLimitStoppedAtStillComesDown() {
        // A rename needs no download, so the limit doesn't hold it back.
        val phone = ActivityEntity(
            id = "mine",
            userId = user,
            startedAt = 1_000L,
            endedAt = 2_000L,
            title = "Old",
            updatedAt = 5L,
            syncState = SyncState.SYNCED,
            trackUploaded = true,
        )
        val store = FakeStore(listOf(phone))
        val api = FakeApi(listOf(listOf(cloud("mine", 10, updatedAt = 8, title = "Renamed"), cloud("new", 20))))
            .apply { downloadsLeft = 0 }
        val report = run(store, api, FakeCursor())
        assertEquals(1, report.updated)
        assertEquals("Renamed", store.rides.getValue("mine").title)
        assertEquals(LIMIT_RESETS_AT, report.limitResetsAt)
        assertFalse("new" in store.rides)
    }

    @Test
    fun aRunStopsAtItsDeadlineAndSaysThereIsMore() {
        val store = FakeStore()
        val cursor = FakeCursor()
        val api = FakeApi(listOf(listOf(cloud("a", 10), cloud("b", 20))))
        val report = runBlocking {
            // The clock passes the deadline once a has been saved.
            downloader(
                object : DownloadStore by store {
                    override suspend fun saveDownloadedRide(ride: ActivityEntity, fixes: List<GpsData>) {
                        store.saveDownloadedRide(ride, fixes)
                        clock += 1_000
                    }
                },
                api,
                cursor,
            ).downloadChanges(user, deadline = clock + 500)
        }
        assertTrue(report.more)
        assertEquals(setOf("a"), store.rides.keys)
        assertEquals(user to 10L, cursor.saved)
    }

    @Test
    fun deletedRidesThisPhoneNeverHadAreSkipped() {
        val store = FakeStore()
        run(store, FakeApi(listOf(listOf(cloud("gone", 10, deletedAt = 9)))), FakeCursor())
        assertTrue(store.rides.isEmpty())
    }

    @Test
    fun newerRenamesAndDeletesReachRidesThisPhoneHas() {
        val phone = ActivityEntity(
            id = "a",
            userId = user,
            startedAt = 1_000L,
            endedAt = 2_000L,
            title = "Old",
            updatedAt = 5L,
            syncState = SyncState.SYNCED,
            trackUploaded = true,
        )
        val store = FakeStore(listOf(phone, phone.copy(id = "b")))
        val report = run(
            store,
            FakeApi(
                listOf(
                    listOf(
                        cloud("a", 10, updatedAt = 8, title = "Renamed elsewhere"),
                        cloud("b", 11, updatedAt = 8, deletedAt = 8),
                    ),
                ),
            ),
            FakeCursor(),
        )

        assertEquals(2, report.updated)
        assertEquals("Renamed elsewhere", store.rides.getValue("a").title)
        assertEquals(8L, store.rides.getValue("b").deletedAt)
        // Nothing downloaded: the points this phone has stay as they are.
        assertTrue(store.points.isEmpty())
    }

    @Test
    fun thisPhonesOwnUploadsComingBackChangeNothing() {
        val phone = ActivityEntity(
            id = "a",
            userId = user,
            startedAt = 1_000L,
            endedAt = 2_000L,
            title = "Mine",
            updatedAt = 8L,
            syncState = SyncState.SYNCED,
            trackUploaded = true,
        )
        val store = FakeStore(listOf(phone))
        val report = run(store, FakeApi(listOf(listOf(cloud("a", 10, updatedAt = 8, title = "Mine")))), FakeCursor())
        assertEquals(Downloader.Report(0, 0, emptyList()), report)
        assertFalse(report.more)
        assertEquals(phone, store.rides.getValue("a"))
    }

    @Test
    fun anotherAccountStartsFromTheBeginning() {
        val api = FakeApi(listOf(listOf(cloud("a", 10))))
        run(FakeStore(), api, FakeCursor("someone-else" to 999_999_999L))
        assertEquals(0L, api.listings.single().first)
    }

    @Test
    fun signingOutPartWayStops() {
        val store = FakeStore()
        var signedIn = true
        val api = FakeApi(listOf(listOf(cloud("a", 10), cloud("b", 20))))
        runBlocking {
            downloader(
                object : DownloadStore by store {
                    override suspend fun saveDownloadedRide(ride: ActivityEntity, fixes: List<GpsData>) {
                        store.saveDownloadedRide(ride, fixes)
                        signedIn = false
                    }
                },
                api,
                FakeCursor(),
            ).downloadChanges(user, { signedIn })
        }
        assertEquals(setOf("a"), store.rides.keys)
        assertNull(store.rides["b"])
    }

    private companion object {
        const val LIMIT_RESETS_AT = 1_795_651_200_000L
    }
}

package com.danielbrog.activitystats.data

import androidx.room.Room
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.danielbrog.activitystats.location.FixStatus
import com.danielbrog.activitystats.location.GpsData
import com.danielbrog.activitystats.location.restoreRecording
import com.danielbrog.activitystats.stats.ActivityStats
import com.danielbrog.activitystats.sync.CloudCopy
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

/** Runs on a device or emulator against a throwaway in-memory database. */
@RunWith(AndroidJUnit4::class)
class ActivityRepositoryTest {

    private lateinit var db: AppDatabase
    private lateinit var repo: ActivityRepository

    private val start = 1_793_000_000_000L
    private val metresPerDegreeLatitude = 111_195.0

    private fun fix(seq: Int, northMeters: Double, status: FixStatus = FixStatus.Kept) = GpsData(
        seq = seq,
        timeMillis = start + seq * 1_000L,
        latitude = 43.65 + northMeters / metresPerDegreeLatitude,
        longitude = -79.38,
        accuracyMeters = 5f,
        speedMps = 3f,
        status = status,
        altitudeMeters = 90.0,
    )

    @Before
    fun setUp() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        db = Room.inMemoryDatabaseBuilder(context, AppDatabase::class.java).build()
        repo = ActivityRepository(db)
    }

    @After
    fun tearDown() {
        db.close()
    }

    @Test
    fun savesARideWithItsPointsInOrder() = runBlocking {
        repo.startActivity("ride-1", start)
        repo.savePoints("ride-1", (11..20).map { fix(it, it * 3.0) }, ActivityStats(), start + 20_000)
        repo.savePoints("ride-1", (1..10).map { fix(it, it * 3.0) }, ActivityStats(), start + 21_000)

        val saved = repo.getActivity("ride-1")
        assertNotNull(saved)
        assertEquals("ride", saved!!.type)
        assertEquals(SyncState.LOCAL_ONLY, saved.syncState)
        assertNull(saved.endedAt)

        val points = repo.pointsFor("ride-1")
        assertEquals((1..20).toList(), points.map { it.seq })
        assertEquals(90.0, points.first().altitudeMeters!!, 0.0)
    }

    @Test
    fun repeatedBatchDoesNotDuplicatePoints() = runBlocking {
        repo.startActivity("ride-1", start)
        val batch = (1..5).map { fix(it, it * 3.0) }
        repo.savePoints("ride-1", batch, ActivityStats(), start + 5_000)
        repo.savePoints("ride-1", batch, ActivityStats(), start + 6_000)
        assertEquals(5, repo.pointsFor("ride-1").size)
    }

    @Test
    fun finishingSetsEndTimeAndStats() = runBlocking {
        repo.startActivity("ride-1", start)
        val stats = ActivityStats(
            distanceMeters = 1_234.0,
            elapsedMs = 600_000,
            movingMs = 540_000,
            avgSpeedMps = 2.3,
            maxSpeedMps = 4.1,
        )
        repo.finishActivity("ride-1", start + 600_000, stats)

        val saved = repo.getActivity("ride-1")!!
        assertEquals(start + 600_000, saved.endedAt)
        assertEquals(start + 600_000, saved.updatedAt)
        assertEquals(1_234.0, saved.distanceMeters, 0.0)
        assertEquals(540_000L, saved.movingTimeMs)
        assertEquals(1, repo.savedCount.first())
        assertEquals("ride-1", repo.latestSaved.first()?.id)
    }

    @Test
    fun finishingWithANameSavesThatName() = runBlocking {
        repo.startActivity("named", start)
        repo.finishActivity("named", start + 600_000, ActivityStats(), title = "Lakeshore loop")
        val saved = repo.getActivity("named")!!
        assertEquals("Lakeshore loop", saved.title)
        // Saved in the same step as the end time, as an edit just after it.
        assertEquals(start + 600_000, saved.endedAt)
        assertEquals(start + 600_001, saved.updatedAt)
    }

    @Test
    fun finishingWithoutANameKeepsTheDefault() = runBlocking {
        repo.startActivity("unnamed", start)
        val default = repo.getActivity("unnamed")!!.title
        repo.finishActivity("unnamed", start + 600_000, ActivityStats(), title = null)
        assertEquals(default, repo.getActivity("unnamed")!!.title)
    }

    @Test
    fun historyListsFinishedRidesNewestFirst() = runBlocking {
        repo.startActivity("older", start)
        repo.finishActivity("older", start + 60_000, ActivityStats())
        repo.startActivity("newer", start + 3_600_000)
        repo.finishActivity("newer", start + 3_660_000, ActivityStats())
        // Still recording: not in history.
        repo.startActivity("open", start + 7_200_000)
        // Soft-deleted: not in history.
        db.activityDao().insertActivity(
            ActivityEntity(
                id = "deleted",
                startedAt = start + 1_800_000,
                endedAt = start + 1_860_000,
                title = "Gone",
                updatedAt = start,
                deletedAt = start + 2_000_000,
            ),
        )

        assertEquals(listOf("newer", "older"), repo.finishedActivities.first().map { it.id })
    }

    @Test
    fun renameChangesTitleAndUpdatedAt() = runBlocking {
        repo.startActivity("ride-1", start)
        repo.finishActivity("ride-1", start + 60_000, ActivityStats())

        repo.rename("ride-1", "Lakeshore loop", nowMillis = start + 120_000)

        val saved = repo.getActivity("ride-1")!!
        assertEquals("Lakeshore loop", saved.title)
        assertEquals(start + 120_000, saved.updatedAt)
        assertEquals(SyncState.LOCAL_ONLY, saved.syncState)
    }

    @Test
    fun deleteHidesTheRideAndUndoBringsItBack() = runBlocking {
        repo.startActivity("ride-1", start)
        repo.finishActivity("ride-1", start + 60_000, ActivityStats())

        repo.delete("ride-1", nowMillis = start + 120_000)
        assertTrue(repo.finishedActivities.first().isEmpty())
        assertNull(repo.latestSaved.first())
        assertEquals(0, repo.savedCount.first())
        assertEquals(start + 120_000, repo.getActivity("ride-1")!!.deletedAt)

        repo.restore("ride-1", nowMillis = start + 130_000)
        assertEquals(listOf("ride-1"), repo.finishedActivities.first().map { it.id })
        assertEquals(1, repo.savedCount.first())
        val restored = repo.getActivity("ride-1")!!
        assertNull(restored.deletedAt)
        assertEquals(start + 130_000, restored.updatedAt)
    }

    @Test
    fun editingASyncedRideMarksItPending() = runBlocking {
        db.activityDao().insertActivity(
            ActivityEntity(
                id = "synced",
                startedAt = start,
                endedAt = start + 60_000,
                title = "Ride",
                updatedAt = start,
                syncState = SyncState.SYNCED,
            ),
        )
        repo.rename("synced", "Renamed", nowMillis = start + 1)
        assertEquals(SyncState.PENDING, repo.getActivity("synced")!!.syncState)
    }

    @Test
    fun anEditIsNewerThanTheLastOneEvenIfTheClockWentBack() = runBlocking {
        val ahead = start + 3 * 86_400_000L
        listOf("renamed", "deleted", "restored").forEach { insertFinished(it, SyncState.SYNCED, updatedAt = ahead) }

        repo.rename("renamed", "New name", nowMillis = start)
        repo.delete("deleted", nowMillis = start)
        repo.delete("restored", nowMillis = start)
        repo.restore("restored", nowMillis = start)

        assertEquals(ahead + 1, repo.getActivity("renamed")!!.updatedAt)
        assertEquals(ahead + 1, repo.getActivity("deleted")!!.updatedAt)
        assertEquals(start, repo.getActivity("deleted")!!.deletedAt) // when the rider deleted it
        assertEquals(ahead + 2, repo.getActivity("restored")!!.updatedAt)
        assertNull(repo.getActivity("restored")!!.deletedAt)
        // The cloud's copy from before the edit no longer wins.
        assertFalse(repo.applyCloudCopy("deleted", CloudCopy("Ride", updatedAt = ahead)))
    }

    @Test
    fun aSyncedRideTakesTheTimeTheServerStored() = runBlocking {
        val ahead = start + 3 * 86_400_000L
        insertFinished("live", SyncState.PENDING, updatedAt = ahead)
        insertFinished("deleted", SyncState.PENDING, updatedAt = ahead, deletedAt = ahead)
        insertFinished("deleted-before", SyncState.PENDING, updatedAt = ahead, deletedAt = start - 5)
        insertFinished("edited", SyncState.PENDING, updatedAt = ahead + 1) // edited after that copy was sent
        listOf("live", "deleted", "deleted-before", "edited").forEach {
            repo.markSynced(it, sentUpdatedAt = ahead, storedUpdatedAt = start)
        }

        val live = repo.getActivity("live")!!
        assertEquals(start, live.updatedAt)
        assertNull(live.deletedAt)
        assertEquals(SyncState.SYNCED, live.syncState)
        assertEquals(start, repo.getActivity("deleted")!!.deletedAt)
        assertEquals(start - 5, repo.getActivity("deleted-before")!!.deletedAt)
        assertEquals(ahead + 1, repo.getActivity("edited")!!.updatedAt)
        assertEquals(SyncState.PENDING, repo.getActivity("edited")!!.syncState)
    }

    private suspend fun insertFinished(
        id: String,
        syncState: SyncState,
        userId: String? = "me",
        elevation: Double? = 10.0,
        updatedAt: Long = start,
        deletedAt: Long? = null,
    ) = db.activityDao().insertActivity(
        ActivityEntity(
            id = id,
            userId = userId,
            startedAt = start,
            endedAt = start + 60_000,
            title = "Ride",
            updatedAt = updatedAt,
            deletedAt = deletedAt,
            syncState = syncState,
            elevationGainMeters = elevation,
        ),
    )

    @Test
    fun editingAFailedRideMarksItPending() = runBlocking {
        insertFinished("renamed", SyncState.FAILED)
        insertFinished("deleted", SyncState.FAILED)
        insertFinished("restored", SyncState.FAILED)
        repo.rename("renamed", "Shorter", nowMillis = start + 1)
        repo.delete("deleted", nowMillis = start + 1)
        repo.restore("restored", nowMillis = start + 1)
        listOf("renamed", "deleted", "restored").forEach {
            assertEquals(it, SyncState.PENDING, repo.getActivity(it)!!.syncState)
        }
    }

    @Test
    fun onlyTheWaitingCopyThatWasSentIsMarkedFailed() = runBlocking {
        insertFinished("sent", SyncState.PENDING)
        insertFinished("edited", SyncState.PENDING)
        insertFinished("synced", SyncState.SYNCED)
        repo.markFailed("sent", sentUpdatedAt = start)
        repo.markFailed("edited", sentUpdatedAt = start - 1) // edited after that copy was sent
        repo.markFailed("synced", sentUpdatedAt = start)
        assertEquals(SyncState.FAILED, repo.getActivity("sent")!!.syncState)
        assertEquals(SyncState.PENDING, repo.getActivity("edited")!!.syncState)
        assertEquals(SyncState.SYNCED, repo.getActivity("synced")!!.syncState)
    }

    @Test
    fun retryFailedOnlyTouchesThatUser() = runBlocking {
        insertFinished("mine", SyncState.FAILED, userId = "me")
        insertFinished("theirs", SyncState.FAILED, userId = "someone-else")
        repo.retryFailed("me")
        assertEquals(SyncState.PENDING, repo.getActivity("mine")!!.syncState)
        assertEquals(SyncState.FAILED, repo.getActivity("theirs")!!.syncState)
    }

    @Test
    fun theCountsMatchWhatTheNextSyncSends() = runBlocking {
        insertFinished("waiting", SyncState.PENDING)
        insertFinished("no-climbing-yet", SyncState.PENDING, elevation = null)
        insertFinished("refused", SyncState.FAILED)
        insertFinished("other-user", SyncState.PENDING, userId = "someone-else")
        repo.startActivity("recording", start) // owned by nobody here, and unfinished
        assertEquals(1, repo.waitingCount("me").first())
        assertEquals(repo.pendingUploads("me").size, repo.waitingCount("me").first())
        assertEquals(1, repo.failedCount("me").first())
    }

    /** 31 fixes 3 m and 1 s apart, then an inaccurate one far away. */
    private suspend fun recordCutOffRide(id: String) {
        repo.startActivity(id, start)
        repo.savePoints(
            id,
            (1..31).map { fix(it, it * 3.0) } + fix(32, 500.0, FixStatus.DroppedAccuracy),
            ActivityStats(distanceMeters = 90.0),
            start + 32_000,
        )
    }

    @Test
    fun aCutOffRideWaitsUnfinished() = runBlocking {
        recordCutOffRide("cut-off")
        // A ride started after the app opened must be left alone.
        repo.startActivity("in-progress", start + 100_000)

        val found = repo.findCutOffRide(startedBefore = start + 50_000)!!

        assertEquals("cut-off", found.id)
        assertEquals(start + 31_000, found.cutOffAtMillis)
        assertEquals(90.0, found.distanceMeters, 0.0)
        assertNull(repo.getActivity("cut-off")!!.endedAt)
        assertNull(repo.getActivity("in-progress")!!.endedAt)
        assertEquals(0, repo.savedCount.first())
        repo.claimUnowned("me")
        assertTrue(repo.pendingUploads("me").isEmpty())
    }

    @Test
    fun onlyTheNewestCutOffRideWaits() = runBlocking {
        recordCutOffRide("older")
        repo.startActivity("newer", start + 40_000)

        // With no fixes, it was cut off at its start.
        val found = repo.findCutOffRide(startedBefore = start + 50_000)!!
        assertEquals("newer", found.id)
        assertEquals(start + 40_000, found.cutOffAtMillis)
        assertEquals(start + 31_000, repo.getActivity("older")!!.endedAt)
    }

    @Test
    fun finishingACutOffRideEndsItAtTheCutOff() = runBlocking {
        recordCutOffRide("cut-off")
        repo.finishCutOffRide("cut-off", "Lakeshore loop")

        val saved = repo.getActivity("cut-off")!!
        assertEquals("Lakeshore loop", saved.title)
        assertEquals(start + 31_000, saved.endedAt)
        assertEquals(31_000L, saved.elapsedTimeMs)
        // 30 legs of 3 m between kept fixes; the inaccurate fix adds nothing.
        assertEquals(90.0, saved.distanceMeters, 1.0)
        assertEquals(30_000L, saved.movingTimeMs)

        // Already finished: a second Finish changes nothing.
        repo.finishCutOffRide("cut-off", "Other name")
        assertEquals("Lakeshore loop", repo.getActivity("cut-off")!!.title)
        assertNull(repo.unfinishedRide("cut-off"))
    }

    @Test
    fun aContinuedRideKeepsItsEarlierPoints() = runBlocking {
        recordCutOffRide("cut-off")
        val (ride, points) = repo.unfinishedRide("cut-off")!!
        val restored = restoreRecording(ride.startedAt, points, nowMillis = start + 600_000, maxFixes = 1_000)

        val next = fix(restored.lastSeq + 1, 900.0).copy(stretch = restored.nextStretch)
        repo.savePoints("cut-off", listOf(next), ActivityStats(), start + 601_000)

        val saved = repo.pointsFor("cut-off")
        assertEquals((1..33).toList(), saved.map { it.seq })
        assertEquals(listOf(0, 1), saved.map { it.stretch }.distinct())
    }
}

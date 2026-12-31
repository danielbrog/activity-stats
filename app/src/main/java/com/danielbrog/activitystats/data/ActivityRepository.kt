package com.danielbrog.activitystats.data

import android.util.Log
import androidx.room.withTransaction
import com.danielbrog.activitystats.export.GpxTrack
import com.danielbrog.activitystats.location.CutOffRide
import com.danielbrog.activitystats.location.GpsData
import com.danielbrog.activitystats.location.RouteBounds
import com.danielbrog.activitystats.location.cutOffTime
import com.danielbrog.activitystats.location.trustedFixes
import com.danielbrog.activitystats.stats.ActivityStats
import com.danielbrog.activitystats.stats.BestEfforts
import com.danielbrog.activitystats.stats.ElevationGain
import com.danielbrog.activitystats.stats.summarize
import com.danielbrog.activitystats.sync.CloudCopy
import com.danielbrog.activitystats.sync.DownloadStore
import com.danielbrog.activitystats.sync.SyncStore
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.Flow

/** What happened to an imported track; both carry the id of the ride to open. */
sealed interface ImportResult {
    val id: String
    data class Imported(override val id: String) : ImportResult
    data class AlreadyImported(override val id: String) : ImportResult
}

/**
 * The only way into the activity database (build guide rule): screens and the tracking
 * service go through here, so cloud sync can slot in behind it later.
 *
 * [ownerId] gives the signed-in account's id, or null when signed out: new rides are filed
 * under it, so they belong to the account they were recorded in.
 *
 * [onChanged] is called after a change that should reach the cloud: a ride finished,
 * imported, renamed, deleted or restored. The app starts a sync from it.
 *
 * [onRideSaved] is called with a ride's id once it is saved with its route and could cover a
 * segment: finished, imported, downloaded, or restored (here or, through sync, on another
 * phone). The app matches it against segments.
 * Not for a rename (the route is the same) or a delete (deleted rides are hidden anyway).
 */
class ActivityRepository(
    private val db: AppDatabase,
    private val ownerId: () -> String? = { null },
    private val onChanged: () -> Unit = {},
    private val onRideSaved: (rideId: String) -> Unit = {},
) : SyncStore,
    DownloadStore {

    private val activities = db.activityDao()
    private val points = db.trackPointDao()
    private val efforts = db.bestEffortDao()

    /** The most recent finished activity, or null if none is saved yet. */
    val latestSaved: Flow<ActivityEntity?> = activities.latestFinished()

    /** Every finished activity, newest first, for the history list. */
    val finishedActivities: Flow<List<ActivityEntity>> = activities.allFinished()

    /** How many finished activities are saved on this phone. */
    val savedCount: Flow<Int> = activities.finishedCount()

    suspend fun startActivity(id: String, startedAtMillis: Long) {
        val owner = ownerId()
        activities.insertActivity(
            ActivityEntity(
                id = id,
                userId = owner,
                syncState = SyncState.forNewRide(owner),
                type = ActivityType.RIDE,
                startedAt = startedAtMillis,
                title = rideTitle(startedAtMillis),
                updatedAt = startedAtMillis,
            ),
        )
    }

    /** Saves a batch of fixes (kept and dropped) and the stats so far, together. */
    suspend fun savePoints(id: String, fixes: List<GpsData>, stats: ActivityStats, nowMillis: Long) {
        db.withTransaction {
            if (fixes.isNotEmpty()) points.insertPoints(fixes.map { it.toTrackPoint(id) })
            activities.updateStats(
                id = id,
                distanceMeters = stats.distanceMeters,
                movingTimeMs = stats.movingMs,
                elapsedTimeMs = stats.elapsedMs,
                avgSpeedMps = stats.avgSpeedMps,
                maxSpeedMps = stats.maxSpeedMps,
                updatedAt = nowMillis,
            )
        }
    }

    /**
     * Writes the final stats, end time, climbing and, if given, the name the rider chose,
     * together; then the best efforts. [title] should already be cleaned with [RideTitle.clean];
     * null keeps the default name.
     *
     * All of it goes in one transaction: the moment a ride has an end time it can be uploaded,
     * and its climbing and name go up with it.
     */
    suspend fun finishActivity(id: String, endedAtMillis: Long, stats: ActivityStats, title: String? = null) {
        val saved = pointsFor(id)
        db.withTransaction {
            activities.finish(
                id = id,
                endedAt = endedAtMillis,
                distanceMeters = stats.distanceMeters,
                movingTimeMs = stats.movingMs,
                elapsedTimeMs = stats.elapsedMs,
                avgSpeedMps = stats.avgSpeedMps,
                maxSpeedMps = stats.maxSpeedMps,
            )
            activities.setElevationGain(id, ElevationGain.of(saved))
            saveBounds(id, saved)
            // rename keeps the sync bookkeeping right; updatedAt becomes 1 ms after the end time.
            if (title != null) activities.rename(id, title, now = endedAtMillis)
        }
        saveBestEfforts(id, saved)
        onChanged()
        onRideSaved(id)
    }

    /**
     * Saves a track read from a GPX file as a finished activity, with its stats worked out by
     * the same engine used while recording, then its climbing and best efforts. A track that
     * starts in the same second as an existing activity isn't saved again.
     */
    suspend fun importTrack(track: GpxTrack, nowMillis: Long = System.currentTimeMillis()): ImportResult {
        val fixes = track.toFixes()
        val startedAt = fixes.first().timeMillis
        activities.idStartedInSameSecond(startedAt)?.let { return ImportResult.AlreadyImported(it) }

        val stats = summarize(startedAt, fixes)
        val id = UUID.randomUUID().toString()
        val owner = ownerId()
        db.withTransaction {
            activities.insertActivity(
                ActivityEntity(
                    id = id,
                    userId = owner,
                    syncState = SyncState.forNewRide(owner),
                    type = track.type,
                    startedAt = startedAt,
                    endedAt = fixes.last().timeMillis,
                    distanceMeters = stats.distanceMeters,
                    movingTimeMs = stats.movingMs,
                    elapsedTimeMs = stats.elapsedMs,
                    avgSpeedMps = stats.avgSpeedMps,
                    maxSpeedMps = stats.maxSpeedMps,
                    // Saved with the ride, so it can never be uploaded without its climbing.
                    elevationGainMeters = ElevationGain.of(fixes),
                    title = track.name?.let { RideTitle.clean(it) } ?: rideTitle(startedAt),
                    updatedAt = nowMillis,
                ).withBounds(fixes),
            )
            fixes.chunked(500).forEach { batch -> points.insertPoints(batch.map { it.toTrackPoint(id) }) }
        }
        saveBestEfforts(id, fixes)
        onChanged()
        onRideSaved(id)
        return ImportResult.Imported(id)
    }

    /** Every best effort a ride reached, deleted rides included; screens filter those out. */
    val bestEfforts: Flow<List<BestEffortEntity>> = efforts.observeReached()

    /**
     * Works out and saves the stats that need a ride's whole track: its climbing and its best
     * efforts. Loads the points once for both.
     */
    suspend fun updateDerivedStats(id: String) {
        val saved = pointsFor(id)
        activities.setElevationGain(id, ElevationGain.of(saved))
        saveBestEfforts(id, saved)
    }

    /**
     * Stores the box around a ride's kept fixes, for segment matching. A ride with none (Start
     * then Finish before a fix) gets no box, so no segment ever looks at it.
     */
    private suspend fun saveBounds(id: String, fixes: List<GpsData>) {
        RouteBounds.ofKept(fixes)?.let { activities.setBounds(id, it.south, it.north, it.west, it.east) }
    }

    private suspend fun saveBestEfforts(id: String, fixes: List<GpsData>) {
        val found = BestEfforts.find(fixes)
        efforts.replaceFor(id, found.map { (effort, ms) -> BestEffortEntity(id, effort.key, ms) })
    }

    /**
     * Fills in climbing and best efforts for finished rides missing either, such as rides
     * saved before they existed. Returns how many rides were updated.
     */
    suspend fun fillMissingDerivedStats(): Int {
        val missing = (activities.finishedWithoutElevationGain() + efforts.finishedWithoutEfforts()).distinct()
        missing.forEach { updateDerivedStats(it) }
        // Rides waiting for their climbing can upload now.
        if (missing.isNotEmpty()) onChanged()
        return missing.size
    }

    /**
     * The ride a crash, force-stop or dead battery cut off, for the rider to continue or finish,
     * or null. It stays unfinished until then, so it isn't listed, synced or matched. Only looks
     * at rides started before [startedBefore], so one begun after the app opened is never taken
     * for one. There is normally one at most; any older ones are finished here.
     */
    suspend fun findCutOffRide(startedBefore: Long): CutOffRide? {
        val open = activities.unfinishedStartedBefore(startedBefore)
        for (older in open.drop(1)) {
            try {
                finishCutOffRide(older.id)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                // It must not hide the newest one; it is tried again when the app next starts.
                Log.e("ActivityRepository", "Couldn't finish an older cut-off ride", e)
            }
        }
        val ride = open.firstOrNull() ?: return null
        return CutOffRide(
            id = ride.id,
            title = ride.title,
            cutOffAtMillis = cutOffTime(ride.startedAt, pointsFor(ride.id)),
            distanceMeters = ride.distanceMeters,
        )
    }

    /**
     * Finishes a ride that was cut off, from its saved points, ending it at the cut-off. [title]
     * is as for [finishActivity]. Does nothing if the ride is already finished or deleted.
     */
    suspend fun finishCutOffRide(id: String, title: String? = null) {
        val (ride, saved) = unfinishedRide(id) ?: return
        val stats = summarize(ride.startedAt, trustedFixes(saved))
        finishActivity(id, cutOffTime(ride.startedAt, saved), stats, title)
    }

    /** An unfinished ride with its saved points, or null if it is finished, deleted or not here. */
    suspend fun unfinishedRide(id: String): Pair<ActivityEntity, List<GpsData>>? {
        val ride = activities.getActivity(id)?.takeIf { it.endedAt == null && it.deletedAt == null } ?: return null
        return ride to pointsFor(id)
    }

    /**
     * Gives everything made while signed out to [userId], waiting to upload: rides and segments,
     * together. Returns how many rides were claimed.
     */
    suspend fun claimUnowned(userId: String): Int = db.withTransaction {
        db.segmentDao().claimUnowned(userId)
        activities.claimUnowned(userId)
    }

    override suspend fun getActivity(id: String): ActivityEntity? = activities.getActivity(id)

    fun observeActivity(id: String): Flow<ActivityEntity?> = activities.observeActivity(id)

    /** Renames an activity. [title] should already be cleaned with [RideTitle.clean]. */
    suspend fun rename(id: String, title: String, nowMillis: Long = System.currentTimeMillis()) {
        activities.rename(id, title, nowMillis)
        onChanged()
    }

    /** Soft-deletes an activity; [restore] brings it back. Its points are kept for now. */
    suspend fun delete(id: String, nowMillis: Long = System.currentTimeMillis()) {
        activities.softDelete(id, nowMillis)
        onChanged()
    }

    /** Undoes [delete]. A segment made while it was deleted couldn't see it, so it is matched again. */
    suspend fun restore(id: String, nowMillis: Long = System.currentTimeMillis()) {
        activities.restore(id, nowMillis)
        onChanged()
        onRideSaved(id)
    }

    override suspend fun pointsFor(id: String): List<GpsData> = points.pointsFor(id).map { it.toGpsData() }

    // --- Cloud sync ---

    override suspend fun pendingUploads(userId: String): List<ActivityEntity> = activities.pendingUploads(userId)

    override suspend fun markTrackUploaded(id: String) = activities.markTrackUploaded(id)

    override suspend fun markFailed(id: String, sentUpdatedAt: Long) = activities.markFailed(id, sentUpdatedAt)

    /** Puts [userId]'s refused rides and segments back in the queue, for Sync now. */
    suspend fun retryFailed(userId: String) = db.withTransaction {
        db.segmentDao().retryFailed(userId)
        activities.retryFailed(userId)
    }

    fun waitingCount(userId: String): Flow<Int> = activities.waitingCount(userId)

    fun failedCount(userId: String): Flow<Int> = activities.failedCount(userId)

    override suspend fun markSynced(id: String, sentUpdatedAt: Long, storedUpdatedAt: Long) {
        activities.markSynced(id, sentUpdatedAt, storedUpdatedAt)
    }

    /**
     * Takes the cloud's copy when it is newer. If that brings back a ride deleted here (it was
     * restored on another phone), it is matched again, as [restore] does. A rename from the
     * cloud doesn't change the route, so it isn't.
     */
    override suspend fun applyCloudCopy(id: String, cloud: CloudCopy): Boolean {
        val wasDeleted = activities.getActivity(id)?.deletedAt != null
        val taken = activities.applyCloudCopy(id, cloud.title, cloud.deletedAt, cloud.updatedAt) == 1
        if (taken && wasDeleted && cloud.deletedAt == null) onRideSaved(id)
        return taken
    }

    /**
     * Saves a ride downloaded from the cloud with its points, in one transaction so a half-saved
     * ride never shows. Climbing comes from the cloud's copy, or the points if it has none; best
     * efforts are worked out here, as for an import. Doesn't ask for a sync: it already is in sync.
     */
    override suspend fun saveDownloadedRide(ride: ActivityEntity, fixes: List<GpsData>) {
        val inserted = db.withTransaction {
            val row = activities.insertIfNew(
                ride.copy(elevationGainMeters = ride.elevationGainMeters ?: ElevationGain.of(fixes)).withBounds(fixes),
            )
            // Already here (it can't normally be): leave that ride and its points as they are.
            if (row == -1L) return@withTransaction false
            fixes.chunked(500).forEach { batch -> points.insertPoints(batch.map { it.toTrackPoint(ride.id) }) }
            true
        }
        if (inserted) {
            saveBestEfforts(ride.id, fixes)
            onRideSaved(ride.id)
        }
    }
}

/** This ride with the box around [fixes]' kept points, for segment matching. */
private fun ActivityEntity.withBounds(fixes: List<GpsData>): ActivityEntity {
    val b = RouteBounds.ofKept(fixes) ?: return this
    return copy(minLatitude = b.south, maxLatitude = b.north, minLongitude = b.west, maxLongitude = b.east)
}

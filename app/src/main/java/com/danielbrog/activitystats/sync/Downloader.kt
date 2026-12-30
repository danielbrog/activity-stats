package com.danielbrog.activitystats.sync

import com.danielbrog.activitystats.account.AccountHttp.HttpException
import com.danielbrog.activitystats.data.ActivityEntity
import com.danielbrog.activitystats.location.GpsData
import java.io.IOException

/** What the download needs from the database. [com.danielbrog.activitystats.data.ActivityRepository] provides it. */
interface DownloadStore {
    suspend fun getActivity(id: String): ActivityEntity?

    /** Saves a ride new to this phone together with its points, then works out its best efforts. */
    suspend fun saveDownloadedRide(ride: ActivityEntity, fixes: List<GpsData>)

    /** Takes the cloud's newer copy unless the phone's is newer. Returns whether it was taken. */
    suspend fun applyCloudCopy(id: String, cloud: CloudCopy): Boolean
}

/**
 * A ride that isn't deleted has no track file in the cloud yet. The upload always sends the
 * track first, so this should be brief; the ride is tried again later rather than saved with no
 * points.
 */
private class TrackNotReadyException : Exception("No track file yet")

/**
 * Brings rides changed in the cloud onto this phone: rides it doesn't have, and newer renames
 * and deletes of rides it has. Plain Kotlin, unit-tested against a fake server.
 *
 * Works through the listing oldest first and saves the cursor as it goes, so an interrupted
 * restore carries on where it stopped. What happens to each ride is [decide]'s call.
 *
 * Each run reads back over the last [OVERLAP_MS] before the cursor. The cloud's listing can
 * show a ride slightly late (its index catches up a moment after the save), and two rides can
 * share a time; without the overlap, either could fall behind the cursor and never be seen.
 * Reading a ride twice is harmless: one already on the phone comes out as [Decision.Keep].
 *
 * A ride worth another try (a server error, or its track isn't there yet) or one that can't be
 * read doesn't hold up the rest, but from the first one on, a run saves the cursor no further. The
 * next run starts from there and meets that ride again.
 */
class Downloader(
    private val store: DownloadStore,
    private val api: SyncApi,
    private val cursor: SyncCursor,
    private val now: () -> Long = System::currentTimeMillis,
) {

    /**
     * How a run went: rides saved new, rides updated from the cloud, ids skipped because their
     * track couldn't be had, and whether it stopped for time with more still to fetch.
     */
    data class Report(
        val downloaded: Int,
        val updated: Int,
        val skipped: List<String>,
        val more: Boolean = false,
        /**
         * When the server counts downloads again (the next 00:00 UTC), if the run stopped at
         * the day's limit; else null. The rest wait until then.
         */
        val limitResetsAt: Long? = null,
        /** Rides not fetched this time but worth another try soon; the cursor waits before them. */
        val tryAgain: List<String> = emptyList(),
        /** How many listed rides couldn't be read; the cursor waits before them too. */
        val unreadable: Int = 0,
    )

    /**
     * Downloads everything changed since the last run for [userId]. Stops early if
     * [stillSignedIn] turns false, or at [deadline] (with [Report.more] set, so the caller can
     * queue another run), at the day's download limit (with [Report.limitResetsAt] set), or if
     * server errors keep coming (see [ServerErrorStreak]). Throws [IOException] on network
     * trouble, a refused sign-in or a "slow down", keeping the progress made so far.
     */
    suspend fun downloadChanges(
        userId: String,
        stillSignedIn: () -> Boolean = { true },
        deadline: Long = Long.MAX_VALUE,
    ): Report {
        var downloaded = 0
        var updated = 0
        val skipped = mutableListOf<String>()
        val tryAgain = mutableListOf<String>()
        var unreadable = 0
        val streak = ServerErrorStreak()

        fun report(more: Boolean = false, limitResetsAt: Long? = null) =
            Report(downloaded, updated, skipped, more, limitResetsAt, tryAgain, unreadable)

        var high = cursor.get(userId)
        // The server's page cursor continues one listing, so `since` stays fixed across its pages.
        val since = (high - OVERLAP_MS).coerceAtLeast(0L)
        var page: String? = null
        do {
            val listing = api.listActivities(since, page)
            for (ride in listing.items) {
                if (!stillSignedIn()) return report()
                if (now() >= deadline) return report(more = true)
                if (ride == null) {
                    unreadable++
                    continue
                }
                when (decide(store.getActivity(ride.id), ride)) {
                    Decision.Download -> {
                        var serverError = false
                        try {
                            val fixes = fetchTrack(ride)
                            if (fixes == null) {
                                skipped += ride.id
                            } else {
                                store.saveDownloadedRide(ride.toEntity(userId), fixes)
                                downloaded++
                            }
                        } catch (e: DownloadLimitReachedException) {
                            // Stop before the cursor moves past this ride: the first run after
                            // the reset fetches it.
                            return report(limitResetsAt = e.resetsAt)
                        } catch (e: TrackNotReadyException) {
                            tryAgain += ride.id
                        } catch (e: HttpException) {
                            if (!concernsOneItem(e.code)) throw e
                            tryAgain += ride.id
                            serverError = true
                        }
                        if (streak.reached(serverError)) return report()
                    }
                    Decision.TakeCloud -> if (store.applyCloudCopy(ride.id, ride.toCloudCopy())) updated++
                    Decision.Keep, Decision.Skip -> Unit
                }
                // Never past a ride to read again, and never back: the overlap re-reads rides
                // older than the saved cursor.
                if (tryAgain.isEmpty() && unreadable == 0 && ride.syncedAt > high) {
                    high = ride.syncedAt
                    cursor.set(userId, high)
                }
            }
            page = listing.nextCursor
        } while (page != null)
        return report()
    }

    /**
     * The ride's points, or null if they can't be had: its file is damaged or from a newer app,
     * the server refuses it, or it has been missing for over [MISSING_TRACK_GIVE_UP_MS]. That
     * ride is skipped rather than holding up the rest; a newer app restarts the cursor (see
     * [SyncCursorStore]), so it is tried again then. Throws [TrackNotReadyException] while a
     * missing track is recent, [DownloadLimitReachedException] once the day's downloads are used
     * up, and [IOException] on network trouble.
     */
    private suspend fun fetchTrack(ride: CloudRide): List<GpsData>? {
        val bytes = try {
            api.downloadTrack(ride.id)
        } catch (e: RejectedException) {
            return null
        }
        if (bytes == null) {
            if (now() - ride.syncedAt > MISSING_TRACK_GIVE_UP_MS) return null
            throw TrackNotReadyException()
        }
        return try {
            TrackFile.decode(bytes)
        } catch (e: IllegalArgumentException) {
            null // a newer format, or JSON that isn't a track (SerializationException is one of these)
        } catch (e: IOException) {
            null // not gzip, or cut short: decoding is in memory, so this is never the network
        }
    }

    companion object {
        /** How far back each run reads before the cursor, for rides listed late or sharing a time. */
        const val OVERLAP_MS = 5 * 60_000L

        /**
         * How long a live ride's missing track counts as "not uploaded yet". After that it is
         * skipped, so one lost file can't hold up every later download.
         */
        const val MISSING_TRACK_GIVE_UP_MS = 60 * 60_000L
    }
}

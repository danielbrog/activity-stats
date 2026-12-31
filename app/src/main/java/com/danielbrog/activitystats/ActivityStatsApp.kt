package com.danielbrog.activitystats

import android.app.Application
import android.util.Log
import com.danielbrog.activitystats.account.AuthConfig
import com.danielbrog.activitystats.account.AuthRepository
import com.danielbrog.activitystats.account.AuthStateStore
import com.danielbrog.activitystats.data.ActivityRepository
import com.danielbrog.activitystats.data.AppDatabase
import com.danielbrog.activitystats.data.RecordingWriter
import com.danielbrog.activitystats.data.SegmentRepository
import com.danielbrog.activitystats.location.CutOffRide
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch

/** Creates the database and repository once for the whole app. */
class ActivityStatsApp : Application() {

    /** Lives as long as the app process, for work that must outlast a screen or service. */
    val appScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    val database: AppDatabase by lazy { AppDatabase.create(this) }
    val activityRepository: ActivityRepository by lazy {
        // Changes that should reach the cloud start a sync. Opening the app starts one too,
        // once the saved sign-in has loaded (see AuthRepository). A ride saved with its route
        // is matched against segments in the background.
        ActivityRepository(
            database,
            ownerId = { authRepository.signedInUserId },
            onChanged = { authRepository.requestSyncIfSignedIn() },
            onRideSaved = { rideId -> segmentRepository.matchRideInBackground(rideId) },
        )
    }
    val recordingWriter: RecordingWriter by lazy { RecordingWriter(activityRepository, appScope) }
    val segmentRepository: SegmentRepository by lazy {
        SegmentRepository(
            database,
            background = appScope,
            ownerId = { authRepository.signedInUserId },
            onChanged = { authRepository.requestSyncIfSignedIn() },
        )
    }
    val authRepository: AuthRepository by lazy {
        AuthRepository(this, AuthConfig.current, AuthStateStore(this), { activityRepository }, appScope)
    }

    /**
     * The ride the Record screen asks about, or null. Looked up once, when the process starts,
     * and cleared when the ride is continued or finished. Not a database Flow: that would also
     * show a ride recorded by this process, in the moment between Finish and its last write.
     */
    val cutOffRide: StateFlow<CutOffRide?> get() = _cutOffRide
    private val _cutOffRide = MutableStateFlow<CutOffRide?>(null)

    /** The ride was continued or finished: stop asking about it. */
    fun clearCutOffRide() {
        _cutOffRide.value = null
    }

    /** True once [cutOffRide] has been looked up, found or not: until then Start must wait. */
    val cutOffChecked: StateFlow<Boolean> get() = _cutOffChecked
    private val _cutOffChecked = MutableStateFlow(false)

    override fun onCreate() {
        super.onCreate()
        // Start reading the saved sign-in now, so rides recorded from here on get their owner.
        authRepository
        // A fresh process means no recording is running yet, so any open activity from
        // before now was cut off by a crash, force-stop or dead battery. Ask about it.
        val processStartedAt = System.currentTimeMillis()
        appScope.launch {
            try {
                _cutOffRide.value = activityRepository.findCutOffRide(startedBefore = processStartedAt)
            } catch (e: Exception) {
                Log.e("ActivityStatsApp", "Looking for a cut-off ride failed", e)
            } finally {
                // Even if it failed: that must never stop someone recording.
                _cutOffChecked.value = true
            }
            // Rides saved before climbing and best efforts existed (or whose first try failed)
            // get them now.
            try {
                val filled = activityRepository.fillMissingDerivedStats()
                if (filled > 0) Log.i("ActivityStatsApp", "Worked out climbing and best efforts for $filled rides")
            } catch (e: Exception) {
                Log.e("ActivityStatsApp", "Climbing and best efforts backfill failed", e)
            }
        }
    }
}

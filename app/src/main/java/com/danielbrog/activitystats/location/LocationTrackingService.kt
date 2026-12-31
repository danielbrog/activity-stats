package com.danielbrog.activitystats.location

import android.Manifest
import android.annotation.SuppressLint
import android.app.Notification
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.location.Location
import android.location.LocationManager
import android.os.Build
import android.os.IBinder
import android.os.Looper
import android.util.Log
import androidx.annotation.RequiresPermission
import androidx.core.app.NotificationChannelCompat
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import androidx.core.location.LocationManagerCompat
import com.danielbrog.activitystats.ActivityStatsApp
import com.danielbrog.activitystats.MainActivity
import com.danielbrog.activitystats.R
import com.danielbrog.activitystats.data.RecordingWriter
import com.danielbrog.activitystats.settings.DisplaySettingsRepository
import com.danielbrog.activitystats.stats.ActivityStats
import com.danielbrog.activitystats.stats.DistanceUnit
import com.danielbrog.activitystats.stats.Format
import com.danielbrog.activitystats.stats.StatsEngine
import com.google.android.gms.location.FusedLocationProviderClient
import com.google.android.gms.location.LocationCallback
import com.google.android.gms.location.LocationRequest
import com.google.android.gms.location.LocationResult
import com.google.android.gms.location.LocationServices
import com.google.android.gms.location.Priority
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * Foreground service of type `location` that owns GPS updates while recording, so tracking
 * keeps going with the screen off or the app in the background. Shows an ongoing
 * notification with the time, the fix count and Pause/Resume and Finish actions. Saves the
 * activity and its points to Room while recording, through the app's [RecordingWriter] queue.
 *
 * Pause turns the GPS off but keeps the service and its notification, so Resume is instant.
 * Each Resume starts a new [GpsData.stretch], so nothing between the pause and the resume
 * counts towards distance or moving time.
 *
 * Continue picks up a ride that was cut off (the app crashed or was stopped): its saved points
 * are loaded and it carries on in a new stretch, as after a Resume.
 */
class LocationTrackingService : Service() {

    private lateinit var client: FusedLocationProviderClient
    private lateinit var notifications: NotificationManagerCompat
    private var isRunning = false
    private var startedAtMillis = 0L
    private var seq = 0
    private var filter = GpsFilter()
    private var stats = StatsEngine(startedAtMillis = 0L)

    // Manual pause: the stretch new fixes belong to, and when the current pause began.
    private var stretch = 0
    private var pausedAtMillis: Long? = null
    private var pausedMs = 0L

    /** True from Start or Resume until the first fix of that stretch arrives. */
    private var waitingForFix = true

    /** Loads the ride being continued; recording starts when it is done. */
    private var continueJob: Job? = null
    private val isLoading get() = continueJob?.isActive == true

    /**
     * The ride just continued, until its first kept fix. Finished before then, nothing more was
     * ridden, so it ends at the cut-off.
     */
    private var notYetRidden: RestoredRecording? = null

    // Saving: fixes are buffered and written in batches, so a crash loses at most ~10 s.
    private val writer by lazy { (application as ActivityStatsApp).recordingWriter }

    // Auto-pause setting, kept in step with what the user picked in Settings.
    private var autoPause = true

    // The distance unit for the notification, from Settings like everything else.
    private var unit = DistanceUnit.Km
    private var settingsJob: Job? = null
    private var activityId = ""
    private val pendingFixes = mutableListOf<GpsData>()
    private var lastSavedAtMillis = 0L

    private val request = LocationRequest.Builder(Priority.PRIORITY_HIGH_ACCURACY, 1_000L)
        .setMinUpdateIntervalMillis(500L)
        .setWaitForAccurateLocation(false)
        .build()

    private val callback = object : LocationCallback() {
        override fun onLocationResult(result: LocationResult) {
            // Classify in arrival order, since the filter compares to the last kept fix.
            // A fix delivered just after Pause belongs to no stretch of the ride, and one
            // delivered just after Finish must not change the ride being saved.
            if (!isRunning || pausedAtMillis != null) return
            val newFixes = result.locations.map { location ->
                val fix = location.toGpsData(++seq)
                fix.copy(status = filter.classify(fix))
            }
            val newlyKept = newFixes.count { it.status == FixStatus.Kept }
            newFixes.forEach(stats::add)
            // Recalculate on every update, dropped fixes included, so current speed falls
            // to 0 when standing still. "Now" is the newest fix's time, the engine's clock.
            val newestMillis = newFixes.maxOf { it.timeMillis }
            val latestStats = stats.snapshot(newestMillis)
            // When the newest fix was made on the monotonic clock, for "time since the last
            // fix" on screen; kept out of GpsData, since it means nothing after a reboot.
            val newestElapsedMs = result.locations.maxOf { it.elapsedRealtimeNanos } / 1_000_000L
            waitingForFix = false
            if (newlyKept > 0) notYetRidden = null
            TrackingState.update {
                it.copy(
                    fixes = (newFixes.reversed() + it.fixes).take(MAX_FIXES),
                    route = Route.extend(it.route, newFixes),
                    totalCount = it.totalCount + newFixes.size,
                    keptCount = it.keptCount + newlyKept,
                    stats = latestStats,
                    lastFixElapsedMs = newestElapsedMs,
                )
            }
            pendingFixes += newFixes
            if (pendingFixes.size >= SAVE_EVERY_FIXES ||
                newestMillis - lastSavedAtMillis >= SAVE_EVERY_MS
            ) {
                savePending(latestStats, newestMillis)
            }
            postNotification()
        }
    }

    override fun onCreate() {
        super.onCreate()
        client = LocationServices.getFusedLocationProviderClient(this)
        notifications = NotificationManagerCompat.from(this)
        // Follow the settings, so the notification's timer and distance match the Record screen.
        settingsJob = (application as ActivityStatsApp).appScope.launch(Dispatchers.Main) {
            DisplaySettingsRepository(this@LocationTrackingService).settings.collect {
                autoPause = it.autoPause
                unit = it.unit
                postNotification()
            }
        }
        notifications.createNotificationChannel(
            NotificationChannelCompat.Builder(CHANNEL_ID, NotificationManagerCompat.IMPORTANCE_LOW)
                .setName("Tracking")
                .setDescription("Shown while an activity is being recorded")
                .setShowBadge(false)
                .build(),
        )
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> stopTracking(intent.getStringExtra(EXTRA_TITLE))
            ACTION_PAUSE -> pauseTracking()
            ACTION_RESUME -> resumeTracking()
            ACTION_CONTINUE -> continueTracking(intent.getStringExtra(EXTRA_RIDE_ID))
            else -> startTracking()
        }
        // Without background location, recording can't restart by itself after the system kills
        // the process. The Record screen asks the rider to continue or finish instead.
        return START_NOT_STICKY
    }

    private fun startTracking() {
        if (isRunning || isLoading) return
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION)
            != PackageManager.PERMISSION_GRANTED
        ) {
            stopSelf()
            return
        }

        startedAtMillis = System.currentTimeMillis()
        seq = 0
        filter = GpsFilter()
        stats = StatsEngine(startedAtMillis)
        stretch = 0
        pausedAtMillis = null
        pausedMs = 0L
        waitingForFix = true
        notYetRidden = null
        activityId = UUID.randomUUID().toString()
        pendingFixes.clear()
        lastSavedAtMillis = startedAtMillis
        val id = activityId
        val startedAt = startedAtMillis
        writer.enqueue { startActivity(id, startedAt) }
        goToForeground(buildNotification(stats = ActivityStats(), kept = 0, total = 0))
        isRunning = true

        TrackingState.update {
            TrackingUiState(
                isTracking = true,
                startedAtMillis = startedAtMillis,
                locationServicesOff = isLocationOff(),
            )
        }
        requestUpdates()
    }

    /** Must be called promptly after startForegroundService(). */
    private fun goToForeground(notification: Notification) = ServiceCompat.startForeground(
        this,
        NOTIFICATION_ID,
        notification,
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION else 0,
    )

    private fun isLocationOff(): Boolean =
        !LocationManagerCompat.isLocationEnabled(getSystemService(LOCATION_SERVICE) as LocationManager)

    /**
     * Loads the ride [rideId], which was cut off, and carries on recording it. Until it is loaded
     * nothing about it changes, so if this fails the rider is simply asked again.
     */
    private fun continueTracking(rideId: String?) {
        if (isLoading) return
        if (isRunning) {
            TrackingState.update { it.copy(isContinuing = false) }
            return
        }
        if (rideId == null ||
            ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION)
            != PackageManager.PERMISSION_GRANTED
        ) {
            return giveUpContinuing()
        }
        try {
            // Before loading, which can take longer than Android waits for this.
            goToForeground(continuingNotification())
        } catch (e: RuntimeException) {
            Log.e(TAG, "Couldn't go to the foreground to continue a ride", e)
            return giveUpContinuing()
        }
        val app = application as ActivityStatsApp
        continueJob = app.appScope.launch(Dispatchers.Main) {
            try {
                // Off the main thread: a long ride has tens of thousands of points.
                val restored = withContext(Dispatchers.Default) {
                    app.activityRepository.unfinishedRide(rideId)?.let { (ride, points) ->
                        restoreRecording(ride.startedAt, points, System.currentTimeMillis(), MAX_FIXES)
                    }
                }
                // Null means it was finished or deleted meanwhile: nothing left to ask about.
                if (restored == null) giveUpContinuing() else carryOn(rideId, restored)
                app.cutOffRide.value = null
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                Log.e(TAG, "Couldn't continue a ride", e)
                giveUpContinuing()
            }
        }
    }

    /** Starts recording from where [restored] left off, in a new stretch. */
    private fun carryOn(rideId: String, restored: RestoredRecording) {
        activityId = rideId
        startedAtMillis = restored.state.startedAtMillis
        seq = restored.lastSeq
        filter = GpsFilter()
        stats = restored.stats
        stretch = restored.nextStretch
        pausedAtMillis = null
        pausedMs = restored.state.pausedMs
        waitingForFix = true
        notYetRidden = restored
        pendingFixes.clear()
        lastSavedAtMillis = System.currentTimeMillis()
        // Last of what can fail, so a failure leaves nothing half started.
        requestUpdates()
        isRunning = true
        TrackingState.update { restored.state.copy(locationServicesOff = isLocationOff()) }
        postNotification()
    }

    /** Stops without having touched the ride; the Record screen goes on asking about it. */
    private fun giveUpContinuing() {
        TrackingState.update { it.copy(isContinuing = false) }
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    @SuppressLint("MissingPermission") // checked in startTracking() and continueTracking()
    private fun requestUpdates() {
        client.requestLocationUpdates(request, callback, Looper.getMainLooper())
    }

    /** Turns the GPS off and freezes the timers, keeping the recording open. */
    private fun pauseTracking() {
        // A Pause from a notification left over after the process died: nothing to pause.
        if (!isRunning) return stopIfIdle()
        if (pausedAtMillis != null) return
        client.removeLocationUpdates(callback)
        val now = System.currentTimeMillis()
        pausedAtMillis = now
        // Freeze the stats as they stood at the last fix, with no current speed.
        val frozen = stats.snapshot(now).copy(currentSpeedMps = 0.0, isPaused = false)
        savePending(frozen, now)
        TrackingState.update { it.copy(stats = frozen, pausedAtMillis = now) }
        postNotification()
    }

    /** Turns the GPS back on; the fixes from here on start a new stretch. */
    private fun resumeTracking() {
        if (!isRunning) return stopIfIdle()
        val pausedAt = pausedAtMillis ?: return
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION)
            != PackageManager.PERMISSION_GRANTED
        ) {
            return // stays paused; Finish still works
        }
        pausedMs += (System.currentTimeMillis() - pausedAt).coerceAtLeast(0L)
        pausedAtMillis = null
        waitingForFix = true
        stretch++
        // Compare the first new fix with nothing, not with where the pause began.
        filter = GpsFilter()
        TrackingState.update {
            it.copy(
                route = Route.startLine(it.route),
                pausedAtMillis = null,
                pausedMs = pausedMs,
                // No fix yet in this stretch: the Time holds until the first one, as the
                // engine doesn't count the time before it either.
                lastFixElapsedMs = 0L,
            )
        }
        requestUpdates()
        postNotification()
    }

    /** Stops a service that was started only to handle a stale notification button. */
    private fun stopIfIdle() {
        if (isLoading) return // a ride is being continued
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    /** Finishes the ride, named [title], or with its default name if null (as from the notification). */
    private fun stopTracking(title: String?) {
        if (isLoading) return // nothing to finish yet
        if (isRunning) endRecording(title)
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    override fun onDestroy() {
        if (isLoading) {
            continueJob?.cancel()
            TrackingState.update { it.copy(isContinuing = false) }
        }
        if (isRunning) endRecording()
        settingsJob?.cancel()
        super.onDestroy()
    }

    /**
     * Stops GPS, saves the last fixes and finalizes the activity, named [title] if given. Stats
     * are frozen at this moment: full elapsed time, no current speed. Finishing while paused ends
     * the ride when the pause began, so time sat paused before pressing Finish isn't added.
     * Finishing a continued ride before it got anywhere ends it at the cut-off, for the same reason.
     */
    private fun endRecording(title: String? = null) {
        client.removeLocationUpdates(callback)
        isRunning = false
        val unridden = notYetRidden
        notYetRidden = null
        val endedAt = unridden?.cutOffAtMillis ?: pausedAtMillis ?: System.currentTimeMillis()
        pausedAtMillis = null
        val finalStats = stats.snapshot(endedAt).copy(currentSpeedMps = 0.0, isPaused = false)
        savePending(finalStats, endedAt)
        val id = activityId
        writer.enqueue { finishActivity(id, endedAt, finalStats, title) }
        TrackingState.update {
            it.copy(
                isTracking = false,
                stats = finalStats,
                pausedAtMillis = null,
                pausedMs = unridden?.pausedBeforeCutOffMs ?: it.pausedMs,
            )
        }
    }

    /** Queues the buffered fixes and the stats so far for saving. */
    private fun savePending(latestStats: ActivityStats, nowMillis: Long) {
        val batch = pendingFixes.toList()
        pendingFixes.clear()
        lastSavedAtMillis = nowMillis
        val id = activityId
        writer.enqueue { savePoints(id, batch, latestStats, nowMillis) }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    @SuppressLint("MissingPermission") // POST_NOTIFICATIONS checked below
    private fun postNotification() {
        if (!isRunning) return
        // Without notification permission (Android 13+) the notification is hidden, but the
        // service keeps running; skip updates rather than crash.
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
            != PackageManager.PERMISSION_GRANTED &&
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
        ) {
            return
        }
        val state = TrackingState.state.value
        notifications.notify(
            NOTIFICATION_ID,
            buildNotification(stats = state.stats, kept = state.keptCount, total = state.totalCount),
        )
    }

    private fun buildNotification(stats: ActivityStats, kept: Int, total: Int): Notification {
        val openApp = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val finish = serviceIntent(1, ACTION_STOP)
        val manuallyPaused = pausedAtMillis != null
        val pauseOrResume = if (manuallyPaused) serviceIntent(2, ACTION_RESUME) else serviceIntent(3, ACTION_PAUSE)
        val paused = manuallyPaused || (autoPause && stats.isPaused)
        val builder = NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_notification_tracking)
            .setContentText(notificationText(stats.distanceMeters, unit, kept, total))
        when {
            // Paused: stop the timer and show the time reached so far.
            paused ->
                builder
                    .setContentTitle("Paused · ${Format.clock(timerMs(stats))}")
                    .setShowWhen(false)
                    .setUsesChronometer(false)
            // Auto-pause on, no fix yet since Start or Resume: nothing is counted until the
            // first one, so show the time reached instead of a timer that would jump back.
            autoPause && waitingForFix ->
                builder
                    .setContentTitle("Recording · ${Format.clock(stats.movingMs)}")
                    .setShowWhen(false)
                    .setUsesChronometer(false)
            // Auto-pause on: the timer counts moving time, picking up where it paused.
            autoPause ->
                builder
                    .setContentTitle("Recording")
                    .setWhen(System.currentTimeMillis() - stats.movingMs)
                    .setShowWhen(true)
                    .setUsesChronometer(true)
            // Auto-pause off: the timer counts time since Start, less any manual pauses.
            else ->
                builder
                    .setContentTitle("Recording")
                    .setWhen(startedAtMillis + pausedMs)
                    .setShowWhen(true)
                    .setUsesChronometer(true)
        }
        return builder
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setCategory(NotificationCompat.CATEGORY_WORKOUT)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .setContentIntent(openApp)
            .addAction(0, if (manuallyPaused) "Resume" else "Pause", pauseOrResume)
            .addAction(0, "Finish", finish)
            .build()
    }

    /** Shown while a ride being continued loads. No buttons: there is nothing to pause or finish yet. */
    private fun continuingNotification(): Notification = NotificationCompat.Builder(this, CHANNEL_ID)
        .setSmallIcon(R.drawable.ic_notification_tracking)
        .setContentTitle("Continuing your ride")
        .setOngoing(true)
        .setSilent(true)
        .setCategory(NotificationCompat.CATEGORY_WORKOUT)
        .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
        .build()

    /** The time the notification shows: moving time with auto-pause on, else time less pauses. */
    private fun timerMs(stats: ActivityStats): Long {
        if (autoPause) return stats.movingMs
        val until = pausedAtMillis ?: System.currentTimeMillis()
        return (until - startedAtMillis - pausedMs).coerceAtLeast(0L)
    }

    private fun serviceIntent(requestCode: Int, action: String): PendingIntent = PendingIntent.getService(
        this,
        requestCode,
        Intent(this, LocationTrackingService::class.java).setAction(action),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )

    private fun Location.toGpsData(seq: Int) = GpsData(
        seq = seq,
        timeMillis = time,
        latitude = latitude,
        longitude = longitude,
        accuracyMeters = if (hasAccuracy()) accuracy else null,
        speedMps = if (hasSpeed()) speed else null,
        altitudeMeters = if (hasAltitude()) altitude else null,
        stretch = stretch,
    )

    companion object {
        private const val TAG = "LocationTrackingService"
        private const val CHANNEL_ID = "tracking"
        private const val NOTIFICATION_ID = 1
        private const val ACTION_START = "com.danielbrog.activitystats.action.START_TRACKING"
        private const val ACTION_STOP = "com.danielbrog.activitystats.action.STOP_TRACKING"
        private const val EXTRA_TITLE = "com.danielbrog.activitystats.extra.TITLE"
        private const val ACTION_PAUSE = "com.danielbrog.activitystats.action.PAUSE_TRACKING"
        private const val ACTION_RESUME = "com.danielbrog.activitystats.action.RESUME_TRACKING"
        private const val ACTION_CONTINUE = "com.danielbrog.activitystats.action.CONTINUE_TRACKING"
        private const val EXTRA_RIDE_ID = "com.danielbrog.activitystats.extra.RIDE_ID"
        private const val MAX_FIXES = 1_000
        private const val SAVE_EVERY_FIXES = 10
        private const val SAVE_EVERY_MS = 10_000L

        /** Call from the foreground (e.g. a button press) after fine location is granted. */
        @RequiresPermission(Manifest.permission.ACCESS_FINE_LOCATION)
        fun start(context: Context) {
            ContextCompat.startForegroundService(
                context,
                Intent(context, LocationTrackingService::class.java).setAction(ACTION_START),
            )
        }

        /**
         * Carries on recording the ride [rideId], which was cut off. As for [start], call from
         * the foreground with fine location granted.
         */
        @RequiresPermission(Manifest.permission.ACCESS_FINE_LOCATION)
        fun continueRide(context: Context, rideId: String) {
            // Set here, not in the service, so nothing else can be pressed before that starts.
            TrackingState.update { it.copy(isContinuing = true) }
            try {
                ContextCompat.startForegroundService(
                    context,
                    Intent(context, LocationTrackingService::class.java)
                        .setAction(ACTION_CONTINUE)
                        .putExtra(EXTRA_RIDE_ID, rideId),
                )
            } catch (e: RuntimeException) {
                Log.e(TAG, "Couldn't start the service to continue a ride", e)
                TrackingState.update { it.copy(isContinuing = false) }
            }
        }

        /**
         * Finishes the ride, named [title] (already cleaned with RideTitle.clean), or with its
         * default name when null.
         */
        fun stop(context: Context, title: String? = null) = send(context, ACTION_STOP) { putExtra(EXTRA_TITLE, title) }

        fun pause(context: Context) = send(context, ACTION_PAUSE)

        fun resume(context: Context) = send(context, ACTION_RESUME)

        /** Sends [action] to the service, with any [extras] added to the Intent. */
        private fun send(context: Context, action: String, extras: Intent.() -> Unit = {}) {
            context.startService(Intent(context, LocationTrackingService::class.java).setAction(action).apply(extras))
        }
    }
}

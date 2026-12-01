package com.danielbrog.activitystats.navigation

import kotlinx.serialization.Serializable

// Type-safe navigation routes: each screen is a class, so a wrong route is a build error.

/** The live recording screen; where the app opens. */
@Serializable
object RecordRoute

/** The Profile tab: the account and settings, with History, Segments and Stats tabs inside it. */
@Serializable
object ProfileRoute

/** Personal records: longest ride, longest moving time and best efforts. */
@Serializable
object RecordsRoute

/** One saved ride, by its activity id. */
@Serializable
data class RideDetailRoute(val id: String)

/** Sign in, sign out and see the account; opened from Profile. */
@Serializable
object AccountRoute

/** The raw GPS fix list for the current recording. */
@Serializable
object GpsDetailsRoute

/** App settings; opened from Profile. */
@Serializable
object SettingsRoute

/** Sending your segments for review, so they can become public; opened from Settings. */
@Serializable
object PublicSegmentsRoute

/** Making a segment from part of a ride, by the ride's activity id; opened from the ride. */
@Serializable
data class CreateSegmentRoute(val rideId: String)

/** One segment and its efforts, by its id; opened from the Segments tab. */
@Serializable
data class SegmentDetailRoute(val id: String)

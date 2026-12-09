package com.danielbrog.activitystats.stats

import kotlin.math.asin
import kotlin.math.cos
import kotlin.math.hypot
import kotlin.math.sin
import kotlin.math.sqrt

/** Geographic helpers shared by the noise filter, the stats engine and segment matching. Plain Kotlin. */
object Geo {
    /** Mean Earth radius in metres (IUGG). */
    const val EARTH_RADIUS_M = 6_371_008.8

    /** Great-circle distance between two coordinates in metres (haversine formula). */
    fun distanceMeters(latitude1: Double, longitude1: Double, latitude2: Double, longitude2: Double): Double {
        val phi1 = Math.toRadians(latitude1)
        val phi2 = Math.toRadians(latitude2)
        val dPhi = Math.toRadians(latitude2 - latitude1)
        val dLambda = Math.toRadians(longitude2 - longitude1)
        val a = sin(dPhi / 2) * sin(dPhi / 2) +
            cos(phi1) * cos(phi2) * sin(dLambda / 2) * sin(dLambda / 2)
        return 2 * EARTH_RADIUS_M * asin(sqrt(a.coerceIn(0.0, 1.0)))
    }

    /** Where a point falls against a straight line from a to b: how far off it, and how far along. */
    data class OnLeg(
        /** Metres from the point to the closest place on the line. */
        val distanceMeters: Double,
        /** Where that closest place is: 0 at a, 1 at b, in between along the line. */
        val fraction: Double,
    )

    /**
     * How far the point (latitude, longitude) is from the straight line between a and b, and
     * where along it the closest place is. Treats the earth as flat around the point, which is
     * accurate to about a metre over a few kilometres: plenty for the legs between fixes and the
     * straight lines of a simplified segment.
     */
    fun onLeg(
        latitude: Double,
        longitude: Double,
        aLatitude: Double,
        aLongitude: Double,
        bLatitude: Double,
        bLongitude: Double,
    ): OnLeg {
        // Metres east (x) and north (y) of the point.
        val metersPerDegLatitude = Math.toRadians(1.0) * EARTH_RADIUS_M
        val metersPerDegLongitude = metersPerDegLatitude * cos(Math.toRadians(latitude))
        val ax = (aLongitude - longitude) * metersPerDegLongitude
        val ay = (aLatitude - latitude) * metersPerDegLatitude
        val bx = (bLongitude - longitude) * metersPerDegLongitude
        val by = (bLatitude - latitude) * metersPerDegLatitude
        val dx = bx - ax
        val dy = by - ay
        val lengthSquared = dx * dx + dy * dy
        val t = if (lengthSquared == 0.0) 0.0 else (-(ax * dx + ay * dy) / lengthSquared).coerceIn(0.0, 1.0)
        return OnLeg(hypot(ax + t * dx, ay + t * dy), t)
    }

    /**
     * How far a point is from a path of points joined by straight lines: the closest of all its
     * lines, or the distance to the only point if the path has one.
     */
    fun distanceToPathMeters(
        latitude: Double,
        longitude: Double,
        pathLatitudes: DoubleArray,
        pathLongitudes: DoubleArray,
    ): Double {
        require(pathLatitudes.size == pathLongitudes.size && pathLatitudes.isNotEmpty()) {
            "A path needs at least one point"
        }
        if (pathLatitudes.size == 1) return distanceMeters(latitude, longitude, pathLatitudes[0], pathLongitudes[0])
        var best = Double.MAX_VALUE
        for (i in 1 until pathLatitudes.size) {
            val d = onLeg(
                latitude,
                longitude,
                pathLatitudes[i - 1],
                pathLongitudes[i - 1],
                pathLatitudes[i],
                pathLongitudes[i],
            ).distanceMeters
            if (d < best) best = d
        }
        return best
    }
}

package com.danielbrog.activitystats.data

import android.content.Context
import androidx.room.AutoMigration
import androidx.room.Database
import androidx.room.RenameColumn
import androidx.room.Room
import androidx.room.RoomDatabase
import androidx.room.migration.AutoMigrationSpec

/**
 * Version history (schemas in app/schemas):
 * 1. activities and track_points.
 * 2. Adds best_efforts. An automatic migration: it only adds a table.
 * 3. Adds activities.elevationGainMeters. Automatic: a new nullable column.
 * 4. Adds track_points.segment, for manual pauses. Automatic: existing points get 0.
 * 5. Adds activities.trackUploaded, for cloud sync. Automatic: existing rides get false.
 * 6. Renames track_points.segment to stretch, freeing "segment" for user-made segments.
 *    Automatic, with [RenamePauseSegmentToStretch]: the values are kept.
 * 7. Adds segments and segment_efforts, and each ride's bounding box (activities.minLat and
 *    so on, renamed in 9). Automatic: new tables, and nullable columns that rides saved before
 *    stay without.
 * 8. Ready for synced and public segments (docs/database/segments.md): segments gains sport,
 *    status and review fields; adds verified_segments and catalog_tiles. Automatic: existing
 *    segments become private ride segments.
 * 9. Names the boxes' columns in full (minLatitude, maxLatitude, minLongitude, maxLongitude) on
 *    activities and verified_segments. Automatic, with [RenameBoxCoordinateColumns]: the values
 *    are kept.
 */
@Database(
    entities = [
        ActivityEntity::class,
        TrackPointEntity::class,
        BestEffortEntity::class,
        SegmentEntity::class,
        SegmentEffortEntity::class,
        VerifiedSegmentEntity::class,
        CatalogTileEntity::class,
    ],
    version = 9,
    exportSchema = true,
    autoMigrations = [
        AutoMigration(from = 1, to = 2),
        AutoMigration(from = 2, to = 3),
        AutoMigration(from = 3, to = 4),
        AutoMigration(from = 4, to = 5),
        AutoMigration(from = 5, to = 6, spec = AppDatabase.RenamePauseSegmentToStretch::class),
        AutoMigration(from = 6, to = 7),
        AutoMigration(from = 7, to = 8),
        AutoMigration(from = 8, to = 9, spec = AppDatabase.RenameBoxCoordinateColumns::class),
    ],
)
abstract class AppDatabase : RoomDatabase() {
    abstract fun activityDao(): ActivityDao
    abstract fun trackPointDao(): TrackPointDao
    abstract fun bestEffortDao(): BestEffortDao
    abstract fun segmentDao(): SegmentDao
    abstract fun verifiedSegmentDao(): VerifiedSegmentDao

    /** Tells the 5 → 6 automatic migration that the column was renamed, not dropped and added. */
    @RenameColumn(tableName = "track_points", fromColumnName = "segment", toColumnName = "stretch")
    class RenamePauseSegmentToStretch : AutoMigrationSpec

    /** Tells the 8 → 9 automatic migration that the box columns were renamed, not dropped and added. */
    @RenameColumn.Entries(
        RenameColumn(tableName = "activities", fromColumnName = "minLat", toColumnName = "minLatitude"),
        RenameColumn(tableName = "activities", fromColumnName = "maxLat", toColumnName = "maxLatitude"),
        RenameColumn(tableName = "activities", fromColumnName = "minLon", toColumnName = "minLongitude"),
        RenameColumn(tableName = "activities", fromColumnName = "maxLon", toColumnName = "maxLongitude"),
        RenameColumn(tableName = "verified_segments", fromColumnName = "minLat", toColumnName = "minLatitude"),
        RenameColumn(tableName = "verified_segments", fromColumnName = "maxLat", toColumnName = "maxLatitude"),
        RenameColumn(tableName = "verified_segments", fromColumnName = "minLon", toColumnName = "minLongitude"),
        RenameColumn(tableName = "verified_segments", fromColumnName = "maxLon", toColumnName = "maxLongitude"),
    )
    class RenameBoxCoordinateColumns : AutoMigrationSpec

    companion object {
        fun create(context: Context): AppDatabase =
            Room.databaseBuilder(context.applicationContext, AppDatabase::class.java, "activity_stats.db")
                .build()
    }
}

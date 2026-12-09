import { tilesOfPoints } from './geohash';
import { decodePolyline, GeoPoint, PolylineFailure } from './polyline';

/**
 * Filing a segment in the public catalogue on approve: its line checked and its tiles worked
 * out (see docs/database/segments.md, "Tiles"), and the rows that make it public. Pure, no AWS
 * calls, so rename, replace and unpublish can build the same rows later.
 */

/** Why a line can't be filed. Approve replies 422 with this as its `reason`. */
export type FilingReason = PolylineFailure | 'path_crosses_antimeridian' | 'too_many_tiles';

/**
 * The 422's `error` for each reason, written for the rider: the admin site offers it as the
 * reject note, which the rider then reads in the app. The only place this wording lives.
 */
export const FILING_MESSAGES: Record<FilingReason, string> = {
  path_too_long: 'This line is too long for a public segment.',
  path_malformed: 'This line could not be read.',
  path_truncated: 'This line is cut off.',
  path_out_of_range: 'This line has points outside the map.',
  path_too_short: 'This line is too short.',
  path_crosses_antimeridian: "This line crosses the 180° meridian, which public segments don't support yet.",
  too_many_tiles: 'This line covers too large an area for a public segment.',
};

export type FilingResult = { ok: true; points: GeoPoint[]; tiles: string[] } | { ok: false; reason: FilingReason };

/**
 * The segment's line, if it can be filed: decoded, no step of more than 180° of longitude
 * between two points (the phone's line maths doesn't wrap at ±180°), and at most `MAX_TILES`
 * tiles. The first fault found is the reason.
 */
export function fileSegment(path: unknown): FilingResult {
  const decoded = decodePolyline(path);
  if (!decoded.ok) return decoded;
  const { points } = decoded;
  for (let i = 1; i < points.length; i++) {
    if (Math.abs(points[i].longitude - points[i - 1].longitude) > 180) {
      return { ok: false, reason: 'path_crosses_antimeridian' };
    }
  }
  const tiles = tilesOfPoints(points);
  // A decoded line is always in range, so `bad_point` can't happen; mapped to be safe.
  if (!tiles.ok) return { ok: false, reason: tiles.reason === 'bad_point' ? 'path_out_of_range' : tiles.reason };
  return { ok: true, points, tiles: tiles.tiles };
}

/** Who approved what, and when: everything the verified row needs besides the segment. */
export interface Approval {
  verifiedSegmentId: string;
  sourceUserId: string;
  sourceSegmentId: string;
  tiles: string[];
  adminId: string;
  now: number;
}

/** A segment item's fields that go public, as stored (the route has checked they are there). */
export interface PublicFields {
  name: string;
  path: string;
  distanceMeters: number;
  sport: string;
}

/**
 * The `VerifiedSegments` row: the segment's public fields frozen at approval, version 1. The
 * only row that names the rider (`sourceUserId`), which is never sent to phones.
 */
export function verifiedRowOf(segment: PublicFields, approval: Approval): Record<string, unknown> {
  return {
    segmentId: approval.verifiedSegmentId,
    name: segment.name,
    path: segment.path,
    distanceMeters: segment.distanceMeters,
    sport: segment.sport,
    tiles: approval.tiles,
    version: 1,
    verifiedAt: approval.now,
    verifiedBy: approval.adminId,
    updatedAt: approval.now,
    sourceUserId: approval.sourceUserId,
    sourceSegmentId: approval.sourceSegmentId,
  };
}

/** What a tile row copies from the verified row: an allow-list, so no user id ever reaches one. */
const TILE_ROW_FIELDS = ['name', 'path', 'distanceMeters', 'sport', 'tiles', 'version', 'updatedAt'] as const;

/** The `PublicSegmentTiles` row filing [verified] under [tile]. */
export function tileRowOf(verified: Record<string, unknown>, tile: string): Record<string, unknown> {
  const picked = Object.fromEntries(TILE_ROW_FIELDS.map((f) => [f, verified[f]]));
  return { tile, segmentId: verified.segmentId, ...picked };
}

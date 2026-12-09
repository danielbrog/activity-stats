import { MAX_PATH_LENGTH } from './segment';

/**
 * Reading a segment's line: Google's encoded polyline at 1e-5 degree precision, the format the
 * app writes (`Polyline.kt`). The line is rider data, so decoding never throws: anything that
 * isn't a whole, in-range line of at least two points gives a fixed reason instead.
 */

export interface GeoPoint {
  latitude: number;
  longitude: number;
}

/** Why a line can't be used. The approve route replies 422 with this as its `reason`. */
export type PolylineFailure = 'path_too_long' | 'path_malformed' | 'path_truncated' | 'path_out_of_range' | 'path_too_short';

/** A segment needs a start and an end, as on the phone (`SegmentPath`). */
export const MIN_PATH_POINTS = 2;

/** Coordinates count in whole 1e-5 degree units (the `E5` names). */
const SCALE = 1e5;
/** ±90 and ±180 degrees in the format's whole units. */
const MAX_LATITUDE_E5 = 90 * SCALE;
const MAX_LONGITUDE_E5 = 180 * SCALE;
/**
 * At most 6 characters a number: 30 bits, more than the largest real step (±360 degrees, 27
 * bits with the sign), and small enough that JavaScript's 32-bit bit operations stay exact.
 */
const MAX_CHUNKS = 6;

/** The characters `segment.ts` accepts on upload, here allowing empty (that is too short). */
const POLYLINE = /^[\x3F-\x7E]*$/;

export type DecodeResult = { ok: true; points: GeoPoint[] } | { ok: false; reason: PolylineFailure };

/**
 * The points of [encoded], decoded as `Polyline.decode` does on the phone. Stricter than the
 * phone: each point must lie within ±90 / ±180 and there must be at least [MIN_PATH_POINTS].
 */
export function decodePolyline(encoded: unknown): DecodeResult {
  // A stored item's `path` isn't typed, so check it is text at all.
  if (typeof encoded !== 'string') return { ok: false, reason: 'path_malformed' };
  if (encoded.length > MAX_PATH_LENGTH) return { ok: false, reason: 'path_too_long' };
  if (!POLYLINE.test(encoded)) return { ok: false, reason: 'path_malformed' };

  let index = 0;
  // A number, or why it couldn't be read. Each character holds 5 bits, lowest first; 0x20
  // means another character follows. The lowest bit of the result is the sign.
  const readNumber = (): number | 'path_truncated' | 'path_malformed' => {
    let result = 0;
    for (let chunk = 0; chunk < MAX_CHUNKS; chunk++) {
      if (index >= encoded.length) return 'path_truncated';
      const b = encoded.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << (5 * chunk);
      if (b < 0x20) return result & 1 ? ~(result >> 1) : result >> 1;
    }
    return 'path_malformed';
  };

  // Point by point, so the reason given is the first fault along the line.
  const points: GeoPoint[] = [];
  let latitudeE5 = 0;
  let longitudeE5 = 0;
  while (index < encoded.length) {
    const deltaLatitudeE5 = readNumber();
    if (typeof deltaLatitudeE5 !== 'number') return { ok: false, reason: deltaLatitudeE5 };
    const deltaLongitudeE5 = readNumber();
    if (typeof deltaLongitudeE5 !== 'number') return { ok: false, reason: deltaLongitudeE5 };
    latitudeE5 += deltaLatitudeE5;
    longitudeE5 += deltaLongitudeE5;
    if (Math.abs(latitudeE5) > MAX_LATITUDE_E5 || Math.abs(longitudeE5) > MAX_LONGITUDE_E5) {
      return { ok: false, reason: 'path_out_of_range' };
    }
    points.push({ latitude: latitudeE5 / SCALE, longitude: longitudeE5 / SCALE });
  }
  if (points.length < MIN_PATH_POINTS) return { ok: false, reason: 'path_too_short' };
  return { ok: true, points };
}

import type { GeoPoint } from './polyline';

/**
 * Geohash cells and the catalogue's tiles. The exact rule is written out in
 * docs/database/segments.md ("Tiles"); the phone copies it, and both sides are checked against
 * testdata/geo.json, so a segment's tiles are the same wherever they are worked out.
 */

/** Tiles are 4-character geohashes: about 39 × 20 km at the equator. */
export const TILE_LENGTH = 4;
/** The most tiles one verified segment may be filed under; approve replies 422 above it. */
export const MAX_TILES = 20;

const BASE32 = '0123456789bcdefghjkmnpqrstuvwxyz';
const MAX_LENGTH = 12;

/**
 * Which of the 2^[bits] cells [value] falls in, counting from [min]: halve the range [bits]
 * times, taking the upper half when the value is at or above the middle. So a cell holds its
 * lower edge but not its upper one, and [max] itself falls in the last cell. The middles are
 * exact in floating point, so every platform gets the same answer.
 */
function cellIndex(value: number, min: number, max: number, bits: number): number {
  let lo = min;
  let hi = max;
  let index = 0;
  for (let i = 0; i < bits; i++) {
    const mid = (lo + hi) / 2;
    if (value >= mid) {
      index = index * 2 + 1;
      lo = mid;
    } else {
      index = index * 2;
      hi = mid;
    }
  }
  return index;
}

/** Longitude takes the first bit and every other one after it, so it gets the odd one out. */
const longitudeBitsOf = (length: number) => Math.ceil((5 * length) / 2);
const latitudeBitsOf = (length: number) => Math.floor((5 * length) / 2);

/**
 * The name of the cell with longitude index [longitudeIndex] and latitude index
 * [latitudeIndex]: bits interleaved, longitude first.
 */
function nameOf(longitudeIndex: number, latitudeIndex: number, length: number): string {
  let longitudeBitsLeft = longitudeBitsOf(length);
  let latitudeBitsLeft = latitudeBitsOf(length);
  let name = '';
  let group = 0;
  for (let bit = 0; bit < 5 * length; bit++) {
    const fromLongitude = bit % 2 === 0;
    const b = fromLongitude
      ? Math.floor(longitudeIndex / 2 ** --longitudeBitsLeft) % 2
      : Math.floor(latitudeIndex / 2 ** --latitudeBitsLeft) % 2;
    group = group * 2 + b;
    if (bit % 5 === 4) {
      name += BASE32[group];
      group = 0;
    }
  }
  return name;
}

const isLatitude = (v: number) => Number.isFinite(v) && v >= -90 && v <= 90;
const isLongitude = (v: number) => Number.isFinite(v) && v >= -180 && v <= 180;

/** The standard geohash of a point, [length] characters long (1 to [MAX_LENGTH]). */
export function encodeGeohash(latitude: number, longitude: number, length: number): string {
  if (!Number.isInteger(length) || length < 1 || length > MAX_LENGTH) {
    throw new RangeError(`Geohash length must be 1 to ${MAX_LENGTH}`);
  }
  if (!isLatitude(latitude) || !isLongitude(longitude)) throw new RangeError('Not a coordinate');
  const longitudeIndex = cellIndex(longitude, -180, 180, longitudeBitsOf(length));
  return nameOf(longitudeIndex, cellIndex(latitude, -90, 90, latitudeBitsOf(length)), length);
}

export type TilesResult =
  | { ok: true; tiles: string[] }
  | { ok: false; reason: 'bad_point' | 'too_many_tiles' };

/**
 * How far round each point a segment is filed: 0.0005 degrees of latitude, over 55 m, more
 * than the 25 m a ride may be from a segment and still match it.
 */
export const MARGIN_DEGREES = 0.0005;

/**
 * The corners of a square [MARGIN_DEGREES] round a point, wider in longitude away from the
 * equator, clamped to the world. The square is far smaller than a tile, so the tiles its
 * corners are in are every tile it touches.
 */
export function marginCorners({ latitude, longitude }: GeoPoint): GeoPoint[] {
  const cos = Math.max(Math.cos(((Math.abs(latitude) + MARGIN_DEGREES) * Math.PI) / 180), 0.01);
  const marginLongitude = MARGIN_DEGREES / cos;
  const latitudes = [Math.max(latitude - MARGIN_DEGREES, -90), Math.min(latitude + MARGIN_DEGREES, 90)];
  const longitudes = [Math.max(longitude - marginLongitude, -180), Math.min(longitude + marginLongitude, 180)];
  return latitudes.flatMap((cornerLatitude) =>
    longitudes.map((cornerLongitude) => ({ latitude: cornerLatitude, longitude: cornerLongitude })),
  );
}

/**
 * A segment's tiles: the tile of each [marginCorners] corner of each of its line's [points],
 * each tile once, sorted. More than [maxTiles] is refused. So a ride whose fix is within 25 m
 * of any point of the segment has that fix's own tile among these, and the phone only has to
 * ask for the tile of each fix.
 */
export function tilesOfPoints(points: readonly GeoPoint[], maxTiles: number = MAX_TILES): TilesResult {
  if (points.length === 0) return { ok: false, reason: 'bad_point' };
  const tiles = new Set<string>();
  for (const point of points) {
    if (!isLatitude(point.latitude) || !isLongitude(point.longitude)) return { ok: false, reason: 'bad_point' };
    for (const corner of marginCorners(point)) tiles.add(encodeGeohash(corner.latitude, corner.longitude, TILE_LENGTH));
    if (tiles.size > maxTiles) return { ok: false, reason: 'too_many_tiles' };
  }
  return { ok: true, tiles: [...tiles].sort() };
}

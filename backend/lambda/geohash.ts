import type { LatLon } from './polyline';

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
const lonBitsOf = (length: number) => Math.ceil((5 * length) / 2);
const latBitsOf = (length: number) => Math.floor((5 * length) / 2);

/** The name of the cell with longitude index [ix] and latitude index [iy]: bits interleaved, lon first. */
function nameOf(ix: number, iy: number, length: number): string {
  let lonLeft = lonBitsOf(length);
  let latLeft = latBitsOf(length);
  let name = '';
  let group = 0;
  for (let bit = 0; bit < 5 * length; bit++) {
    const fromLon = bit % 2 === 0;
    const b = fromLon ? Math.floor(ix / 2 ** --lonLeft) % 2 : Math.floor(iy / 2 ** --latLeft) % 2;
    group = group * 2 + b;
    if (bit % 5 === 4) {
      name += BASE32[group];
      group = 0;
    }
  }
  return name;
}

const isLat = (v: number) => Number.isFinite(v) && v >= -90 && v <= 90;
const isLon = (v: number) => Number.isFinite(v) && v >= -180 && v <= 180;

/** The standard geohash of a point, [length] characters long (1 to [MAX_LENGTH]). */
export function encodeGeohash(lat: number, lon: number, length: number): string {
  if (!Number.isInteger(length) || length < 1 || length > MAX_LENGTH) {
    throw new RangeError(`Geohash length must be 1 to ${MAX_LENGTH}`);
  }
  if (!isLat(lat) || !isLon(lon)) throw new RangeError('Not a coordinate');
  return nameOf(cellIndex(lon, -180, 180, lonBitsOf(length)), cellIndex(lat, -90, 90, latBitsOf(length)), length);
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
export function marginCorners({ lat, lon }: LatLon): LatLon[] {
  const cos = Math.max(Math.cos(((Math.abs(lat) + MARGIN_DEGREES) * Math.PI) / 180), 0.01);
  const dLon = MARGIN_DEGREES / cos;
  const lats = [Math.max(lat - MARGIN_DEGREES, -90), Math.min(lat + MARGIN_DEGREES, 90)];
  const lons = [Math.max(lon - dLon, -180), Math.min(lon + dLon, 180)];
  return lats.flatMap((cLat) => lons.map((cLon) => ({ lat: cLat, lon: cLon })));
}

/**
 * A segment's tiles: the tile of each [marginCorners] corner of each of its line's [points],
 * each tile once, sorted. More than [maxTiles] is refused. So a ride whose fix is within 25 m
 * of any point of the segment has that fix's own tile among these, and the phone only has to
 * ask for the tile of each fix.
 */
export function tilesOfPoints(points: readonly LatLon[], maxTiles: number = MAX_TILES): TilesResult {
  if (points.length === 0) return { ok: false, reason: 'bad_point' };
  const tiles = new Set<string>();
  for (const point of points) {
    if (!isLat(point.lat) || !isLon(point.lon)) return { ok: false, reason: 'bad_point' };
    for (const corner of marginCorners(point)) tiles.add(encodeGeohash(corner.lat, corner.lon, TILE_LENGTH));
    if (tiles.size > maxTiles) return { ok: false, reason: 'too_many_tiles' };
  }
  return { ok: true, tiles: [...tiles].sort() };
}

import { readFileSync } from 'fs';
import { join } from 'path';
import { encodeGeohash, MAX_TILES, TILE_LENGTH, tilesOfPoints } from '../lambda/geohash';
import { decodePolyline } from '../lambda/polyline';

/** The shared test data the phone will check its own code against too. */
const geo = JSON.parse(readFileSync(join(__dirname, '../../testdata/geo.json'), 'utf8')) as {
  tileLength: number;
  points: { name: string; latitude: number; longitude: number; length: number; geohash: string }[];
  polylines: { name: string; encoded: string; tiles: string[] }[];
};

/** One 4-character cell: 360 / 2^10 degrees wide and 180 / 2^10 tall. */
const W = 360 / 1024;
const H = 180 / 1024;

describe('encodeGeohash', () => {
  it('uses the shared tile length', () => {
    expect(geo.tileLength).toBe(TILE_LENGTH);
  });

  it.each(geo.points.map((p) => [p.name, p] as const))('matches the shared point: %s', (_, p) => {
    expect(encodeGeohash(p.latitude, p.longitude, p.length)).toBe(p.geohash);
  });

  it('reads -0.0 from the shared data with its sign', () => {
    expect(Object.is(geo.points.find((p) => p.name.startsWith('negative zero'))?.latitude, -0)).toBe(true);
  });

  it.each([
    [0, 0, 0],
    [0, 0, 13],
    [0, 0, 2.5],
    [90.0001, 0, 4],
    [0, -180.0001, 4],
    [NaN, 0, 4],
    [0, Infinity, 4],
  ])('refuses latitude %p, longitude %p, length %p', (latitude, longitude, length) => {
    expect(() => encodeGeohash(latitude, longitude, length)).toThrow(RangeError);
  });
});

describe('tilesOfPoints', () => {
  it.each(geo.polylines.map((l) => [l.name, l] as const))('matches the shared line: %s', (_, line) => {
    const decoded = decodePolyline(line.encoded);
    if (!decoded.ok) throw new Error(decoded.reason);
    expect(tilesOfPoints(decoded.points)).toEqual({ ok: true, tiles: line.tiles });
  });

  it('files a point within the margin of a tile edge on both sides, near the pole as well', () => {
    const tiles = (latitude: number, longitude: number) => {
      const result = tilesOfPoints([{ latitude, longitude }]);
      return result.ok ? result.tiles.length : 0;
    };
    // 0.0004 degrees is about 44 m: inside the margin; 0.0006 is outside it.
    expect(tiles(-90 + 754 * H - 0.0004, 20.5 * W)).toBe(2);
    expect(tiles(-90 + 754 * H - 0.0006, 20.5 * W)).toBe(1);
    expect(tiles(80, -180 + 300 * W + 0.002)).toBe(2); // ~39 m east of an edge at 80°N
    expect(tiles(90, 180)).toBe(1); // clamped to the world
  });

  /** One point in each of [n] cells along a row, away from their edges. */
  const pointsInCells = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ latitude: 10.5 * H, longitude: (20.5 + i) * W }));

  it(`allows ${MAX_TILES} tiles and refuses one more`, () => {
    const twenty = tilesOfPoints(pointsInCells(MAX_TILES));
    expect(twenty.ok && twenty.tiles.length).toBe(MAX_TILES);
    expect(tilesOfPoints(pointsInCells(MAX_TILES + 1))).toEqual({ ok: false, reason: 'too_many_tiles' });
  });

  it.each([
    ['no points', []],
    ['latitude 91', [{ latitude: 91, longitude: 0 }]],
    ['NaN', [{ latitude: 0, longitude: 0 }, { latitude: 0, longitude: NaN }]],
  ])('refuses %s', (_, points) => {
    expect(tilesOfPoints(points)).toEqual({ ok: false, reason: 'bad_point' });
  });

  it('lists tiles sorted', () => {
    const result = tilesOfPoints([...pointsInCells(3)].reverse());
    expect(result.ok && result.tiles).toEqual(result.ok && [...result.tiles].sort());
  });
});

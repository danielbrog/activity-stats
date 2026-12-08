import { readFileSync } from 'fs';
import { join } from 'path';
import { encodeGeohash, MAX_TILES, TILE_LENGTH, tilesOfBox, tilesOfPoints } from '../lambda/geohash';
import { decodePolyline, type Box } from '../lambda/polyline';

/** The shared test data the phone will check its own code against too. */
const geo = JSON.parse(readFileSync(join(__dirname, '../../testdata/geo.json'), 'utf8')) as {
  tileLength: number;
  points: { name: string; lat: number; lon: number; length: number; geohash: string }[];
  boxes: ({ name: string; tiles: string[] } & Box)[];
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
    expect(encodeGeohash(p.lat, p.lon, p.length)).toBe(p.geohash);
  });

  it('reads -0.0 from the shared data with its sign', () => {
    expect(Object.is(geo.points.find((p) => p.name.startsWith('negative zero'))?.lat, -0)).toBe(true);
  });

  it.each([
    [0, 0, 0],
    [0, 0, 13],
    [0, 0, 2.5],
    [90.0001, 0, 4],
    [0, -180.0001, 4],
    [NaN, 0, 4],
    [0, Infinity, 4],
  ])('refuses lat %p, lon %p, length %p', (lat, lon, length) => {
    expect(() => encodeGeohash(lat, lon, length)).toThrow(RangeError);
  });
});

describe('tilesOfPoints', () => {
  it.each(geo.polylines.map((l) => [l.name, l] as const))('matches the shared line: %s', (_, line) => {
    const decoded = decodePolyline(line.encoded);
    if (!decoded.ok) throw new Error(decoded.reason);
    expect(tilesOfPoints(decoded.points)).toEqual({ ok: true, tiles: line.tiles });
  });

  it('files a point within the margin of a tile edge on both sides, near the pole as well', () => {
    const tiles = (lat: number, lon: number) => {
      const result = tilesOfPoints([{ lat, lon }]);
      return result.ok ? result.tiles.length : 0;
    };
    // 0.0004 degrees is about 44 m: inside the margin; 0.0006 is outside it.
    expect(tiles(-90 + 754 * H - 0.0004, 20.5 * W)).toBe(2);
    expect(tiles(-90 + 754 * H - 0.0006, 20.5 * W)).toBe(1);
    expect(tiles(80, -180 + 300 * W + 0.002)).toBe(2); // ~39 m east of an edge at 80°N
    expect(tiles(90, 180)).toBe(1); // clamped to the world
  });

  /** One point in each of [n] cells along a row, away from their edges. */
  const pointsInCells = (n: number) => Array.from({ length: n }, (_, i) => ({ lat: 10.5 * H, lon: (20.5 + i) * W }));

  it(`allows ${MAX_TILES} tiles and refuses one more`, () => {
    const twenty = tilesOfPoints(pointsInCells(MAX_TILES));
    expect(twenty.ok && twenty.tiles.length).toBe(MAX_TILES);
    expect(tilesOfPoints(pointsInCells(MAX_TILES + 1))).toEqual({ ok: false, reason: 'too_many_tiles' });
  });

  it.each([
    ['no points', []],
    ['latitude 91', [{ lat: 91, lon: 0 }]],
    ['NaN', [{ lat: 0, lon: 0 }, { lat: 0, lon: NaN }]],
  ])('refuses %s', (_, points) => {
    expect(tilesOfPoints(points)).toEqual({ ok: false, reason: 'bad_point' });
  });
});

describe('tilesOfBox', () => {
  it.each(geo.boxes.map((b) => [b.name, b] as const))('matches the shared box: %s', (_, b) => {
    expect(tilesOfBox(b)).toEqual({ ok: true, tiles: b.tiles });
  });

  /** A box over [across] × [up] whole cells, kept just inside their upper edges. */
  const cellsBox = (across: number, up: number): Box => ({
    minLat: 10 * H,
    maxLat: (10 + up) * H - 1e-9,
    minLon: 20 * W,
    maxLon: (20 + across) * W - 1e-9,
  });

  it(`allows ${MAX_TILES} tiles and refuses one more`, () => {
    const twenty = tilesOfBox(cellsBox(4, 5));
    expect(twenty.ok && twenty.tiles.length).toBe(MAX_TILES);
    expect(tilesOfBox(cellsBox(3, 7))).toEqual({ ok: false, reason: 'too_many_tiles' });
  });

  it('takes no cap when given Infinity', () => {
    const result = tilesOfBox(cellsBox(7, 3), Infinity);
    expect(result.ok && result.tiles.length).toBe(21);
  });

  it('refuses a box the size of the world without listing its tiles', () => {
    const started = Date.now();
    expect(tilesOfBox({ minLat: -90, maxLat: 90, minLon: -180, maxLon: 180 })).toEqual({ ok: false, reason: 'too_many_tiles' });
    // Listing its million tiles would take far longer than this.
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('refuses a short line across ±180 degrees, whose box spans the world the other way', () => {
    expect(tilesOfBox({ minLat: 10, maxLat: 10.01, minLon: -179.99, maxLon: 179.99 })).toEqual({
      ok: false,
      reason: 'too_many_tiles',
    });
  });

  it.each([
    ['NaN', { minLat: NaN, maxLat: 1, minLon: 0, maxLon: 1 }],
    ['Infinity', { minLat: 0, maxLat: 1, minLon: 0, maxLon: Infinity }],
    ['min above max', { minLat: 2, maxLat: 1, minLon: 0, maxLon: 1 }],
    ['latitude 91', { minLat: 0, maxLat: 91, minLon: 0, maxLon: 1 }],
    ['longitude -181', { minLat: 0, maxLat: 1, minLon: -181, maxLon: 1 }],
  ])('refuses a bad box: %s', (_, box) => {
    expect(tilesOfBox(box)).toEqual({ ok: false, reason: 'bad_box' });
  });

  it('lists tiles sorted, each the geohash of a point inside it', () => {
    const result = tilesOfBox(cellsBox(3, 2));
    if (!result.ok) throw new Error(result.reason);
    expect(result.tiles).toEqual([...result.tiles].sort());
    expect(result.tiles).toContain(encodeGeohash(10.5 * H, 20.5 * W, TILE_LENGTH));
    expect(result.tiles).toContain(encodeGeohash(11.5 * H, 22.5 * W, TILE_LENGTH));
  });
});

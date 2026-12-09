import { encodePolyline } from './helpers';
import { tilesOfPoints } from '../lambda/geohash';
import { decodePolyline } from '../lambda/polyline';
import { FILING_MESSAGES, FilingReason, fileSegment, tileRowOf, verifiedRowOf } from '../lambda/filing';

const LINE = [
  { latitude: 51.5, longitude: -0.12 },
  { latitude: 51.51, longitude: -0.11 },
];

describe('fileSegment', () => {
  test('files a good line under the tiles of its points', () => {
    const path = encodePolyline(LINE);
    const result = fileSegment(path);
    const points = (decodePolyline(path) as { points: typeof LINE }).points;
    expect(result).toEqual({ ok: true, points, tiles: (tilesOfPoints(points) as { tiles: string[] }).tiles });
  });

  test.each([
    ['path_malformed', 42],
    ['path_malformed', 'has space'],
    ['path_too_long', '?'.repeat(50_001)],
    ['path_truncated', '_p~iF'],
    ['path_too_short', encodePolyline([LINE[0]])],
    ['path_out_of_range', encodePolyline([{ latitude: 0, longitude: 0 }, { latitude: 91, longitude: 0 }])],
  ])('refuses with %s', (reason, path) => {
    expect(fileSegment(path)).toEqual({ ok: false, reason });
  });

  test('allows a step of exactly 180° of longitude, refuses one past it', () => {
    // Points are filed only round themselves, so two far points are just 8 tiles.
    expect(fileSegment(encodePolyline([{ latitude: 0, longitude: -90 }, { latitude: 0, longitude: 90 }])).ok).toBe(true);
    const across = [{ latitude: 0, longitude: 90 }, { latitude: 0, longitude: -90.00001 }];
    expect(fileSegment(encodePolyline(across))).toEqual({ ok: false, reason: 'path_crosses_antimeridian' });
  });

  test('refuses a line over 20 tiles', () => {
    const long = Array.from({ length: 30 }, (_, i) => ({ latitude: 51 + i * 0.2, longitude: 0 }));
    expect(fileSegment(encodePolyline(long))).toEqual({ ok: false, reason: 'too_many_tiles' });
  });

  test('gives the first fault: a crossing is found before the tile count', () => {
    const across = [{ latitude: 0, longitude: 179.99 }, { latitude: 0, longitude: -179.99 }, ...LINE];
    expect(fileSegment(encodePolyline(across))).toEqual({ ok: false, reason: 'path_crosses_antimeridian' });
  });
});

describe('FILING_MESSAGES', () => {
  test('has short rider-facing text for every reason', () => {
    const reasons: FilingReason[] = [
      'path_too_long',
      'path_malformed',
      'path_truncated',
      'path_out_of_range',
      'path_too_short',
      'path_crosses_antimeridian',
      'too_many_tiles',
    ];
    expect(Object.keys(FILING_MESSAGES).sort()).toEqual([...reasons].sort());
    for (const message of Object.values(FILING_MESSAGES)) {
      expect(message.length).toBeGreaterThan(0);
      expect(message.length).toBeLessThan(200);
      expect(message).not.toMatch(/_/);
    }
  });
});

describe('rows', () => {
  const segment = { name: 'Hill', path: 'abc', distanceMeters: 1_240, sport: 'ride' };
  const approval = {
    verifiedSegmentId: 'v-1',
    sourceUserId: 'rider',
    sourceSegmentId: 's-1',
    tiles: ['gcpu', 'gcpv'],
    adminId: 'admin',
    now: 5,
  };

  test('the verified row is version 1 and names the rider', () => {
    expect(verifiedRowOf({ ...segment, userId: 'rider', syncedAt: 9 } as typeof segment, approval)).toEqual({
      segmentId: 'v-1',
      name: 'Hill',
      path: 'abc',
      distanceMeters: 1_240,
      sport: 'ride',
      tiles: ['gcpu', 'gcpv'],
      version: 1,
      verifiedAt: 5,
      verifiedBy: 'admin',
      updatedAt: 5,
      sourceUserId: 'rider',
      sourceSegmentId: 's-1',
    });
  });

  test('a tile row carries the public fields only, never who', () => {
    const row = tileRowOf(verifiedRowOf(segment, approval), 'gcpv');
    expect(row).toEqual({
      tile: 'gcpv',
      segmentId: 'v-1',
      name: 'Hill',
      path: 'abc',
      distanceMeters: 1_240,
      sport: 'ride',
      tiles: ['gcpu', 'gcpv'],
      version: 1,
      updatedAt: 5,
    });
  });
});

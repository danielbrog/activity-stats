import { readFileSync } from 'fs';
import { join } from 'path';
import { decodePolyline } from '../lambda/polyline';
import { MAX_PATH_LENGTH } from '../lambda/segment';

/** The shared test data the phone will check its own code against too. */
const geo = JSON.parse(readFileSync(join(__dirname, '../../testdata/geo.json'), 'utf8')) as {
  polylines: { name: string; encoded: string; points: [number, number][] }[];
};

/** Encodes one signed number, for building inputs the fixture doesn't hold. */
function encodeNumber(value: number): string {
  let v = value < 0 ? ~(value * 2) : value * 2;
  let out = '';
  while (v >= 0x20) {
    out += String.fromCharCode((0x20 | (v & 0x1f)) + 63);
    v = Math.floor(v / 32);
  }
  return out + String.fromCharCode(v + 63);
}
const encodePoints = (units: [number, number][]) => {
  let previousLatitudeE5 = 0;
  let previousLongitudeE5 = 0;
  return units
    .map(([latitudeE5, longitudeE5]) => {
      const s = encodeNumber(latitudeE5 - previousLatitudeE5) + encodeNumber(longitudeE5 - previousLongitudeE5);
      previousLatitudeE5 = latitudeE5;
      previousLongitudeE5 = longitudeE5;
      return s;
    })
    .join('');
};

describe('decodePolyline', () => {
  it.each(geo.polylines.map((l) => [l.name, l] as const))('decodes the shared line: %s', (_, line) => {
    const result = decodePolyline(line.encoded);
    expect(result).toEqual({ ok: true, points: line.points.map(([latitude, longitude]) => ({ latitude, longitude })) });
  });

  it('accepts ±90 and ±180 exactly and refuses one unit beyond', () => {
    expect(decodePolyline(encodePoints([[9_000_000, 18_000_000], [-9_000_000, -18_000_000]])).ok).toBe(true);
    expect(decodePolyline(encodePoints([[9_000_001, 0], [0, 0]]))).toEqual({ ok: false, reason: 'path_out_of_range' });
    expect(decodePolyline(encodePoints([[0, 0], [0, -18_000_001]]))).toEqual({ ok: false, reason: 'path_out_of_range' });
  });

  it('refuses a line that walks out of range one step at a time', () => {
    const steps: [number, number][] = [0, 1, 2, 3].map((i) => [i * 3_100_000, 0]);
    expect(decodePolyline(encodePoints(steps))).toEqual({ ok: false, reason: 'path_out_of_range' });
  });

  it.each([
    ['empty', '', 'path_too_short'],
    ['one point', '??', 'path_too_short'],
    ['a latitude with no longitude', '????_p~iF', 'path_truncated'],
    ['a number cut off', '???_', 'path_truncated'],
    ['a number of 7 characters', '??' + '_'.repeat(6) + '?' + '?', 'path_malformed'],
    ['a character below ?', '??>?', 'path_malformed'],
    ['a character above ~', '??\x7f?', 'path_malformed'],
    ['a space', '?? ?', 'path_malformed'],
    ['a character outside ASCII', '??é?', 'path_malformed'],
    ['a line break at the end', '????\n', 'path_malformed'],
    ['something other than text', undefined, 'path_malformed'],
  ])('refuses %s', (_, encoded, reason) => {
    expect(decodePolyline(encoded)).toEqual({ ok: false, reason });
  });

  it('refuses a line longer than a segment may be', () => {
    expect(decodePolyline('?'.repeat(MAX_PATH_LENGTH + 2))).toEqual({ ok: false, reason: 'path_too_long' });
  });

  it('decodes a line of the greatest length allowed', () => {
    const result = decodePolyline('?'.repeat(MAX_PATH_LENGTH));
    expect(result.ok && result.points.length).toBe(MAX_PATH_LENGTH / 2);
  });
});

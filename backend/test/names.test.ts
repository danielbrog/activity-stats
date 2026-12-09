import { readFileSync } from 'fs';
import { join } from 'path';
import { cleanName } from '../lambda/segment';

const fixture = JSON.parse(readFileSync(join(__dirname, '../../testdata/names.json'), 'utf8')) as {
  names: { case: string; input: string; expected: string }[];
};

describe('cleanName', () => {
  test.each(fixture.names.map((n) => [n.case, n.input, n.expected]))('%s', (_, input, expected) => {
    expect(cleanName(input)).toBe(expected);
  });

  test.each([undefined, null, 7, {}, ['Hill']])('a name that is not text (%p) is empty', (raw) => {
    expect(cleanName(raw)).toBe('');
  });

  test('a name of only tabs and line breaks is empty', () => {
    expect(cleanName('\t'.repeat(30) + '\n'.repeat(30))).toBe('');
  });

  test('never makes a name longer', () => {
    for (const { input } of fixture.names) expect(cleanName(input).length).toBeLessThanOrEqual(input.length);
  });
});

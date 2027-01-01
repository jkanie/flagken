import { describe, expect, it } from 'vitest';
import { bucketFor, clauseMatches, evaluateFlag, pickFromRollout, toTime } from '../src/index.js';
import type { FlagConfig } from '../src/index.js';

function flag(overrides: Partial<FlagConfig> = {}): FlagConfig {
  return {
    key: 'new-checkout',
    kind: 'boolean',
    variations: [{ value: false }, { value: true }],
    version: 1,
    on: true,
    killed: false,
    offVariation: 0,
    fallthrough: { variation: 0 },
    targets: [],
    rules: [],
    ...overrides,
  };
}

describe('evaluateFlag order', () => {
  it('returns the fallback when the flag is missing', () => {
    const result = evaluateFlag(undefined, { key: 'u_1' }, 'fallback');
    expect(result).toEqual({ value: 'fallback', variation: null, reason: { kind: 'ERROR', errorKind: 'FLAG_NOT_FOUND' } });
  });

  it('serves the off variation when the flag is off', () => {
    const result = evaluateFlag(flag({ on: false, fallthrough: { variation: 1 } }), { key: 'u_1' }, true);
    expect(result).toMatchObject({ value: false, variation: 0, reason: { kind: 'OFF' } });
  });

  it('lets the kill switch win over on, targets and rules', () => {
    const result = evaluateFlag(
      flag({ killed: true, targets: [{ variation: 1, values: ['u_1'] }], fallthrough: { variation: 1 } }),
      { key: 'u_1' },
      true,
    );
    expect(result).toMatchObject({ value: false, reason: { kind: 'KILLED' } });
  });

  it('checks individual targets before rules', () => {
    const result = evaluateFlag(
      flag({
        targets: [{ variation: 1, values: ['u_vip'] }],
        rules: [{ id: 'r1', clauses: [{ attribute: 'key', op: 'in', values: ['u_vip'] }], serve: { variation: 0 } }],
      }),
      { key: 'u_vip' },
      false,
    );
    expect(result).toMatchObject({ value: true, reason: { kind: 'TARGET_MATCH' } });
  });

  it('takes the first rule whose conditions all match', () => {
    const f = flag({
      kind: 'string',
      variations: [{ value: 'classic' }, { value: 'semantic' }, { value: 'hybrid' }],
      rules: [
        {
          id: 'ca-beta',
          clauses: [
            { attribute: 'country', op: 'in', values: ['CA'] },
            { attribute: 'plan', op: 'in', values: ['beta'] },
          ],
          serve: { variation: 2 },
        },
        { id: 'ca', clauses: [{ attribute: 'country', op: 'in', values: ['CA', 'NZ'] }], serve: { variation: 1 } },
      ],
    });
    expect(evaluateFlag(f, { key: 'u_1', country: 'CA', plan: 'beta' }, 'x')).toMatchObject({
      value: 'hybrid',
      reason: { kind: 'RULE_MATCH', ruleId: 'ca-beta', ruleIndex: 0 },
    });
    expect(evaluateFlag(f, { key: 'u_1', country: 'NZ' }, 'x')).toMatchObject({
      value: 'semantic',
      reason: { kind: 'RULE_MATCH', ruleId: 'ca', ruleIndex: 1 },
    });
    expect(evaluateFlag(f, { key: 'u_1', country: 'FR' }, 'x')).toMatchObject({
      value: 'classic',
      reason: { kind: 'FALLTHROUGH' },
    });
  });

  it('ignores a rule without conditions', () => {
    const f = flag({ rules: [{ id: 'empty', clauses: [], serve: { variation: 1 } }] });
    expect(evaluateFlag(f, { key: 'u_1' }, true).reason.kind).toBe('FALLTHROUGH');
  });

  it('reports a malformed flag when a variation index is out of range', () => {
    const result = evaluateFlag(flag({ fallthrough: { variation: 7 } }), { key: 'u_1' }, true);
    expect(result).toEqual({ value: true, variation: null, reason: { kind: 'ERROR', errorKind: 'MALFORMED_FLAG' } });
  });
});

describe('rollouts', () => {
  const rollout = {
    variations: [
      { variation: 0, weight: 7500 },
      { variation: 1, weight: 2500 },
    ],
  };

  it('serves the variation whose bucket range holds the user', () => {
    // u_7f3a9c is in bucket 6505 of new-checkout, below 7,500, so it gets variation 0.
    expect(bucketFor('new-checkout', 'u_7f3a9c')).toBe(6505);
    expect(pickFromRollout('new-checkout', rollout, { key: 'u_7f3a9c' })).toEqual({ variation: 0, bucket: 6505 });
    const result = evaluateFlag(flag({ fallthrough: { rollout } }), { key: 'u_7f3a9c' }, true);
    expect(result).toMatchObject({ value: false, reason: { kind: 'FALLTHROUGH', bucket: 6505 } });
  });

  it('puts close to 25% of 20,000 users in a 25% rollout', () => {
    let on = 0;
    for (let i = 0; i < 20_000; i++) {
      if (evaluateFlag(flag({ fallthrough: { rollout } }), { key: `u_${i}` }, false).value === true) on++;
    }
    expect(on / 20_000).toBeGreaterThan(0.24);
    expect(on / 20_000).toBeLessThan(0.26);
  });

  it('keeps users who were in a rollout when the rollout grows', () => {
    const at = (weight: number) => ({
      variations: [
        { variation: 1, weight },
        { variation: 0, weight: 10_000 - weight },
      ],
    });
    for (let i = 0; i < 2000; i++) {
      const context = { key: `u_${i}` };
      if (pickFromRollout('grow', at(1000), context).variation === 1) {
        expect(pickFromRollout('grow', at(5000), context).variation).toBe(1);
      }
    }
  });

  it('buckets by another attribute when asked', () => {
    const byOrg = { ...rollout, bucketBy: 'org' };
    const a = pickFromRollout('new-checkout', byOrg, { key: 'u_1', org: 'org_42' });
    const b = pickFromRollout('new-checkout', byOrg, { key: 'u_2', org: 'org_42' });
    expect(a).toEqual(b);
    expect(a.bucket).toBe(bucketFor('new-checkout', 'org_42'));
  });

  it('uses bucket 0 when the bucketBy attribute is missing', () => {
    expect(pickFromRollout('new-checkout', { ...rollout, bucketBy: 'org' }, { key: 'u_1' })).toEqual({
      variation: 0,
      bucket: 0,
    });
  });

  it('serves 100% and 0% exactly', () => {
    const all = {
      variations: [
        { variation: 1, weight: 10_000 },
        { variation: 0, weight: 0 },
      ],
    };
    for (let i = 0; i < 500; i++) expect(pickFromRollout('x', all, { key: `u_${i}` }).variation).toBe(1);
  });
});

describe('clauseMatches', () => {
  const context = { key: 'u_1', country: 'CA', age: 34, tags: ['beta', 'staff'], joined: '2026-03-01T00:00:00Z', email: null };

  it.each([
    [{ attribute: 'country', op: 'in', values: ['CA', 'NZ'] }, true],
    [{ attribute: 'country', op: 'in', values: ['FR'] }, false],
    [{ attribute: 'country', op: 'in', values: ['CA'], negate: true }, false],
    [{ attribute: 'country', op: 'in', values: ['FR'], negate: true }, true],
    [{ attribute: 'tags', op: 'in', values: ['beta'] }, true],
    [{ attribute: 'country', op: 'contains', values: ['A'] }, true],
    [{ attribute: 'country', op: 'startsWith', values: ['C'] }, true],
    [{ attribute: 'country', op: 'endsWith', values: ['Z'] }, false],
    [{ attribute: 'age', op: 'lt', values: [35] }, true],
    [{ attribute: 'age', op: 'lte', values: [34] }, true],
    [{ attribute: 'age', op: 'gt', values: [34] }, false],
    [{ attribute: 'age', op: 'gte', values: [34] }, true],
    [{ attribute: 'age', op: 'gt', values: ['30'] }, false],
    [{ attribute: 'joined', op: 'before', values: ['2026-06-01T00:00:00Z'] }, true],
    [{ attribute: 'joined', op: 'after', values: ['2026-06-01T00:00:00Z'] }, false],
    [{ attribute: 'joined', op: 'after', values: ['not a date'] }, false],
    [{ attribute: 'joined', op: 'before', values: ['2026-06-01'] }, true],
    [{ attribute: 'joined', op: 'after', values: ['2026-02-28T16:00:00-08:00'] }, false],
    // With no offset, the time depended on the time zone of the process. Now it is not a time.
    [{ attribute: 'joined', op: 'before', values: ['2026-06-01T00:00:00'] }, false],
    [{ attribute: 'joined', op: 'after', values: ['2026/01/01'] }, false],
    [{ attribute: 'missing', op: 'in', values: ['x'] }, false],
    [{ attribute: 'missing', op: 'in', values: ['x'], negate: true }, false],
    [{ attribute: 'email', op: 'in', values: ['x'], negate: true }, false],
  ] as const)('%j gives %s', (clause, expected) => {
    expect(clauseMatches({ ...clause, values: [...clause.values] }, context)).toBe(expected);
  });
});

describe('toTime', () => {
  it('reads only times that mean 1 instant in every time zone', () => {
    expect(toTime('2026-06-01')).toBe(Date.UTC(2026, 5, 1));
    expect(toTime('2026-06-01T09:30:00Z')).toBe(Date.UTC(2026, 5, 1, 9, 30));
    expect(toTime('2026-06-01T09:30:00.250+02:00')).toBe(Date.UTC(2026, 5, 1, 7, 30, 0, 250));
    expect(toTime(1780000000000)).toBe(1780000000000);
    // Date.parse reads these in the time zone of the process, or as the engine sees fit.
    for (const text of ['2026-06-01T09:30:00', '2026-06-01 09:30Z', '2026/06/01', 'June 1, 2026', '2026-06-01T09:30:00z']) {
      expect(toTime(text)).toBeUndefined();
    }
    expect(toTime(Number.NaN)).toBeUndefined();
    expect(
      clauseMatches({ attribute: 'joined', op: 'before', values: ['2026-06-01T00:00:00Z'] }, { key: 'u', joined: '2026-05-31T20:00:00' }),
    ).toBe(false);
  });

  it('refuses a date or time that does not exist, which engines read differently', () => {
    // V8 moves 2026-02-30 on to March 2, JavaScriptCore (Safari) refuses it: neither may decide a rule.
    for (const text of [
      '2026-02-29',
      '2026-02-30',
      '2026-04-31',
      '2100-02-29',
      '2026-13-01',
      '2026-00-10',
      '2026-06-00',
      '2026-06-01T24:01Z',
      '2026-06-01T24:00:01Z',
      '2026-06-01T25:00Z',
      '2026-06-01T23:60Z',
      '2026-06-01T23:59:60Z',
      '2026-06-01T09:30+24:00',
      '2026-06-01T09:30-07:60',
    ]) {
      expect(toTime(text), text).toBeUndefined();
    }
    expect(toTime('2028-02-29')).toBe(Date.UTC(2028, 1, 29));
    expect(toTime('2000-02-29')).toBe(Date.UTC(2000, 1, 29));
    expect(toTime('2026-06-01T24:00Z')).toBe(Date.UTC(2026, 5, 2));
    expect(toTime('2026-06-01T09:30+14:00')).toBe(Date.UTC(2026, 4, 31, 19, 30));
    expect(toTime('2026-06-01T09:30:00.5Z')).toBe(Date.UTC(2026, 5, 1, 9, 30, 0, 500));
    expect(toTime('0099-06-01')).toBe(-59029948800000);
  });

  it('gives what Date.parse gives for every date and time that exists', () => {
    let seed = 7;
    const next = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    const two = (n: number) => String(n).padStart(2, '0');
    for (let i = 0; i < 20_000; i++) {
      const year = next(10_000);
      const month = 1 + next(12);
      const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
      const days = month === 2 ? (leap ? 29 : 28) : [4, 6, 9, 11].includes(month) ? 30 : 31;
      let text = `${String(year).padStart(4, '0')}-${two(month)}-${two(1 + next(days))}`;
      if (next(4) > 0) {
        text += `T${two(next(24))}:${two(next(60))}`;
        if (next(2)) text += `:${two(next(60))}${next(2) ? '.' + String(next(1000)).padStart(3, '0') : ''}`;
        text += next(2) ? 'Z' : `${next(2) ? '+' : '-'}${two(next(24))}:${two(next(60))}`;
      }
      expect(toTime(text), text).toBe(Date.parse(text));
    }
  });
});

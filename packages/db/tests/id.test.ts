import { describe, expect, spyOn, test } from 'bun:test';

import { isTypeId } from '@agentport/shared';

import { idPrefixes, idSuffix, newId } from '../src/id.js';

function uuidHexToBytes(uuid: string): Buffer {
  return Buffer.from(uuid.replaceAll('-', ''), 'hex');
}

describe('native Bun TypeID (packages/db/src/id.ts)', () => {
  test('matches official TypeID v0.3.0 encoding vectors', () => {
    const vectors: ReadonlyArray<readonly [string, string]> = [
      ['00000000-0000-0000-0000-000000000000', '00000000000000000000000000'],
      ['01890a5d-ac96-774b-bcce-b302099a8057', '01h455vb4pex5vsknk084sn02q'],
      ['ffffffff-ffff-ffff-ffff-ffffffffffff', '7zzzzzzzzzzzzzzzzzzzzzzzzz'],
    ];
    for (const [uuid, expectedSuffix] of vectors) {
      const spy = spyOn(Bun, 'randomUUIDv7').mockReturnValueOnce(uuidHexToBytes(uuid) as never);
      try {
        const id = newId('agent');
        expect(id).toBe(`${idPrefixes.agent}_${expectedSuffix}`);
        expect(idSuffix(id)).toBe(expectedSuffix);
      } finally {
        spy.mockRestore();
      }
    }
  });

  test('newId generates valid prefixed TypeIDs matching shared isTypeId', () => {
    const agentId = newId('agent');
    const runId = newId('run');
    const tokenId = newId('apiToken');

    expect(isTypeId('agent', agentId)).toBe(true);
    expect(isTypeId('run', runId)).toBe(true);
    expect(isTypeId('apiToken', tokenId)).toBe(true);
    expect(idSuffix(agentId)).toHaveLength(26);
    expect(idSuffix(runId)).toBe(runId.slice(idPrefixes.run.length + 1));
  });

  test('newId is monotonically ordered across time', async () => {
    const first = newId('run');
    await Bun.sleep(2);
    const second = newId('run');
    await Bun.sleep(2);
    const third = newId('run');

    expect(first < second).toBe(true);
    expect(second < third).toBe(true);
  });

  test('idSuffix accepts valid prefixed, underscore-prefixed, max-length, and unprefixed TypeIDs', () => {
    const suffix = '01h455vb4pex5vsknk084sn02q';
    expect(idSuffix(suffix)).toBe(suffix);
    expect(idSuffix(`a_${suffix}`)).toBe(suffix);
    expect(idSuffix(`foo_bar_${suffix}`)).toBe(suffix);
    expect(idSuffix(`${'a'.repeat(63)}_${suffix}`)).toBe(suffix);
  });

  test('idSuffix rejects invalid prefixes, lengths, uppercase, invalid Crockford chars, and overflow', () => {
    const suffix = '01h455vb4pex5vsknk084sn02q';
    const invalidIds = [
      '',
      `_${suffix}`,
      `abc__${suffix}`,
      `a_${suffix}_`,
      `A_${suffix}`,
      `a1_${suffix}`,
      `a-b_${suffix}`,
      `${'a'.repeat(64)}_${suffix}`,
      `agt_${suffix.slice(0, 25)}`,
      `agt_${suffix}0`,
      `agt_${suffix.toUpperCase()}`,
      `agt_01h455vb4pex5vsknk084sn02i`,
      `agt_01h455vb4pex5vsknk084sn02l`,
      `agt_01h455vb4pex5vsknk084sn02o`,
      `agt_01h455vb4pex5vsknk084sn02u`,
      `agt_81h455vb4pex5vsknk084sn02q`,
      `agt_91h455vb4pex5vsknk084sn02q`,
      `agt_a1h455vb4pex5vsknk084sn02q`,
      `agt_z1h455vb4pex5vsknk084sn02q`,
      '81h455vb4pex5vsknk084sn02q',
      '01h455vb4pex5vsknk084sn02',
    ];
    for (const id of invalidIds) {
      expect(() => idSuffix(id)).toThrow(Error);
    }
  });
});

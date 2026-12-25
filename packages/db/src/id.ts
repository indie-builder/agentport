import { type EntityIdKind, ID_PREFIXES as idPrefixes } from '@agentport/shared';

export { idPrefixes };

const CROCKFORD_ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';
const TYPEID_PREFIX_RE = /^[a-z]([a-z_]{0,61}[a-z])?$/;
const TYPEID_SUFFIX_RE = /^[0-7][0-9a-hjkmnp-tv-z]{25}$/;

function encodeUuidSuffix(bytes: Uint8Array): string {
  // TypeID v0.3.0: prepend 2 zero bits to the 128-bit UUIDv7 so 130 bits pack into 26 Crockford base32 chars.
  let acc = 0;
  let bits = 2;
  let out = '';
  for (let i = 0; i < 16; i += 1) {
    acc = (acc << 8) | (bytes[i] ?? 0);
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += CROCKFORD_ALPHABET[(acc >>> bits) & 31] ?? '0';
    }
  }
  return out;
}

export function newId(entity: EntityIdKind): string {
  const prefix = idPrefixes[entity];
  const suffix = encodeUuidSuffix(Bun.randomUUIDv7('buffer'));
  return prefix ? `${prefix}_${suffix}` : suffix;
}

export function idSuffix(id: string): string {
  const sep = id.lastIndexOf('_');
  if (sep === -1) {
    if (!TYPEID_SUFFIX_RE.test(id)) throw new Error(`Invalid TypeID: ${id}`);
    return id;
  }
  const prefix = id.slice(0, sep);
  const suffix = id.slice(sep + 1);
  if (!TYPEID_PREFIX_RE.test(prefix) || !TYPEID_SUFFIX_RE.test(suffix)) {
    throw new Error(`Invalid TypeID: ${id}`);
  }
  return suffix;
}

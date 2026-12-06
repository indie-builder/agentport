import { type EntityIdKind, ID_PREFIXES as idPrefixes } from '@agentport/shared';
import { parseTypeId, type TypeId, typeid } from 'typeid-js';

export { idPrefixes };

export function newId(entity: EntityIdKind): string {
  return typeid(idPrefixes[entity]).toString();
}

export function idSuffix(id: string): string {
  return parseTypeId(id as TypeId<''>).suffix;
}

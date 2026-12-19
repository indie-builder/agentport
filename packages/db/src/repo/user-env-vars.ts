import type * as SH from '@agentport/shared';
import { and, asc, eq, inArray } from 'drizzle-orm';

import type { DbHandle } from '../client.js';
import { newId } from '../id.js';
import * as S from '../schema.js';
import * as C from './crud.js';

const { userEnvVars: uev } = S;

export type UserEnvVarRow = typeof uev.$inferSelect;
export type UserEnvVarUpsert = {
  userId: string;
  key: string;
  encryptedValue: string;
  description?: string | null;
  scope?: SH.UserEnvVarScope;
};

export const listByUser = (db: DbHandle, userId: string, scope?: SH.UserEnvVarScope) => {
  const scopeWhere = scope === undefined || scope === 'all' ? undefined : inArray(uev.scope, [scope, 'all']);
  return db
    .select()
    .from(uev)
    .where(and(eq(uev.userId, userId), scopeWhere))
    .orderBy(asc(uev.key), asc(uev.id));
};

export const getById = (db: DbHandle, userId: string, id: string) =>
  C.getOne(db, uev, eq(uev.id, id), eq(uev.userId, userId));

export const getByKey = (db: DbHandle, userId: string, key: string) =>
  C.getOne(db, uev, eq(uev.userId, userId), eq(uev.key, key));

export const upsert = (db: DbHandle, i: UserEnvVarUpsert): Promise<UserEnvVarRow> => {
  const now = new Date();
  const scope = i.scope ?? 'sandbox';
  const description = i.description ?? null;
  return C.upsertOne(
    db,
    uev,
    {
      id: newId('userEnvVar'),
      userId: i.userId,
      key: i.key,
      encryptedValue: i.encryptedValue,
      description,
      scope,
      createdAt: now,
      updatedAt: now,
    },
    [uev.userId, uev.key],
    { encryptedValue: i.encryptedValue, description, scope, updatedAt: now },
  );
};

export const remove = (db: DbHandle, userId: string, id: string) =>
  C.deleteWhere(db, uev, eq(uev.id, id), eq(uev.userId, userId));

export const removeByKey = (db: DbHandle, userId: string, key: string) =>
  C.deleteWhere(db, uev, eq(uev.userId, userId), eq(uev.key, key));

import { and, inArray, isNull, sql } from 'drizzle-orm';

import type { DbHandle } from '../client.js';
import * as S from '../schema.js';

const { conversations: cv, messages: msg } = S;

export type ReviewWindowSpec = {
  conversationId: string;
  fromMessageId?: string | undefined;
  throughMessageId?: string | undefined;
};

export async function getConversationTitles(db: DbHandle, ids: string[]): Promise<Map<string, string>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map();
  const rows = await db
    .select({ id: cv.id, title: cv.title })
    .from(cv)
    .where(and(inArray(cv.id, unique), isNull(cv.channelId)));
  return new Map(rows.map((r) => [r.id, r.title]));
}

const HAS_MESSAGE_TEXT_SQL = sql`case jsonb_typeof(m.content)
  when 'object' then jsonb_typeof(m.content -> 'text') = 'string' and (m.content ->> 'text') <> ''
  when 'array' then (
    select count(*) > 1 or coalesce(bool_or((p ->> 'text') <> ''), false)
    from jsonb_array_elements(m.content) p
    where jsonb_typeof(p) = 'object'
      and jsonb_typeof(p -> 'type') = 'string'
      and (p ->> 'type') = 'text'
      and jsonb_typeof(p -> 'text') = 'string'
  )
  else false
end`;

export async function countReviewWindowMessages(db: DbHandle, sources: readonly ReviewWindowSpec[]): Promise<number[]> {
  if (sources.length === 0) return [];
  const unique: Array<{ conversationId: string; fromId: string | null; throughId: string | null }> = [];
  const keyToIdx = new Map<string, number>();
  const sourceToIdx: number[] = [];
  for (const s of sources) {
    const fromId = s.fromMessageId ?? null;
    const throughId = s.throughMessageId ?? null;
    const key = JSON.stringify([s.conversationId, fromId, throughId]);
    let idx = keyToIdx.get(key);
    if (idx === undefined) {
      idx = unique.length;
      keyToIdx.set(key, idx);
      unique.push({ conversationId: s.conversationId, fromId, throughId });
    }
    sourceToIdx.push(idx);
  }
  const values = sql.join(
    unique.map((u, idx) => sql`(${idx}::int, ${u.conversationId}::text, ${u.fromId}::text, ${u.throughId}::text)`),
    sql`, `,
  );
  const rows = await db.execute<{ idx: number; message_count: number }>(sql`
    with req(idx, conversation_id, from_id, through_id) as (values ${values})
    select
      r.idx,
      case
        when (r.from_id is not null and fm.id is null)
          or (r.through_id is not null and tm.id is null)
          or (fm.id is not null and tm.id is not null and (fm.created_at, fm.id) > (tm.created_at, tm.id))
        then 0
        else (
          select count(*)::int
          from ${msg} m
          where m.conversation_id = r.conversation_id
            and m.role in ('user', 'assistant')
            and (fm.id is null or (m.created_at, m.id) >= (fm.created_at, fm.id))
            and (tm.id is null or (m.created_at, m.id) <= (tm.created_at, tm.id))
            and ${HAS_MESSAGE_TEXT_SQL}
        )
      end as message_count
    from req r
    left join ${msg} fm on fm.conversation_id = r.conversation_id and fm.id = r.from_id
    left join ${msg} tm on tm.conversation_id = r.conversation_id and tm.id = r.through_id
  `);
  const counts = new Array<number>(unique.length).fill(0);
  for (const row of rows) counts[Number(row.idx)] = Number(row.message_count);
  return sourceToIdx.map((idx) => counts[idx] ?? 0);
}

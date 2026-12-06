CREATE EXTENSION IF NOT EXISTS pg_trgm;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "search_text" text;--> statement-breakpoint
UPDATE "messages" SET "search_text" = lower(regexp_replace(replace(
  case
    when jsonb_typeof("content") = 'object' and "content"->>'type' = 'text' then "content"->>'text'
    when jsonb_typeof("content") = 'array' then (
      select string_agg(elem->>'text', E'\n') from jsonb_array_elements("content") as elem where elem->>'type' = 'text'
    )
  end,
  chr(160), ' '), '\s+', ' ', 'g'))
WHERE "role" in ('user', 'assistant');--> statement-breakpoint
CREATE FUNCTION sync_message_search_text() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.role IN ('user', 'assistant') THEN
    NEW.search_text := lower(regexp_replace(replace(
      CASE
        WHEN jsonb_typeof(NEW.content) = 'object' AND NEW.content->>'type' = 'text' THEN NEW.content->>'text'
        WHEN jsonb_typeof(NEW.content) = 'array' THEN (
          SELECT string_agg(elem->>'text', E'\n')
          FROM jsonb_array_elements(NEW.content) AS elem
          WHERE elem->>'type' = 'text'
        )
      END,
      chr(160), ' '), '\s+', ' ', 'g'));
  ELSE
    NEW.search_text := NULL;
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER messages_search_text_sync
BEFORE INSERT OR UPDATE OF content, role ON messages
FOR EACH ROW EXECUTE FUNCTION sync_message_search_text();--> statement-breakpoint
CREATE INDEX "agent_runs_initiated_agent_created_idx" ON "agent_runs" USING btree ("initiated_by","agent_id","created_at" DESC NULLS LAST) WHERE "agent_runs"."initiated_by" is not null;--> statement-breakpoint
CREATE INDEX "conversations_own_list_idx" ON "conversations" USING btree ("created_by","last_message_at" DESC NULLS LAST,"id" DESC NULLS LAST) WHERE "conversations"."channel_id" is null;--> statement-breakpoint
CREATE INDEX "messages_search_text_trgm_idx" ON "messages" USING gin ("search_text" gin_trgm_ops) WHERE "messages"."role" in ('user', 'assistant') and "messages"."search_text" is not null;--> statement-breakpoint
CREATE INDEX "knowledge_chunks_parent_lookup_idx" ON "knowledge_chunks" USING btree ("version_id","parent_ordinal","ordinal","id") WHERE "knowledge_chunks"."parent_ordinal" is not null;

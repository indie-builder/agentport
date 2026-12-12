DROP INDEX "agent_runs_initiated_agent_created_idx";--> statement-breakpoint
DROP INDEX "agent_runs_started_idx";--> statement-breakpoint
DROP INDEX "agent_runs_agent_started_idx";--> statement-breakpoint
DROP INDEX "agent_runs_status_started_idx";--> statement-breakpoint
CREATE UNIQUE INDEX "knowledge_documents_wiki_page_idx" ON "knowledge_documents" USING btree ("base_id",("metadata" ->> 'wikiPageId')) WHERE "knowledge_documents"."content_kind" = 'wiki' and "knowledge_documents"."metadata" ->> 'wikiPageId' is not null;--> statement-breakpoint
CREATE INDEX "agent_runs_initiated_agent_created_idx" ON "agent_runs" USING btree ("initiated_by","agent_id","created_at" DESC NULLS FIRST) WHERE "agent_runs"."initiated_by" is not null;--> statement-breakpoint
CREATE INDEX "agent_runs_started_idx" ON "agent_runs" USING btree ("started_at" DESC NULLS LAST,"id" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "agent_runs_agent_started_idx" ON "agent_runs" USING btree ("agent_id","started_at" DESC NULLS LAST,"id" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "agent_runs_status_started_idx" ON "agent_runs" USING btree ("status","started_at" DESC NULLS LAST,"id" DESC NULLS FIRST);
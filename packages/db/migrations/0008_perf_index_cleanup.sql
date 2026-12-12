DROP INDEX "agent_runs_trigger_idx";--> statement-breakpoint
DROP INDEX "audit_log_created_idx";--> statement-breakpoint
DROP INDEX "knowledge_chunks_search_idx";--> statement-breakpoint
CREATE INDEX "knowledge_chunks_search_idx" ON "knowledge_chunks" USING gin ("search_vector") WHERE "knowledge_chunks"."enabled" and "knowledge_chunks"."index_role" = 'leaf';
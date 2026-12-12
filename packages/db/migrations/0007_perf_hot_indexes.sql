DROP INDEX "agent_runs_recent_idx";--> statement-breakpoint
CREATE INDEX "agents_created_by_idx" ON "agents" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "agents_tags_gin_idx" ON "agents" USING gin ("tags" jsonb_path_ops);--> statement-breakpoint
CREATE INDEX "agent_runs_failed_ended_idx" ON "agent_runs" USING btree ("ended_at" DESC NULLS FIRST) WHERE "agent_runs"."status" in ('failed', 'timeout');--> statement-breakpoint
CREATE INDEX "agent_runs_agent_created_idx" ON "agent_runs" USING btree ("agent_id","created_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "agent_runs_conversation_active_idx" ON "agent_runs" USING btree ("conversation_id") WHERE "agent_runs"."status" in ('queued', 'running');--> statement-breakpoint
CREATE INDEX "agent_runs_channel_active_idx" ON "agent_runs" USING btree ("channel_id","created_at","id") WHERE "agent_runs"."channel_id" is not null and "agent_runs"."status" in ('queued', 'running');--> statement-breakpoint
CREATE INDEX "approval_requests_pending_expires_idx" ON "approval_requests" USING btree ("expires_at") WHERE "approval_requests"."approved_at" is null and "approval_requests"."denied_at" is null and "approval_requests"."expired_at" is null and "approval_requests"."expires_at" is not null;--> statement-breakpoint
CREATE INDEX "approval_requests_pending_created_idx" ON "approval_requests" USING btree ("created_at","id") WHERE "approval_requests"."run_id" is not null and "approval_requests"."superseded_at" is null and "approval_requests"."approved_at" is null and "approval_requests"."denied_at" is null;--> statement-breakpoint
CREATE INDEX "approval_requests_channel_pending_idx" ON "approval_requests" USING btree ("channel_id","created_at","id") WHERE "approval_requests"."channel_id" is not null and "approval_requests"."superseded_at" is null and "approval_requests"."approved_at" is null and "approval_requests"."denied_at" is null;--> statement-breakpoint
CREATE INDEX "channels_updated_idx" ON "channels" USING btree ("updated_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "notifications_source_unread_idx" ON "notifications" USING btree ("kind","source_id") WHERE "notifications"."read_at" is null;--> statement-breakpoint
CREATE INDEX "notifications_kind_created_source_idx" ON "notifications" USING btree ("kind","created_at","source_id");--> statement-breakpoint
CREATE INDEX "policy_approvals_run_idx" ON "policy_approvals" USING btree ("run_id") WHERE "policy_approvals"."run_id" is not null;--> statement-breakpoint
CREATE INDEX "knowledge_chunks_base_version_leaf_idx" ON "knowledge_chunks" USING btree ("base_id","version_id","document_id") WHERE "knowledge_chunks"."enabled" and "knowledge_chunks"."index_role" = 'leaf';--> statement-breakpoint
CREATE INDEX "knowledge_documents_base_created_idx" ON "knowledge_documents" USING btree ("base_id","created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);
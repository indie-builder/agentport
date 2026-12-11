DROP INDEX "agent_favorites_business_idx";--> statement-breakpoint
DROP INDEX "agent_hook_files_agent_idx";--> statement-breakpoint
DROP INDEX "agent_rules_agent_idx";--> statement-breakpoint
DROP INDEX "agent_workflows_agent_idx";--> statement-breakpoint
DROP INDEX "plugin_files_plugin_idx";--> statement-breakpoint
DROP INDEX "skill_files_skill_idx";--> statement-breakpoint
DROP INDEX "agent_runs_initiated_by_idx";--> statement-breakpoint
DROP INDEX "approval_requests_conversation_idx";--> statement-breakpoint
DROP INDEX "budget_limits_scope_idx";--> statement-breakpoint
DROP INDEX "data_domain_identities_domain_idx";--> statement-breakpoint
CREATE INDEX "agent_runs_unstarted_created_idx" ON "agent_runs" USING btree ("created_at") WHERE "agent_runs"."started_at" is null;--> statement-breakpoint
CREATE INDEX "agent_runs_initiated_started_idx" ON "agent_runs" USING btree ("initiated_by","started_at" DESC NULLS LAST,"id" DESC NULLS FIRST) WHERE "agent_runs"."initiated_by" is not null;--> statement-breakpoint
CREATE INDEX "agent_runs_initiated_created_idx" ON "agent_runs" USING btree ("initiated_by","created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST) WHERE "agent_runs"."initiated_by" is not null;--> statement-breakpoint
CREATE INDEX "agent_runs_department_started_idx" ON "agent_runs" USING btree ("department_id","started_at") WHERE "agent_runs"."department_id" is not null;--> statement-breakpoint
CREATE INDEX "agent_runs_schedule_created_idx" ON "agent_runs" USING btree ("schedule_id","created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST) WHERE "agent_runs"."schedule_id" is not null;--> statement-breakpoint
CREATE INDEX "agent_runs_provider_idx" ON "agent_runs" USING btree ("provider_id") WHERE "agent_runs"."provider_id" is not null;--> statement-breakpoint
CREATE INDEX "audit_log_created_id_idx" ON "audit_log" USING btree ("created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "audit_log_target_created_idx" ON "audit_log" USING btree ("target","created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);
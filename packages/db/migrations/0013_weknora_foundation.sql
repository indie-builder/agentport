CREATE TABLE "embed_channels" (
	"id" text PRIMARY KEY NOT NULL,
	"agent_id" text NOT NULL,
	"name" text NOT NULL,
	"public_token" text NOT NULL,
	"created_by" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"allowed_origins" text[] DEFAULT '{}' NOT NULL,
	"welcome_message" text,
	"theme" text DEFAULT 'system' NOT NULL,
	"rate_limit_per_minute" integer DEFAULT 20 NOT NULL,
	"rate_limit_per_day" integer DEFAULT 500 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "embed_channels_theme_check" CHECK ("embed_channels"."theme" in ('light', 'dark', 'system')),
	CONSTRAINT "embed_channels_rate_limit_min_check" CHECK ("embed_channels"."rate_limit_per_minute" >= 1),
	CONSTRAINT "embed_channels_rate_limit_day_check" CHECK ("embed_channels"."rate_limit_per_day" >= 1)
);
--> statement-breakpoint
CREATE TABLE "user_env_vars" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"key" text NOT NULL,
	"encrypted_value" text NOT NULL,
	"description" text,
	"scope" text DEFAULT 'sandbox' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_env_vars_scope_check" CHECK ("user_env_vars"."scope" in ('sandbox', 'mcp_header', 'all'))
);
--> statement-breakpoint
ALTER TABLE "api_tokens" DROP CONSTRAINT "api_tokens_scopes_check";--> statement-breakpoint
ALTER TABLE "knowledge_documents" DROP CONSTRAINT "knowledge_documents_source_type_check";--> statement-breakpoint
ALTER TABLE "knowledge_jobs" DROP CONSTRAINT "knowledge_jobs_type_check";--> statement-breakpoint
ALTER TABLE "knowledge_source_ranges" DROP CONSTRAINT "knowledge_source_ranges_kind_check";--> statement-breakpoint
ALTER TABLE "knowledge_sources" DROP CONSTRAINT "knowledge_sources_type_check";--> statement-breakpoint
ALTER TABLE "api_tokens" ADD COLUMN "allowed_knowledge_base_ids" text[];--> statement-breakpoint
ALTER TABLE "knowledge_chunks" ADD COLUMN "generated_questions" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "embed_channels" ADD CONSTRAINT "embed_channels_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "embed_channels_public_token_idx" ON "embed_channels" USING btree ("public_token");--> statement-breakpoint
CREATE INDEX "embed_channels_agent_idx" ON "embed_channels" USING btree ("agent_id");--> statement-breakpoint
CREATE INDEX "embed_channels_created_by_idx" ON "embed_channels" USING btree ("created_by");--> statement-breakpoint
CREATE UNIQUE INDEX "user_env_vars_user_key_idx" ON "user_env_vars" USING btree ("user_id","key");--> statement-breakpoint
CREATE INDEX "user_env_vars_user_idx" ON "user_env_vars" USING btree ("user_id");--> statement-breakpoint
ALTER TABLE "api_tokens" ADD CONSTRAINT "api_tokens_scopes_check" CHECK (cardinality("api_tokens"."scopes") > 0 and "api_tokens"."scopes" <@ array['agents.read', 'runs.create', 'runs.read', 'runs.cancel', 'mcp.invoke', 'knowledge.read', 'knowledge.write']::text[]);--> statement-breakpoint
ALTER TABLE "knowledge_documents" ADD CONSTRAINT "knowledge_documents_source_type_check" CHECK ("knowledge_documents"."source_type" in ('upload', 'url', 'feishu_wiki', 'feishu_drive', 'gitlab', 'github', 'feed', 'manual', 'lark_wiki', 'lark_drive', 'notion', 'confluence', 'yuque', 'dingtalk', 'ima', 'seafile', 'nextcloud', 'wecom_drive'));--> statement-breakpoint
ALTER TABLE "knowledge_jobs" ADD CONSTRAINT "knowledge_jobs_type_check" CHECK ("knowledge_jobs"."type" in ('ingest', 'reindex', 'sync', 'source_probe', 'wiki_generate', 'summary', 'tag_generate', 'question_generate', 'profile_generate', 'cleanup'));--> statement-breakpoint
ALTER TABLE "knowledge_source_ranges" ADD CONSTRAINT "knowledge_source_ranges_kind_check" CHECK ("knowledge_source_ranges"."kind" in ('wiki_space', 'wiki_node', 'drive_folder', 'gitlab_project', 'github_repo', 'feed', 'notion_page', 'notion_database', 'notion_data_source', 'confluence_space', 'confluence_page', 'yuque_repo', 'dingtalk_workspace', 'dingtalk_node', 'ima_kb', 'seafile_repo', 'nextcloud_path', 'wecom_drive_space', 'wecom_drive_folder'));--> statement-breakpoint
ALTER TABLE "knowledge_sources" ADD CONSTRAINT "knowledge_sources_type_check" CHECK ("knowledge_sources"."type" in ('feishu_wiki', 'feishu_drive', 'gitlab', 'github', 'feed', 'lark_wiki', 'lark_drive', 'notion', 'confluence', 'yuque', 'dingtalk', 'ima', 'seafile', 'nextcloud', 'wecom_drive'));
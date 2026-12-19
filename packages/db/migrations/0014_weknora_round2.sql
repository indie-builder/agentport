CREATE TABLE "im_channel_bindings" (
	"id" text PRIMARY KEY NOT NULL,
	"channel_id" text NOT NULL,
	"external_session_key" text NOT NULL,
	"conversation_id" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "im_channels" (
	"id" text PRIMARY KEY NOT NULL,
	"agent_id" text NOT NULL,
	"platform" text NOT NULL,
	"name" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"session_mode" text DEFAULT 'user' NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"encrypted_secrets" text,
	"welcome_message" text,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "im_channels_platform_check" CHECK ("im_channels"."platform" in ('feishu', 'wecom', 'dingtalk', 'slack')),
	CONSTRAINT "im_channels_session_mode_check" CHECK ("im_channels"."session_mode" in ('user', 'thread', 'channel'))
);
--> statement-breakpoint
CREATE TABLE "invite_links" (
	"id" text PRIMARY KEY NOT NULL,
	"code" text NOT NULL,
	"label" text,
	"role_id" text NOT NULL,
	"department_id" text,
	"max_uses" integer,
	"used_count" integer DEFAULT 0 NOT NULL,
	"expires_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "invite_links_max_uses_check" CHECK ("invite_links"."max_uses" is null or "invite_links"."max_uses" >= 1),
	CONSTRAINT "invite_links_used_count_check" CHECK ("invite_links"."used_count" >= 0)
);
--> statement-breakpoint
ALTER TABLE "conversations" ADD COLUMN "pinned_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "knowledge_documents" ADD COLUMN "custom_metadata" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "knowledge_jobs" ADD COLUMN "spans" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "platform_settings" ADD COLUMN "default_chat_model" text;--> statement-breakpoint
ALTER TABLE "platform_settings" ADD COLUMN "default_summary_model" text;--> statement-breakpoint
ALTER TABLE "platform_settings" ADD COLUMN "default_vision_model" text;--> statement-breakpoint
ALTER TABLE "platform_settings" ADD COLUMN "invite_register_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "platform_settings" ADD COLUMN "default_retrieval_settings" jsonb;--> statement-breakpoint
ALTER TABLE "im_channel_bindings" ADD CONSTRAINT "im_channel_bindings_channel_id_im_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."im_channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "im_channel_bindings" ADD CONSTRAINT "im_channel_bindings_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "im_channels" ADD CONSTRAINT "im_channels_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invite_links" ADD CONSTRAINT "invite_links_role_id_roles_id_fk" FOREIGN KEY ("role_id") REFERENCES "public"."roles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invite_links" ADD CONSTRAINT "invite_links_department_id_departments_id_fk" FOREIGN KEY ("department_id") REFERENCES "public"."departments"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "im_channel_bindings_channel_session_idx" ON "im_channel_bindings" USING btree ("channel_id","external_session_key");--> statement-breakpoint
CREATE INDEX "im_channel_bindings_conversation_idx" ON "im_channel_bindings" USING btree ("conversation_id");--> statement-breakpoint
CREATE INDEX "im_channels_agent_idx" ON "im_channels" USING btree ("agent_id");--> statement-breakpoint
CREATE INDEX "im_channels_platform_idx" ON "im_channels" USING btree ("platform");--> statement-breakpoint
CREATE INDEX "im_channels_created_by_idx" ON "im_channels" USING btree ("created_by");--> statement-breakpoint
CREATE UNIQUE INDEX "invite_links_code_idx" ON "invite_links" USING btree ("code");--> statement-breakpoint
CREATE INDEX "invite_links_created_idx" ON "invite_links" USING btree ("created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "invite_links_role_idx" ON "invite_links" USING btree ("role_id");--> statement-breakpoint
CREATE INDEX "invite_links_department_idx" ON "invite_links" USING btree ("department_id") WHERE "invite_links"."department_id" is not null;--> statement-breakpoint
CREATE INDEX "conversations_own_pinned_list_idx" ON "conversations" USING btree ("created_by","pinned_at" DESC NULLS LAST,"last_message_at" DESC NULLS LAST,"id" DESC NULLS LAST) WHERE "conversations"."channel_id" is null;--> statement-breakpoint
CREATE INDEX "knowledge_documents_custom_metadata_idx" ON "knowledge_documents" USING gin ("custom_metadata");
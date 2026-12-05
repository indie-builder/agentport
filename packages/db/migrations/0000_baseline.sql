CREATE EXTENSION IF NOT EXISTS vector;--> statement-breakpoint
CREATE TABLE "agent_members" (
	"agent_id" text NOT NULL,
	"business_id" text NOT NULL,
	"can_use" boolean DEFAULT false NOT NULL,
	"can_maintain" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_members_flags_check" CHECK ("agent_members"."can_use" or "agent_members"."can_maintain")
);
--> statement-breakpoint
CREATE TABLE "role_permissions" (
	"role_id" text NOT NULL,
	"permission_id" text NOT NULL,
	"scope" text NOT NULL,
	CONSTRAINT "role_permissions_scope_check" CHECK ("role_permissions"."scope" in ('own_data', 'authorized_resources', 'authorized_agents', 'maintained_agents', 'owned_agents', 'platform'))
);
--> statement-breakpoint
CREATE TABLE "roles" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"system_key" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "roles_system_key_check" CHECK ("roles"."system_key" is null or "roles"."system_key" in ('admin', 'user', 'owner', 'maintainer'))
);
--> statement-breakpoint
CREATE TABLE "user_roles" (
	"business_id" text NOT NULL,
	"role_id" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "agent_favorites" (
	"business_id" text NOT NULL,
	"agent_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_favorites_business_id_agent_id_pk" PRIMARY KEY("business_id","agent_id")
);
--> statement-breakpoint
CREATE TABLE "agent_hook_files" (
	"id" text PRIMARY KEY NOT NULL,
	"agent_id" text NOT NULL,
	"path" text NOT NULL,
	"content" text DEFAULT '' NOT NULL,
	"executable" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "agent_output_styles" (
	"id" text PRIMARY KEY NOT NULL,
	"agent_id" text NOT NULL,
	"slug" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"keep_coding_instructions" boolean DEFAULT false NOT NULL,
	"body" text DEFAULT '' NOT NULL,
	"is_selected" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "agent_plugins" (
	"agent_id" text NOT NULL,
	"plugin_id" text NOT NULL,
	"allow_hooks" boolean DEFAULT false NOT NULL,
	"allow_mcp" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "agent_rules" (
	"id" text PRIMARY KEY NOT NULL,
	"agent_id" text NOT NULL,
	"slug" text NOT NULL,
	"content" text DEFAULT '' NOT NULL,
	"globs" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "agent_servers" (
	"agent_id" text NOT NULL,
	"server_id" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "agent_skills" (
	"agent_id" text NOT NULL,
	"skill_id" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "agent_versions" (
	"id" text PRIMARY KEY NOT NULL,
	"agent_id" text NOT NULL,
	"version" integer NOT NULL,
	"snapshot" jsonb NOT NULL,
	"definition" jsonb,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "agent_workflows" (
	"id" text PRIMARY KEY NOT NULL,
	"agent_id" text NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"content" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "agents" (
	"id" text PRIMARY KEY NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"role" text DEFAULT '通用助手' NOT NULL,
	"model" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"system_prompt_md" text DEFAULT '' NOT NULL,
	"allowed_tools" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"disallowed_tools" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"permission_mode" text DEFAULT 'default' NOT NULL,
	"ui_format" text DEFAULT 'markdown' NOT NULL,
	"effort" text,
	"enabled" boolean DEFAULT true NOT NULL,
	"visibility" text DEFAULT 'private' NOT NULL,
	"tags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"archived_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	"published_version" integer,
	"published_at" timestamp with time zone,
	"max_turns" integer DEFAULT 20 NOT NULL,
	"max_budget_usd" numeric(10, 4) DEFAULT '2' NOT NULL,
	"monthly_budget_usd" numeric(10, 4),
	"budget_alert_ratio" numeric(4, 3) DEFAULT '0.800' NOT NULL,
	"timeout_ms" integer DEFAULT 600000 NOT NULL,
	"created_by" text NOT NULL,
	"owner_business_id" text NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	"parent_id" text,
	"runtime_environment_id" text,
	"memory_policy" jsonb DEFAULT '{"enabled":true,"writeMode":"native_auto","injectPersonalMemory":true,"injectRules":true,"topicLimit":20}'::jsonb NOT NULL,
	"hooks_enabled" boolean DEFAULT false NOT NULL,
	"hooks_config" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agents_visibility_check" CHECK ("agents"."visibility" in ('private', 'organization')),
	CONSTRAINT "agents_tags_check" CHECK (jsonb_typeof("agents"."tags") = 'array' and not jsonb_path_exists("agents"."tags", '$[*] ? (@.type() != "string")')),
	CONSTRAINT "agents_permission_mode_check" CHECK ("agents"."permission_mode" in ('default', 'acceptEdits', 'plan', 'dontAsk')),
	CONSTRAINT "agents_ui_format_check" CHECK ("agents"."ui_format" in ('markdown', 'openui')),
	CONSTRAINT "agents_allowed_tools_check" CHECK (jsonb_typeof("agents"."allowed_tools") = 'array' and not jsonb_path_exists("agents"."allowed_tools", '$[*] ? (@.type() != "string")'))
);
--> statement-breakpoint
CREATE TABLE "account" (
	"id" text PRIMARY KEY NOT NULL,
	"account_id" text NOT NULL,
	"provider_id" text NOT NULL,
	"user_id" text NOT NULL,
	"access_token" text,
	"refresh_token" text,
	"id_token" text,
	"access_token_expires_at" timestamp with time zone,
	"refresh_token_expires_at" timestamp with time zone,
	"scope" text,
	"password" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "session" (
	"id" text PRIMARY KEY NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"token" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ip_address" text,
	"user_agent" text,
	"user_id" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "user" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"email" text NOT NULL,
	"email_verified" boolean DEFAULT false NOT NULL,
	"image" text,
	"username" text,
	"business_id" text NOT NULL,
	"disabled" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "verification" (
	"id" text PRIMARY KEY NOT NULL,
	"identifier" text NOT NULL,
	"value" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "agent_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"conversation_id" text NOT NULL,
	"agent_id" text NOT NULL,
	"channel_id" text,
	"channel_trigger_message_id" text,
	"eval_run_id" text,
	"schedule_id" text,
	"retry_of_run_id" text,
	"status" text DEFAULT 'queued' NOT NULL,
	"trigger" text DEFAULT 'chat' NOT NULL,
	"subject_kind" text NOT NULL,
	"initiated_by" text,
	"model" text,
	"provider_id" text,
	"served_provider_id" text,
	"provider_failovers" integer DEFAULT 0 NOT NULL,
	"department_id" text,
	"service_id" text,
	"agent_version" integer,
	"definition_snapshot" jsonb,
	"server_ids" jsonb,
	"session_id" text,
	"sandbox_id" text,
	"runtime_environment_id" text,
	"runtime_environment_name" text,
	"runtime_environment_version_id" text,
	"runtime_environment_image_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"error" text,
	"pending_finish" jsonb,
	"error_kind" text,
	"cost_usd" numeric(10, 4),
	"turns" integer,
	"latency_ms" integer,
	"input_tokens" integer,
	"output_tokens" integer,
	"mcp_token_hash" text,
	"mcp_token_expires_at" timestamp with time zone,
	"model_token_hash" text,
	CONSTRAINT "agent_runs_status_check" CHECK ("agent_runs"."status" in ('queued', 'running', 'succeeded', 'failed', 'cancelled', 'timeout')),
	CONSTRAINT "agent_runs_trigger_check" CHECK ("agent_runs"."trigger" in ('chat', 'mcp', 'schedule', 'event', 'review', 'channel')),
	CONSTRAINT "agent_runs_subject_kind_check" CHECK ("agent_runs"."subject_kind" in ('user', 'service')),
	CONSTRAINT "agent_runs_provider_failovers_check" CHECK ("agent_runs"."provider_failovers" >= 0),
	CONSTRAINT "agent_runs_subject_check" CHECK (("agent_runs"."subject_kind" = 'user' and "agent_runs"."initiated_by" is not null and "agent_runs"."service_id" is null) or ("agent_runs"."subject_kind" = 'service' and "agent_runs"."initiated_by" is null and "agent_runs"."service_id" in ('system', 'mcp')))
);
--> statement-breakpoint
CREATE TABLE "channel_agent_bindings" (
	"channel_id" text NOT NULL,
	"agent_id" text NOT NULL,
	"conversation_id" text,
	"status" text DEFAULT 'active' NOT NULL,
	"context_seq" bigint DEFAULT 0 NOT NULL,
	"auto_wake_on_all" boolean DEFAULT false NOT NULL,
	"added_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "channel_agent_bindings_status_check" CHECK ("channel_agent_bindings"."status" in ('active', 'disconnected'))
);
--> statement-breakpoint
CREATE TABLE "channel_members" (
	"channel_id" text NOT NULL,
	"business_id" text NOT NULL,
	"role" text DEFAULT 'member' NOT NULL,
	"last_read_seq" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "channel_members_pk" PRIMARY KEY("channel_id","business_id"),
	CONSTRAINT "channel_members_role_check" CHECK ("channel_members"."role" in ('owner', 'admin', 'member', 'viewer')),
	CONSTRAINT "channel_members_last_read_seq_check" CHECK ("channel_members"."last_read_seq" >= 0)
);
--> statement-breakpoint
CREATE TABLE "channel_messages" (
	"id" text PRIMARY KEY NOT NULL,
	"channel_id" text NOT NULL,
	"seq" bigserial NOT NULL,
	"kind" text NOT NULL,
	"author_business_id" text,
	"agent_id" text,
	"run_id" text,
	"body" text NOT NULL,
	"client_message_id" text,
	"source_message_id" text,
	"attachments" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "channel_messages_kind_check" CHECK ("channel_messages"."kind" in ('human', 'agent', 'system'))
);
--> statement-breakpoint
CREATE TABLE "channel_wakes" (
	"id" text PRIMARY KEY NOT NULL,
	"channel_id" text NOT NULL,
	"channel_message_id" text NOT NULL,
	"agent_id" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"claimed_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "channel_wakes_status_check" CHECK ("channel_wakes"."status" in ('pending', 'dispatching', 'enqueued', 'skipped', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "channels" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"created_by" text NOT NULL,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "conversations" (
	"id" text PRIMARY KEY NOT NULL,
	"agent_id" text NOT NULL,
	"title" text DEFAULT '' NOT NULL,
	"created_by" text,
	"service_id" text,
	"channel_id" text,
	"parent_id" text,
	"branch_of_message_id" text,
	"sdk_session_id" text,
	"fork_from_sdk_message_uuid" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_message_at" timestamp with time zone DEFAULT now() NOT NULL,
	"data_domain_restricted" boolean DEFAULT false NOT NULL,
	"provider_destination" text,
	CONSTRAINT "conversations_subject_check" CHECK (("conversations"."created_by" is not null) <> ("conversations"."service_id" is not null))
);
--> statement-breakpoint
CREATE TABLE "messages" (
	"id" text PRIMARY KEY NOT NULL,
	"conversation_id" text NOT NULL,
	"role" text NOT NULL,
	"sender_business_id" text,
	"content" jsonb NOT NULL,
	"ui_format" text DEFAULT 'markdown' NOT NULL,
	"ui_program" text,
	"ui_state" jsonb,
	"run_id" text,
	"sdk_message_uuid" text,
	"channel_message_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "messages_role_check" CHECK ("messages"."role" in ('user', 'assistant', 'tool')),
	CONSTRAINT "messages_ui_format_check" CHECK ("messages"."ui_format" in ('markdown', 'openui'))
);
--> statement-breakpoint
CREATE TABLE "output_shares" (
	"id" text PRIMARY KEY NOT NULL,
	"conversation_id" text NOT NULL,
	"run_id" text NOT NULL,
	"path" text NOT NULL,
	"sha256" text NOT NULL,
	"token_hash" text NOT NULL,
	"token_encrypted" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "data_domain_enrichment_proposals" (
	"id" text PRIMARY KEY NOT NULL,
	"data_domain_id" text NOT NULL,
	"source_version_id" text NOT NULL,
	"status" text DEFAULT 'generating' NOT NULL,
	"instruction" text NOT NULL,
	"summary" text DEFAULT '' NOT NULL,
	"project_files" jsonb,
	"error" text DEFAULT '' NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_at" timestamp with time zone,
	"decided_by_business_id" text,
	CONSTRAINT "data_domain_enrichment_proposals_status_check" CHECK ("data_domain_enrichment_proposals"."status" in ('generating', 'ready', 'approved', 'rejected', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "data_domain_identities" (
	"id" text PRIMARY KEY NOT NULL,
	"data_domain_id" text NOT NULL,
	"business_id" text NOT NULL,
	"properties" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "data_domain_identities_business_check" CHECK (length("data_domain_identities"."business_id") > 0)
);
--> statement-breakpoint
CREATE TABLE "data_domain_query_approvals" (
	"id" text PRIMARY KEY NOT NULL,
	"data_domain_id" text NOT NULL,
	"server_id" text NOT NULL,
	"run_id" text NOT NULL,
	"actor_business_id" text,
	"sql_text" text NOT NULL,
	"sql_hash" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"decision_note" text DEFAULT '' NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_at" timestamp with time zone,
	"decided_by_business_id" text,
	CONSTRAINT "data_domain_query_approvals_status_check" CHECK ("data_domain_query_approvals"."status" in ('pending', 'approved', 'rejected')),
	CONSTRAINT "data_domain_query_approvals_decision_check" CHECK (("data_domain_query_approvals"."status" = 'pending') = ("data_domain_query_approvals"."decided_at" is null))
);
--> statement-breakpoint
CREATE TABLE "data_domain_query_logs" (
	"id" text PRIMARY KEY NOT NULL,
	"data_domain_id" text NOT NULL,
	"version_id" text,
	"server_id" text NOT NULL,
	"run_id" text NOT NULL,
	"actor_business_id" text,
	"sql_summary" text DEFAULT '' NOT NULL,
	"row_count" integer,
	"status" text NOT NULL,
	"duration_ms" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "data_domain_query_logs_status_check" CHECK ("data_domain_query_logs"."status" in ('ok', 'error'))
);
--> statement-breakpoint
CREATE TABLE "data_domain_versions" (
	"id" text PRIMARY KEY NOT NULL,
	"data_domain_id" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"project_files" jsonb NOT NULL,
	"mdl_manifest" text,
	"log_tail" text DEFAULT '' NOT NULL,
	"log_truncated" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "data_domain_versions_id_domain_idx" UNIQUE("id","data_domain_id"),
	CONSTRAINT "data_domain_versions_status_check" CHECK ("data_domain_versions"."status" in ('queued', 'building', 'ready', 'failed')),
	CONSTRAINT "data_domain_versions_ready_manifest_check" CHECK ("data_domain_versions"."status" <> 'ready' or "data_domain_versions"."mdl_manifest" is not null)
);
--> statement-breakpoint
CREATE TABLE "data_domains" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"datasource" text NOT NULL,
	"connection_encrypted" text NOT NULL,
	"online_version_id" text,
	"query_approval_mode" text DEFAULT 'off' NOT NULL,
	"created_by" text NOT NULL,
	"owner_business_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "data_domains_datasource_check" CHECK (length("data_domains"."datasource") > 0),
	CONSTRAINT "data_domains_query_approval_mode_check" CHECK ("data_domains"."query_approval_mode" in ('off', 'all'))
);
--> statement-breakpoint
CREATE TABLE "eval_cases" (
	"id" text PRIMARY KEY NOT NULL,
	"agent_id" text NOT NULL,
	"name" text NOT NULL,
	"prompt" text NOT NULL,
	"expectation" text DEFAULT '' NOT NULL,
	"judge_mode" text DEFAULT 'contains' NOT NULL,
	"expected_tools" jsonb,
	"forbidden_tools" jsonb,
	"source_run_id" text,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "eval_cases_judge_mode_check" CHECK ("eval_cases"."judge_mode" in ('contains', 'llm'))
);
--> statement-breakpoint
CREATE TABLE "eval_results" (
	"id" text PRIMARY KEY NOT NULL,
	"eval_run_id" text NOT NULL,
	"case_id" text,
	"case_snapshot" jsonb,
	"run_id" text,
	"passed" boolean NOT NULL,
	"output" text DEFAULT '' NOT NULL,
	"judge_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "eval_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"agent_id" text NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"total" integer DEFAULT 0 NOT NULL,
	"passed" integer DEFAULT 0 NOT NULL,
	"error" text,
	"case_snapshot" jsonb,
	"agent_version" integer,
	"definition_snapshot" jsonb,
	"resource_versions" jsonb,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"claimed_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	CONSTRAINT "eval_runs_status_check" CHECK ("eval_runs"."status" in ('running', 'succeeded', 'failed', 'cancelled')),
	CONSTRAINT "eval_runs_counts_check" CHECK ("eval_runs"."total" >= 0 and "eval_runs"."passed" >= 0 and "eval_runs"."passed" <= "eval_runs"."total")
);
--> statement-breakpoint
CREATE TABLE "budget_limits" (
	"id" text PRIMARY KEY NOT NULL,
	"scope_kind" text NOT NULL,
	"scope_id" text NOT NULL,
	"metric" text NOT NULL,
	"limit_value" numeric(14, 4) NOT NULL,
	"alert_ratio" numeric(4, 3) DEFAULT '0.800' NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "budget_limits_scope_metric_unique" UNIQUE("scope_kind","scope_id","metric"),
	CONSTRAINT "budget_limits_scope_kind_check" CHECK ("budget_limits"."scope_kind" in ('user', 'department', 'agent', 'knowledge_base', 'data_domain')),
	CONSTRAINT "budget_limits_metric_check" CHECK ("budget_limits"."metric" in ('cost_usd_month', 'documents', 'queries_month')),
	CONSTRAINT "budget_limits_scope_metric_check" CHECK (("budget_limits"."scope_kind" in ('user', 'department', 'agent') and "budget_limits"."metric" = 'cost_usd_month') or ("budget_limits"."scope_kind" = 'knowledge_base' and "budget_limits"."metric" = 'documents') or ("budget_limits"."scope_kind" = 'data_domain' and "budget_limits"."metric" = 'queries_month')),
	CONSTRAINT "budget_limits_value_check" CHECK ("budget_limits"."limit_value" >= 0),
	CONSTRAINT "budget_limits_alert_ratio_check" CHECK ("budget_limits"."alert_ratio" >= 0 and "budget_limits"."alert_ratio" <= 1)
);
--> statement-breakpoint
CREATE TABLE "department_members" (
	"department_id" text NOT NULL,
	"business_id" text NOT NULL,
	"is_manager" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "department_members_department_business_unique" UNIQUE("department_id","business_id")
);
--> statement-breakpoint
CREATE TABLE "departments" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "departments_name_unique" UNIQUE("name")
);
--> statement-breakpoint
CREATE TABLE "resource_grants" (
	"id" text PRIMARY KEY NOT NULL,
	"resource_kind" text NOT NULL,
	"resource_id" text NOT NULL,
	"business_id" text NOT NULL,
	"can_use" boolean DEFAULT false NOT NULL,
	"can_manage" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "resource_grants_resource_business_unique" UNIQUE("resource_kind","resource_id","business_id"),
	CONSTRAINT "resource_grants_kind_check" CHECK ("resource_grants"."resource_kind" in ('knowledge_base', 'data_domain', 'skill', 'server', 'plugin', 'runtime_environment')),
	CONSTRAINT "resource_grants_flags_check" CHECK ("resource_grants"."can_use" or "resource_grants"."can_manage")
);
--> statement-breakpoint
CREATE TABLE "api_tokens" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"token_hash" text NOT NULL,
	"token_prefix" text NOT NULL,
	"scopes" text[] NOT NULL,
	"owner_business_id" text NOT NULL,
	"expires_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"last_used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "api_tokens_scopes_check" CHECK (cardinality("api_tokens"."scopes") > 0 and "api_tokens"."scopes" <@ array['runs.create', 'runs.read']::text[])
);
--> statement-breakpoint
CREATE TABLE "external_request_keys" (
	"id" text PRIMARY KEY NOT NULL,
	"source_kind" text NOT NULL,
	"source_id" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"request_hash" text NOT NULL,
	"run_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "external_request_keys_source_kind_check" CHECK ("external_request_keys"."source_kind" in ('api_token', 'webhook'))
);
--> statement-breakpoint
CREATE TABLE "webhook_deliveries" (
	"id" text PRIMARY KEY NOT NULL,
	"endpoint_id" text NOT NULL,
	"event_type" text NOT NULL,
	"source_id" text NOT NULL,
	"payload" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"delivered_at" timestamp with time zone,
	CONSTRAINT "webhook_deliveries_event_type_check" CHECK ("webhook_deliveries"."event_type" in ('run.completed', 'run.failed', 'approval.requested', 'budget.alert')),
	CONSTRAINT "webhook_deliveries_status_check" CHECK ("webhook_deliveries"."status" in ('pending', 'delivering', 'succeeded', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "webhook_endpoints" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"direction" text NOT NULL,
	"agent_id" text,
	"url" text,
	"secret_encrypted" text NOT NULL,
	"events" text[] DEFAULT '{}' NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"owner_business_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "webhook_endpoints_events_check" CHECK ("webhook_endpoints"."events" <@ array['run.completed', 'run.failed', 'approval.requested', 'budget.alert']::text[]),
	CONSTRAINT "webhook_endpoints_direction_check" CHECK (("webhook_endpoints"."direction" = 'inbound' and "webhook_endpoints"."agent_id" is not null and "webhook_endpoints"."url" is null) or ("webhook_endpoints"."direction" = 'outbound' and "webhook_endpoints"."agent_id" is null and "webhook_endpoints"."url" is not null and cardinality("webhook_endpoints"."events") > 0))
);
--> statement-breakpoint
CREATE TABLE "knowledge_base_pins" (
	"business_id" text NOT NULL,
	"base_id" text NOT NULL,
	"pinned_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "knowledge_bases" (
	"id" text PRIMARY KEY NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"server_id" text NOT NULL,
	"embedding_profile_id" text NOT NULL,
	"rerank_profile_id" text,
	"asr_profile_id" text,
	"settings" jsonb NOT NULL,
	"owner_business_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "knowledge_bases_status_check" CHECK ("knowledge_bases"."status" in ('active', 'disabled'))
);
--> statement-breakpoint
CREATE TABLE "knowledge_folders" (
	"id" text PRIMARY KEY NOT NULL,
	"base_id" text NOT NULL,
	"parent_id" text,
	"name" text NOT NULL,
	"path" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "knowledge_model_profiles" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"endpoint_url" text NOT NULL,
	"model" text NOT NULL,
	"dimensions" integer,
	"embedding_protocol" text DEFAULT 'openai' NOT NULL,
	"image_input_enabled" boolean DEFAULT false NOT NULL,
	"secrets_encrypted" text,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "knowledge_model_profiles_kind_check" CHECK ("knowledge_model_profiles"."kind" in ('embedding', 'rerank', 'asr')),
	CONSTRAINT "knowledge_model_profiles_dimensions_check" CHECK (("knowledge_model_profiles"."kind" = 'embedding' and "knowledge_model_profiles"."dimensions" = 1024) or ("knowledge_model_profiles"."kind" in ('rerank', 'asr') and "knowledge_model_profiles"."dimensions" is null)),
	CONSTRAINT "knowledge_model_profiles_embedding_protocol_check" CHECK ("knowledge_model_profiles"."embedding_protocol" in ('openai', 'cohere_v2')),
	CONSTRAINT "knowledge_model_profiles_image_input_check" CHECK ("knowledge_model_profiles"."image_input_enabled" = false or ("knowledge_model_profiles"."kind" = 'embedding' and "knowledge_model_profiles"."embedding_protocol" = 'cohere_v2' and "knowledge_model_profiles"."model" = 'embed-v4.0')),
	CONSTRAINT "knowledge_model_profiles_asr_fields_check" CHECK ("knowledge_model_profiles"."kind" <> 'asr' or ("knowledge_model_profiles"."embedding_protocol" = 'openai' and "knowledge_model_profiles"."image_input_enabled" = false))
);
--> statement-breakpoint
CREATE TABLE "knowledge_tags" (
	"id" text PRIMARY KEY NOT NULL,
	"base_id" text NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "knowledge_chunks" (
	"id" text PRIMARY KEY NOT NULL,
	"base_id" text NOT NULL,
	"document_id" text NOT NULL,
	"version_id" text NOT NULL,
	"folder_id" text,
	"ordinal" integer NOT NULL,
	"parent_ordinal" integer,
	"index_role" text DEFAULT 'leaf' NOT NULL,
	"kind" text DEFAULT 'text' NOT NULL,
	"heading" text,
	"content" text DEFAULT '' NOT NULL,
	"search_text" text DEFAULT '' NOT NULL,
	"search_vector" "tsvector" GENERATED ALWAYS AS (to_tsvector('simple', search_text)) STORED,
	"embedding" vector(1024),
	"enabled" boolean DEFAULT true NOT NULL,
	"edited_by_user" boolean DEFAULT false NOT NULL,
	"page_from" integer,
	"page_to" integer,
	"locator" jsonb,
	"token_count" integer DEFAULT 0 NOT NULL,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "knowledge_chunks_kind_check" CHECK ("knowledge_chunks"."kind" in ('text', 'table', 'image')),
	CONSTRAINT "knowledge_chunks_index_role_check" CHECK ("knowledge_chunks"."index_role" in ('leaf', 'parent'))
);
--> statement-breakpoint
CREATE TABLE "knowledge_document_tags" (
	"document_id" text NOT NULL,
	"tag_id" text NOT NULL,
	"origin" text DEFAULT 'manual' NOT NULL,
	CONSTRAINT "knowledge_document_tags_origin_check" CHECK ("knowledge_document_tags"."origin" in ('manual', 'auto'))
);
--> statement-breakpoint
CREATE TABLE "knowledge_document_versions" (
	"id" text PRIMARY KEY NOT NULL,
	"document_id" text NOT NULL,
	"version" integer NOT NULL,
	"blob_sha256" text NOT NULL,
	"markdown_sha256" text NOT NULL,
	"original_filename" text NOT NULL,
	"mime_type" text NOT NULL,
	"size_bytes" bigint DEFAULT 0 NOT NULL,
	"source_revision" text,
	"origin" text DEFAULT 'source' NOT NULL,
	"parent_version_id" text,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"faq" jsonb,
	"parse_status" text NOT NULL,
	"page_map" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"images" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"embedding_profile_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "knowledge_document_versions_parse_status_check" CHECK ("knowledge_document_versions"."parse_status" in ('parsed', 'parse_failed')),
	CONSTRAINT "knowledge_document_versions_origin_check" CHECK ("knowledge_document_versions"."origin" in ('source', 'manual', 'faq', 'wiki'))
);
--> statement-breakpoint
CREATE TABLE "knowledge_documents" (
	"id" text PRIMARY KEY NOT NULL,
	"base_id" text NOT NULL,
	"folder_id" text,
	"title" text NOT NULL,
	"source_type" text NOT NULL,
	"content_kind" text DEFAULT 'document' NOT NULL,
	"source_id" text,
	"source_connection_id" text,
	"source_url" text,
	"source_path" text,
	"mime_type" text NOT NULL,
	"size_bytes" bigint DEFAULT 0 NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"disabled_reason" text,
	"current_version_id" text,
	"summary" text,
	"summary_status" text DEFAULT 'none' NOT NULL,
	"summary_version_id" text,
	"summary_generated_at" timestamp with time zone,
	"summary_error" text,
	"content_hash" text,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"last_synced_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "knowledge_documents_source_type_check" CHECK ("knowledge_documents"."source_type" in ('upload', 'url', 'feishu_wiki', 'feishu_drive', 'gitlab', 'github', 'feed', 'manual', 'lark_wiki', 'lark_drive', 'notion', 'confluence', 'yuque', 'dingtalk', 'ima', 'seafile', 'nextcloud')),
	CONSTRAINT "knowledge_documents_status_check" CHECK ("knowledge_documents"."status" in ('pending', 'processing', 'ready', 'failed', 'disabled')),
	CONSTRAINT "knowledge_documents_content_kind_check" CHECK ("knowledge_documents"."content_kind" in ('document', 'faq', 'wiki')),
	CONSTRAINT "knowledge_documents_disabled_reason_check" CHECK ("knowledge_documents"."disabled_reason" is null or "knowledge_documents"."disabled_reason" in ('manual', 'source', 'range', 'remote')),
	CONSTRAINT "knowledge_documents_disabled_status_check" CHECK (("knowledge_documents"."status" = 'disabled') = ("knowledge_documents"."disabled_reason" is not null)),
	CONSTRAINT "knowledge_documents_summary_status_check" CHECK ("knowledge_documents"."summary_status" in ('none', 'pending', 'generating', 'ready', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "knowledge_document_source_ranges" (
	"document_id" text NOT NULL,
	"range_id" text NOT NULL,
	CONSTRAINT "knowledge_document_source_ranges_pk" PRIMARY KEY("document_id","range_id")
);
--> statement-breakpoint
CREATE TABLE "knowledge_jobs" (
	"id" text PRIMARY KEY NOT NULL,
	"type" text NOT NULL,
	"base_id" text,
	"document_id" text,
	"source_id" text,
	"status" text DEFAULT 'queued' NOT NULL,
	"step" text,
	"progress" integer DEFAULT 0 NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"error" text,
	"result" jsonb,
	"payload" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	CONSTRAINT "knowledge_jobs_type_check" CHECK ("knowledge_jobs"."type" in ('ingest', 'reindex', 'sync', 'source_probe', 'wiki_generate', 'summary', 'tag_generate', 'cleanup')),
	CONSTRAINT "knowledge_jobs_status_check" CHECK ("knowledge_jobs"."status" in ('queued', 'running', 'succeeded', 'failed', 'cancelled'))
);
--> statement-breakpoint
CREATE TABLE "knowledge_source_ranges" (
	"id" text PRIMARY KEY NOT NULL,
	"source_id" text NOT NULL,
	"kind" text NOT NULL,
	"external_id" text NOT NULL,
	"ref" text,
	"paths" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	CONSTRAINT "knowledge_source_ranges_kind_check" CHECK ("knowledge_source_ranges"."kind" in ('wiki_space', 'wiki_node', 'drive_folder', 'gitlab_project', 'github_repo', 'feed', 'notion_page', 'notion_database', 'notion_data_source', 'confluence_space', 'confluence_page', 'yuque_repo', 'dingtalk_workspace', 'dingtalk_node', 'ima_kb', 'seafile_repo', 'nextcloud_path'))
);
--> statement-breakpoint
CREATE TABLE "knowledge_sources" (
	"id" text PRIMARY KEY NOT NULL,
	"base_id" text NOT NULL,
	"type" text NOT NULL,
	"name" text NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"secrets_encrypted" text,
	"status" text DEFAULT 'active' NOT NULL,
	"sync_cron" text,
	"cursor" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"last_sync_at" timestamp with time zone,
	"last_sync_status" text,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "knowledge_sources_type_check" CHECK ("knowledge_sources"."type" in ('feishu_wiki', 'feishu_drive', 'gitlab', 'github', 'feed', 'lark_wiki', 'lark_drive', 'notion', 'confluence', 'yuque', 'dingtalk', 'ima', 'seafile', 'nextcloud')),
	CONSTRAINT "knowledge_sources_status_check" CHECK ("knowledge_sources"."status" in ('active', 'paused', 'auth_error', 'disabled'))
);
--> statement-breakpoint
CREATE TABLE "knowledge_sync_items" (
	"id" text PRIMARY KEY NOT NULL,
	"sync_run_id" text NOT NULL,
	"source_id" text NOT NULL,
	"range_id" text,
	"external_id" text NOT NULL,
	"document_id" text,
	"status" text NOT NULL,
	"code" text NOT NULL,
	"message" text DEFAULT '' NOT NULL,
	"retryable" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "knowledge_sync_items_status_check" CHECK ("knowledge_sync_items"."status" in ('failed', 'skipped')),
	CONSTRAINT "knowledge_sync_items_message_check" CHECK (char_length("knowledge_sync_items"."message") <= 500)
);
--> statement-breakpoint
CREATE TABLE "knowledge_sync_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"source_id" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"started_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"cursor_before" jsonb,
	"cursor_after" jsonb,
	"stats" jsonb DEFAULT '{"listed":0,"created":0,"updated":0,"disabled":0,"failed":0}'::jsonb NOT NULL,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "knowledge_sync_runs_status_check" CHECK ("knowledge_sync_runs"."status" in ('queued', 'running', 'succeeded', 'failed', 'cancelled'))
);
--> statement-breakpoint
CREATE TABLE "knowledge_wiki_pages" (
	"id" text PRIMARY KEY NOT NULL,
	"base_id" text NOT NULL,
	"slug" text NOT NULL,
	"title" text NOT NULL,
	"parent_id" text,
	"position" integer DEFAULT 0 NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"current_version_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "knowledge_wiki_pages_status_check" CHECK ("knowledge_wiki_pages"."status" in ('draft', 'published', 'stale', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "knowledge_wiki_sources" (
	"page_id" text NOT NULL,
	"document_id" text,
	"version_id" text,
	"chunk_id" text,
	"stale" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "knowledge_wiki_versions" (
	"id" text PRIMARY KEY NOT NULL,
	"page_id" text NOT NULL,
	"version" integer NOT NULL,
	"markdown" text NOT NULL,
	"source_chunk_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"model" text NOT NULL,
	"generated_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "knowledge_wiki_versions_generated_by_check" CHECK ("knowledge_wiki_versions"."generated_by" in ('sdk', 'manual'))
);
--> statement-breakpoint
CREATE TABLE "memory_changes" (
	"id" text PRIMARY KEY NOT NULL,
	"business_id" text NOT NULL,
	"agent_id" text,
	"target" jsonb NOT NULL,
	"before" jsonb NOT NULL,
	"after" jsonb NOT NULL,
	"source_review_run_id" text,
	"reverses_change_id" text,
	"state" text DEFAULT 'applied' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "memory_reviews" (
	"run_id" text PRIMARY KEY NOT NULL,
	"business_id" text NOT NULL,
	"request_key" text NOT NULL,
	"request_hash" text NOT NULL,
	"model_agent_id" text NOT NULL,
	"target" jsonb NOT NULL,
	"sources" jsonb NOT NULL,
	"instruction" text DEFAULT '' NOT NULL,
	"before" jsonb NOT NULL,
	"proposal" jsonb,
	"decision" text DEFAULT 'pending' NOT NULL,
	"applied_change_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "memory_reviews_applied_change_check" CHECK (("memory_reviews"."decision" = 'applied') = ("memory_reviews"."applied_change_id" is not null))
);
--> statement-breakpoint
CREATE TABLE "user_preferences" (
	"business_id" text PRIMARY KEY NOT NULL,
	"content" text DEFAULT '' NOT NULL,
	"revision" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_preferences_revision_check" CHECK ("user_preferences"."revision" >= 0)
);
--> statement-breakpoint
CREATE TABLE "model_providers" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"protocol" text DEFAULT 'anthropic' NOT NULL,
	"base_url" text NOT NULL,
	"credential_encrypted" text NOT NULL,
	"models" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"priority" integer DEFAULT 100 NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"monthly_budget_usd" numeric(14, 4),
	"alert_ratio" numeric(4, 3) DEFAULT '0.800' NOT NULL,
	"last_error" text,
	"last_error_at" timestamp with time zone,
	"last_success_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "model_providers_priority_check" CHECK ("model_providers"."priority" >= 0),
	CONSTRAINT "model_providers_alert_ratio_check" CHECK ("model_providers"."alert_ratio" >= 0 and "model_providers"."alert_ratio" <= 1),
	CONSTRAINT "model_providers_budget_check" CHECK ("model_providers"."monthly_budget_usd" is null or "model_providers"."monthly_budget_usd" >= 0),
	CONSTRAINT "model_providers_protocol_check" CHECK ("model_providers"."protocol" = 'anthropic')
);
--> statement-breakpoint
CREATE TABLE "provider_request_logs" (
	"id" text PRIMARY KEY NOT NULL,
	"run_id" text,
	"provider_id" text NOT NULL,
	"model" text,
	"status_code" integer,
	"error_kind" text,
	"duration_ms" integer NOT NULL,
	"upstream_request_id" text,
	"failover_from_provider_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "provider_request_logs_error_kind_check" CHECK ("provider_request_logs"."error_kind" is null or "provider_request_logs"."error_kind" in ('network', 'timeout', 'rate_limit', 'auth', 'upstream', 'content_blocked'))
);
--> statement-breakpoint
CREATE TABLE "audit_log" (
	"id" text PRIMARY KEY NOT NULL,
	"actor" text DEFAULT 'system' NOT NULL,
	"actor_kind" text DEFAULT 'service' NOT NULL,
	"subject_business_id" text,
	"action" text NOT NULL,
	"target" text,
	"input_digest" text,
	"detail" jsonb,
	"status" text NOT NULL,
	"duration_ms" integer,
	"request_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"chain_seq" bigserial NOT NULL,
	"prev_hash" text,
	"hash" text
);
--> statement-breakpoint
CREATE TABLE "notifications" (
	"id" text PRIMARY KEY NOT NULL,
	"business_id" text NOT NULL,
	"kind" text NOT NULL,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"link" text NOT NULL,
	"source_id" text NOT NULL,
	"read_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notifications_kind_check" CHECK ("notifications"."kind" in ('approval', 'question', 'run_failed', 'schedule_failed', 'budget_alert', 'ops_alert', 'policy_approval', 'policy_violation'))
);
--> statement-breakpoint
CREATE TABLE "platform_bootstrap" (
	"id" text PRIMARY KEY NOT NULL,
	"admin_business_id" text,
	"roles_revision" integer DEFAULT 0 NOT NULL,
	"initialized_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "platform_bootstrap_revision_check" CHECK ("platform_bootstrap"."roles_revision" >= 0)
);
--> statement-breakpoint
CREATE TABLE "platform_settings" (
	"id" text PRIMARY KEY NOT NULL,
	"retention_run_days" integer DEFAULT 90 NOT NULL,
	"retention_message_days" integer DEFAULT 30 NOT NULL,
	"retention_agent_versions" integer DEFAULT 50 NOT NULL,
	"alert_run_failures_enabled" boolean DEFAULT true NOT NULL,
	"alert_run_failures_threshold" integer DEFAULT 5 NOT NULL,
	"alert_run_failures_window_minutes" integer DEFAULT 30 NOT NULL,
	"alert_queue_failed_enabled" boolean DEFAULT true NOT NULL,
	"alert_queue_failed_threshold" integer DEFAULT 1 NOT NULL,
	"alert_queue_waiting_enabled" boolean DEFAULT true NOT NULL,
	"alert_queue_waiting_threshold" integer DEFAULT 100 NOT NULL,
	"slo_enabled" boolean DEFAULT true NOT NULL,
	"slo_window_minutes" integer DEFAULT 60 NOT NULL,
	"slo_run_success_target" numeric(4, 3) DEFAULT '0.950' NOT NULL,
	"slo_run_p95_latency_ms" integer DEFAULT 120000 NOT NULL,
	"slo_queue_oldest_wait_ms" integer DEFAULT 60000 NOT NULL,
	"slo_provider_error_rate_target" numeric(4, 3) DEFAULT '0.050' NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" text,
	CONSTRAINT "platform_settings_run_failures_threshold_check" CHECK ("platform_settings"."alert_run_failures_threshold" > 0),
	CONSTRAINT "platform_settings_run_failures_window_check" CHECK ("platform_settings"."alert_run_failures_window_minutes" > 0),
	CONSTRAINT "platform_settings_queue_failed_threshold_check" CHECK ("platform_settings"."alert_queue_failed_threshold" > 0),
	CONSTRAINT "platform_settings_queue_waiting_threshold_check" CHECK ("platform_settings"."alert_queue_waiting_threshold" > 0),
	CONSTRAINT "platform_settings_slo_window_check" CHECK ("platform_settings"."slo_window_minutes" >= 5 and "platform_settings"."slo_window_minutes" <= 1440),
	CONSTRAINT "platform_settings_slo_run_success_check" CHECK ("platform_settings"."slo_run_success_target" >= 0 and "platform_settings"."slo_run_success_target" <= 1),
	CONSTRAINT "platform_settings_slo_p95_check" CHECK ("platform_settings"."slo_run_p95_latency_ms" > 0),
	CONSTRAINT "platform_settings_slo_queue_wait_check" CHECK ("platform_settings"."slo_queue_oldest_wait_ms" > 0),
	CONSTRAINT "platform_settings_slo_provider_error_check" CHECK ("platform_settings"."slo_provider_error_rate_target" >= 0 and "platform_settings"."slo_provider_error_rate_target" <= 1)
);
--> statement-breakpoint
CREATE TABLE "plugin_files" (
	"id" text PRIMARY KEY NOT NULL,
	"plugin_id" text NOT NULL,
	"path" text NOT NULL,
	"content" text DEFAULT '' NOT NULL,
	"executable" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "plugins" (
	"id" text PRIMARY KEY NOT NULL,
	"slug" text NOT NULL,
	"runtime_name" text NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"version" text DEFAULT '' NOT NULL,
	"manifest" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"source_id" text,
	"owner_business_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "agent_schedules" (
	"id" text PRIMARY KEY NOT NULL,
	"agent_id" text NOT NULL,
	"name" text NOT NULL,
	"created_by" text NOT NULL,
	"execute_as_business_id" text NOT NULL,
	"cron" text NOT NULL,
	"timezone" text DEFAULT 'Asia/Shanghai' NOT NULL,
	"missed_policy" text DEFAULT 'skip' NOT NULL,
	"prompt" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"last_run_at" timestamp with time zone,
	"next_due_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "approval_requests" (
	"id" text PRIMARY KEY NOT NULL,
	"run_id" text,
	"conversation_id" text,
	"channel_id" text,
	"message_id" text,
	"source" text,
	"server_id" text NOT NULL,
	"tool_name" text NOT NULL,
	"decision_hash" text,
	"superseded_at" timestamp with time zone,
	"arguments_summary" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"approved_at" timestamp with time zone,
	"approved_by_business_id" text,
	"denied_at" timestamp with time zone,
	"denied_by_business_id" text,
	"expires_at" timestamp with time zone,
	"expired_at" timestamp with time zone,
	"authorization_expires_at" timestamp with time zone,
	CONSTRAINT "approval_requests_decision_check" CHECK (not ("approval_requests"."approved_at" is not null and "approval_requests"."denied_at" is not null))
);
--> statement-breakpoint
CREATE TABLE "run_feedback" (
	"id" text PRIMARY KEY NOT NULL,
	"conversation_id" text NOT NULL,
	"run_id" text NOT NULL,
	"message_id" text,
	"output_path" text,
	"output_sha256" text,
	"decision" text NOT NULL,
	"rating" smallint,
	"comment" text DEFAULT '' NOT NULL,
	"reason" text DEFAULT '' NOT NULL,
	"eval_case_id" text,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "run_feedback_decision_check" CHECK ("run_feedback"."decision" in ('accepted', 'rejected')),
	CONSTRAINT "run_feedback_rating_check" CHECK ("run_feedback"."rating" is null or ("run_feedback"."rating" >= 1 and "run_feedback"."rating" <= 5)),
	CONSTRAINT "run_feedback_output_version_check" CHECK (("run_feedback"."output_path" is null) = ("run_feedback"."output_sha256" is null))
);
--> statement-breakpoint
CREATE TABLE "run_instructions" (
	"id" text PRIMARY KEY NOT NULL,
	"run_id" text NOT NULL,
	"channel_message_id" text NOT NULL,
	"body" text NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"delivered_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "run_questions" (
	"id" text PRIMARY KEY NOT NULL,
	"run_id" text NOT NULL,
	"request_id" text NOT NULL,
	"tool_use_id" text NOT NULL,
	"questions" jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"answers" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	"close_reason" text,
	CONSTRAINT "run_questions_status_check" CHECK ("run_questions"."status" in ('pending', 'answered', 'declined', 'closed', 'expired'))
);
--> statement-breakpoint
CREATE TABLE "runtime_environment_versions" (
	"id" text PRIMARY KEY NOT NULL,
	"environment_id" text NOT NULL,
	"dockerfile" text NOT NULL,
	"base_image_id" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"image_tag" text,
	"image_id" text,
	"build_log" text DEFAULT '' NOT NULL,
	"log_truncated" boolean DEFAULT false NOT NULL,
	"error" text,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "runtime_environment_versions_id_environment_idx" UNIQUE("id","environment_id"),
	CONSTRAINT "runtime_environment_versions_status_check" CHECK ("runtime_environment_versions"."status" in ('queued', 'building', 'ready', 'failed')),
	CONSTRAINT "runtime_environment_versions_ready_image_check" CHECK ("runtime_environment_versions"."status" <> 'ready' or "runtime_environment_versions"."image_id" is not null)
);
--> statement-breakpoint
CREATE TABLE "runtime_environments" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"dockerfile" text DEFAULT '# syntax=docker/dockerfile:1
ARG RUNTIME_BASE_IMAGE=agentport/sandbox:dev
FROM ${RUNTIME_BASE_IMAGE}

USER root
# 在下面安装额外系统包；安装归档与缓存要及时清理。
# RUN apk add --no-cache <package> && rm -rf /var/cache/apk/*

USER node
WORKDIR /app
' NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	"online_version_id" text,
	"owner_business_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "content_policies" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"direction" text NOT NULL,
	"action" text NOT NULL,
	"match_type" text NOT NULL,
	"pattern" text NOT NULL,
	"case_sensitive" boolean DEFAULT false NOT NULL,
	"agent_id" text,
	"priority" integer DEFAULT 100 NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "content_policies_priority_check" CHECK ("content_policies"."priority" >= 0),
	CONSTRAINT "content_policies_version_check" CHECK ("content_policies"."version" >= 1),
	CONSTRAINT "content_policies_direction_check" CHECK ("content_policies"."direction" in ('inbound', 'outbound')),
	CONSTRAINT "content_policies_action_check" CHECK ("content_policies"."action" in ('block', 'redact', 'require_approval')),
	CONSTRAINT "content_policies_match_type_check" CHECK ("content_policies"."match_type" in ('keyword', 'regex', 'secret', 'pii'))
);
--> statement-breakpoint
CREATE TABLE "policy_approvals" (
	"id" text PRIMARY KEY NOT NULL,
	"policy_id" text,
	"policy_name" text NOT NULL,
	"policy_version" integer NOT NULL,
	"source_kind" text NOT NULL,
	"source_id" text NOT NULL,
	"run_id" text,
	"channel_id" text,
	"payload_hash" text NOT NULL,
	"destination" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"requested_by" text NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_by" text,
	"decided_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	"note" text,
	"consumed_at" timestamp with time zone,
	CONSTRAINT "policy_approvals_status_check" CHECK ("policy_approvals"."status" in ('pending', 'approved', 'rejected', 'expired')),
	CONSTRAINT "policy_approvals_source_kind_check" CHECK ("policy_approvals"."source_kind" in ('run_prompt', 'channel_message', 'model_request', 'assistant_output'))
);
--> statement-breakpoint
CREATE TABLE "policy_events" (
	"id" text PRIMARY KEY NOT NULL,
	"policy_id" text,
	"policy_name" text NOT NULL,
	"policy_version" integer NOT NULL,
	"direction" text NOT NULL,
	"action" text NOT NULL,
	"source_kind" text NOT NULL,
	"source_id" text NOT NULL,
	"run_id" text,
	"channel_id" text,
	"actor" text,
	"match_digest" text NOT NULL,
	"snippet" text NOT NULL,
	"destination" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "policy_events_direction_check" CHECK ("policy_events"."direction" in ('inbound', 'outbound')),
	CONSTRAINT "policy_events_action_check" CHECK ("policy_events"."action" in ('block', 'redact', 'require_approval')),
	CONSTRAINT "policy_events_source_kind_check" CHECK ("policy_events"."source_kind" in ('run_prompt', 'channel_message', 'model_request', 'assistant_output'))
);
--> statement-breakpoint
CREATE TABLE "violation_cases" (
	"id" text PRIMARY KEY NOT NULL,
	"policy_id" text,
	"policy_name" text NOT NULL,
	"event_id" text,
	"run_id" text,
	"subject_kind" text NOT NULL,
	"subject_id" text NOT NULL,
	"severity" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"assignee_business_id" text,
	"summary" text NOT NULL,
	"resolution" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "violation_cases_subject_kind_check" CHECK ("violation_cases"."subject_kind" in ('user', 'agent', 'channel')),
	CONSTRAINT "violation_cases_severity_check" CHECK ("violation_cases"."severity" in ('low', 'medium', 'high')),
	CONSTRAINT "violation_cases_status_check" CHECK ("violation_cases"."status" in ('open', 'investigating', 'resolved', 'dismissed'))
);
--> statement-breakpoint
CREATE TABLE "api_tools" (
	"id" text PRIMARY KEY NOT NULL,
	"server_id" text NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"method" text NOT NULL,
	"path_template" text NOT NULL,
	"input_schema" jsonb NOT NULL,
	"output_schema" jsonb,
	"params_in" text DEFAULT 'query' NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"approval_mode" text DEFAULT 'allow' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "servers" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"config" jsonb NOT NULL,
	"secrets_encrypted" text,
	"owner_business_id" text,
	"last_tested_at" timestamp with time zone,
	"last_test_ok" boolean,
	"last_tool_count" integer,
	"last_test_runtime_environment" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "servers_kind_check" CHECK ("servers"."kind" in ('stdio', 'http', 'generated', 'knowledge', 'data_domain'))
);
--> statement-breakpoint
CREATE TABLE "skill_files" (
	"id" text PRIMARY KEY NOT NULL,
	"skill_id" text NOT NULL,
	"path" text NOT NULL,
	"content" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "skills" (
	"id" text PRIMARY KEY NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"body" text DEFAULT '' NOT NULL,
	"license" text,
	"compatibility" text,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"source_id" text,
	"owner_business_id" text,
	"status" text DEFAULT 'published' NOT NULL,
	"submitted_at" timestamp with time zone,
	"reviewed_at" timestamp with time zone,
	"reviewed_by" text,
	"review_note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "skills_status_check" CHECK ("skills"."status" in ('draft', 'pending', 'published', 'rejected'))
);
--> statement-breakpoint
CREATE TABLE "tool_approval_policies" (
	"id" text PRIMARY KEY NOT NULL,
	"agent_id" text,
	"server_id" text,
	"tool_id" text,
	"role" text,
	"http_method" text,
	"path_template" text,
	"approval_mode" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tool_approval_policies_approval_mode_check" CHECK ("tool_approval_policies"."approval_mode" in ('allow', 'ask', 'deny')),
	CONSTRAINT "tool_approval_policies_role_check" CHECK ("tool_approval_policies"."role" is null or "tool_approval_policies"."role" ~ '^(platform:[A-Za-z0-9_]+|agent:(owner|maintainer|user)|channel:(owner|admin|member|viewer)|service:(system|mcp))$')
);
--> statement-breakpoint
ALTER TABLE "agent_members" ADD CONSTRAINT "agent_members_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "role_permissions" ADD CONSTRAINT "role_permissions_role_id_roles_id_fk" FOREIGN KEY ("role_id") REFERENCES "public"."roles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_roles" ADD CONSTRAINT "user_roles_role_id_roles_id_fk" FOREIGN KEY ("role_id") REFERENCES "public"."roles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_favorites" ADD CONSTRAINT "agent_favorites_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_hook_files" ADD CONSTRAINT "agent_hook_files_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_output_styles" ADD CONSTRAINT "agent_output_styles_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_plugins" ADD CONSTRAINT "agent_plugins_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_plugins" ADD CONSTRAINT "agent_plugins_plugin_id_plugins_id_fk" FOREIGN KEY ("plugin_id") REFERENCES "public"."plugins"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_rules" ADD CONSTRAINT "agent_rules_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_servers" ADD CONSTRAINT "agent_servers_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_servers" ADD CONSTRAINT "agent_servers_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_skills" ADD CONSTRAINT "agent_skills_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_skills" ADD CONSTRAINT "agent_skills_skill_id_skills_id_fk" FOREIGN KEY ("skill_id") REFERENCES "public"."skills"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_versions" ADD CONSTRAINT "agent_versions_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_workflows" ADD CONSTRAINT "agent_workflows_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_parent_id_agents_id_fk" FOREIGN KEY ("parent_id") REFERENCES "public"."agents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_runtime_environment_id_runtime_environments_id_fk" FOREIGN KEY ("runtime_environment_id") REFERENCES "public"."runtime_environments"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "account" ADD CONSTRAINT "account_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "session" ADD CONSTRAINT "session_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_channel_trigger_message_id_channel_messages_id_fk" FOREIGN KEY ("channel_trigger_message_id") REFERENCES "public"."channel_messages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_provider_id_model_providers_id_fk" FOREIGN KEY ("provider_id") REFERENCES "public"."model_providers"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_served_provider_id_model_providers_id_fk" FOREIGN KEY ("served_provider_id") REFERENCES "public"."model_providers"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_agent_bindings" ADD CONSTRAINT "channel_agent_bindings_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_agent_bindings" ADD CONSTRAINT "channel_agent_bindings_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_agent_bindings" ADD CONSTRAINT "channel_agent_bindings_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_members" ADD CONSTRAINT "channel_members_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_messages" ADD CONSTRAINT "channel_messages_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_wakes" ADD CONSTRAINT "channel_wakes_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_wakes" ADD CONSTRAINT "channel_wakes_channel_message_id_channel_messages_id_fk" FOREIGN KEY ("channel_message_id") REFERENCES "public"."channel_messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_wakes" ADD CONSTRAINT "channel_wakes_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_parent_id_conversations_id_fk" FOREIGN KEY ("parent_id") REFERENCES "public"."conversations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_run_id_agent_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."agent_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_channel_message_id_channel_messages_id_fk" FOREIGN KEY ("channel_message_id") REFERENCES "public"."channel_messages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "output_shares" ADD CONSTRAINT "output_shares_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "data_domain_enrichment_proposals" ADD CONSTRAINT "data_domain_enrichment_proposals_data_domain_id_data_domains_id_fk" FOREIGN KEY ("data_domain_id") REFERENCES "public"."data_domains"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "data_domain_identities" ADD CONSTRAINT "data_domain_identities_data_domain_id_data_domains_id_fk" FOREIGN KEY ("data_domain_id") REFERENCES "public"."data_domains"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "data_domain_query_approvals" ADD CONSTRAINT "data_domain_query_approvals_data_domain_id_data_domains_id_fk" FOREIGN KEY ("data_domain_id") REFERENCES "public"."data_domains"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "data_domain_query_logs" ADD CONSTRAINT "data_domain_query_logs_data_domain_id_data_domains_id_fk" FOREIGN KEY ("data_domain_id") REFERENCES "public"."data_domains"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "data_domain_versions" ADD CONSTRAINT "data_domain_versions_data_domain_id_data_domains_id_fk" FOREIGN KEY ("data_domain_id") REFERENCES "public"."data_domains"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "data_domains" ADD CONSTRAINT "data_domains_online_version_fk" FOREIGN KEY ("online_version_id","id") REFERENCES "public"."data_domain_versions"("id","data_domain_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "eval_cases" ADD CONSTRAINT "eval_cases_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "eval_results" ADD CONSTRAINT "eval_results_eval_run_id_eval_runs_id_fk" FOREIGN KEY ("eval_run_id") REFERENCES "public"."eval_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "eval_results" ADD CONSTRAINT "eval_results_case_id_eval_cases_id_fk" FOREIGN KEY ("case_id") REFERENCES "public"."eval_cases"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "eval_results" ADD CONSTRAINT "eval_results_run_id_agent_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."agent_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "eval_runs" ADD CONSTRAINT "eval_runs_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "department_members" ADD CONSTRAINT "department_members_department_id_departments_id_fk" FOREIGN KEY ("department_id") REFERENCES "public"."departments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_endpoint_id_webhook_endpoints_id_fk" FOREIGN KEY ("endpoint_id") REFERENCES "public"."webhook_endpoints"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhook_endpoints" ADD CONSTRAINT "webhook_endpoints_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_base_pins" ADD CONSTRAINT "knowledge_base_pins_base_id_knowledge_bases_id_fk" FOREIGN KEY ("base_id") REFERENCES "public"."knowledge_bases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_bases" ADD CONSTRAINT "knowledge_bases_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_bases" ADD CONSTRAINT "knowledge_bases_embedding_profile_id_knowledge_model_profiles_id_fk" FOREIGN KEY ("embedding_profile_id") REFERENCES "public"."knowledge_model_profiles"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_bases" ADD CONSTRAINT "knowledge_bases_rerank_profile_id_knowledge_model_profiles_id_fk" FOREIGN KEY ("rerank_profile_id") REFERENCES "public"."knowledge_model_profiles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_bases" ADD CONSTRAINT "knowledge_bases_asr_profile_id_knowledge_model_profiles_id_fk" FOREIGN KEY ("asr_profile_id") REFERENCES "public"."knowledge_model_profiles"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_folders" ADD CONSTRAINT "knowledge_folders_base_id_knowledge_bases_id_fk" FOREIGN KEY ("base_id") REFERENCES "public"."knowledge_bases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_folders" ADD CONSTRAINT "knowledge_folders_parent_id_knowledge_folders_id_fk" FOREIGN KEY ("parent_id") REFERENCES "public"."knowledge_folders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_tags" ADD CONSTRAINT "knowledge_tags_base_id_knowledge_bases_id_fk" FOREIGN KEY ("base_id") REFERENCES "public"."knowledge_bases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_chunks" ADD CONSTRAINT "knowledge_chunks_base_id_knowledge_bases_id_fk" FOREIGN KEY ("base_id") REFERENCES "public"."knowledge_bases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_chunks" ADD CONSTRAINT "knowledge_chunks_document_id_knowledge_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."knowledge_documents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_chunks" ADD CONSTRAINT "knowledge_chunks_version_id_knowledge_document_versions_id_fk" FOREIGN KEY ("version_id") REFERENCES "public"."knowledge_document_versions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_chunks" ADD CONSTRAINT "knowledge_chunks_folder_id_knowledge_folders_id_fk" FOREIGN KEY ("folder_id") REFERENCES "public"."knowledge_folders"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_document_tags" ADD CONSTRAINT "knowledge_document_tags_document_id_knowledge_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."knowledge_documents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_document_tags" ADD CONSTRAINT "knowledge_document_tags_tag_id_knowledge_tags_id_fk" FOREIGN KEY ("tag_id") REFERENCES "public"."knowledge_tags"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_document_versions" ADD CONSTRAINT "knowledge_document_versions_document_id_knowledge_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."knowledge_documents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_document_versions" ADD CONSTRAINT "knowledge_document_versions_parent_version_id_knowledge_document_versions_id_fk" FOREIGN KEY ("parent_version_id") REFERENCES "public"."knowledge_document_versions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_document_versions" ADD CONSTRAINT "knowledge_document_versions_embedding_profile_id_knowledge_model_profiles_id_fk" FOREIGN KEY ("embedding_profile_id") REFERENCES "public"."knowledge_model_profiles"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_documents" ADD CONSTRAINT "knowledge_documents_base_id_knowledge_bases_id_fk" FOREIGN KEY ("base_id") REFERENCES "public"."knowledge_bases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_documents" ADD CONSTRAINT "knowledge_documents_folder_id_knowledge_folders_id_fk" FOREIGN KEY ("folder_id") REFERENCES "public"."knowledge_folders"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_document_source_ranges" ADD CONSTRAINT "knowledge_document_source_ranges_document_id_knowledge_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."knowledge_documents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_document_source_ranges" ADD CONSTRAINT "knowledge_document_source_ranges_range_id_knowledge_source_ranges_id_fk" FOREIGN KEY ("range_id") REFERENCES "public"."knowledge_source_ranges"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_jobs" ADD CONSTRAINT "knowledge_jobs_base_id_knowledge_bases_id_fk" FOREIGN KEY ("base_id") REFERENCES "public"."knowledge_bases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_jobs" ADD CONSTRAINT "knowledge_jobs_document_id_knowledge_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."knowledge_documents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_jobs" ADD CONSTRAINT "knowledge_jobs_source_id_knowledge_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."knowledge_sources"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_source_ranges" ADD CONSTRAINT "knowledge_source_ranges_source_id_knowledge_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."knowledge_sources"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_sources" ADD CONSTRAINT "knowledge_sources_base_id_knowledge_bases_id_fk" FOREIGN KEY ("base_id") REFERENCES "public"."knowledge_bases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_sync_items" ADD CONSTRAINT "knowledge_sync_items_sync_run_id_knowledge_sync_runs_id_fk" FOREIGN KEY ("sync_run_id") REFERENCES "public"."knowledge_sync_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_sync_items" ADD CONSTRAINT "knowledge_sync_items_source_id_knowledge_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."knowledge_sources"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_sync_items" ADD CONSTRAINT "knowledge_sync_items_range_id_knowledge_source_ranges_id_fk" FOREIGN KEY ("range_id") REFERENCES "public"."knowledge_source_ranges"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_sync_items" ADD CONSTRAINT "knowledge_sync_items_document_id_knowledge_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."knowledge_documents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_sync_runs" ADD CONSTRAINT "knowledge_sync_runs_source_id_knowledge_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."knowledge_sources"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_wiki_pages" ADD CONSTRAINT "knowledge_wiki_pages_base_id_knowledge_bases_id_fk" FOREIGN KEY ("base_id") REFERENCES "public"."knowledge_bases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_wiki_pages" ADD CONSTRAINT "knowledge_wiki_pages_parent_id_knowledge_wiki_pages_id_fk" FOREIGN KEY ("parent_id") REFERENCES "public"."knowledge_wiki_pages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_wiki_sources" ADD CONSTRAINT "knowledge_wiki_sources_page_id_knowledge_wiki_pages_id_fk" FOREIGN KEY ("page_id") REFERENCES "public"."knowledge_wiki_pages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_wiki_sources" ADD CONSTRAINT "knowledge_wiki_sources_document_id_knowledge_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."knowledge_documents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_wiki_sources" ADD CONSTRAINT "knowledge_wiki_sources_version_id_knowledge_document_versions_id_fk" FOREIGN KEY ("version_id") REFERENCES "public"."knowledge_document_versions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_wiki_sources" ADD CONSTRAINT "knowledge_wiki_sources_chunk_id_knowledge_chunks_id_fk" FOREIGN KEY ("chunk_id") REFERENCES "public"."knowledge_chunks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_wiki_versions" ADD CONSTRAINT "knowledge_wiki_versions_page_id_knowledge_wiki_pages_id_fk" FOREIGN KEY ("page_id") REFERENCES "public"."knowledge_wiki_pages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_changes" ADD CONSTRAINT "memory_changes_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_changes" ADD CONSTRAINT "memory_changes_source_review_run_id_agent_runs_id_fk" FOREIGN KEY ("source_review_run_id") REFERENCES "public"."agent_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_reviews" ADD CONSTRAINT "memory_reviews_run_id_agent_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."agent_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_reviews" ADD CONSTRAINT "memory_reviews_model_agent_id_agents_id_fk" FOREIGN KEY ("model_agent_id") REFERENCES "public"."agents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_reviews" ADD CONSTRAINT "memory_reviews_applied_change_id_memory_changes_id_fk" FOREIGN KEY ("applied_change_id") REFERENCES "public"."memory_changes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "provider_request_logs" ADD CONSTRAINT "provider_request_logs_provider_id_model_providers_id_fk" FOREIGN KEY ("provider_id") REFERENCES "public"."model_providers"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plugin_files" ADD CONSTRAINT "plugin_files_plugin_id_plugins_id_fk" FOREIGN KEY ("plugin_id") REFERENCES "public"."plugins"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_schedules" ADD CONSTRAINT "agent_schedules_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approval_requests" ADD CONSTRAINT "approval_requests_run_id_agent_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."agent_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approval_requests" ADD CONSTRAINT "approval_requests_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approval_requests" ADD CONSTRAINT "approval_requests_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approval_requests" ADD CONSTRAINT "approval_requests_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_feedback" ADD CONSTRAINT "run_feedback_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_feedback" ADD CONSTRAINT "run_feedback_run_id_agent_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."agent_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_feedback" ADD CONSTRAINT "run_feedback_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."messages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_feedback" ADD CONSTRAINT "run_feedback_eval_case_id_eval_cases_id_fk" FOREIGN KEY ("eval_case_id") REFERENCES "public"."eval_cases"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_instructions" ADD CONSTRAINT "run_instructions_run_id_agent_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."agent_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_instructions" ADD CONSTRAINT "run_instructions_channel_message_id_channel_messages_id_fk" FOREIGN KEY ("channel_message_id") REFERENCES "public"."channel_messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_questions" ADD CONSTRAINT "run_questions_run_id_agent_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."agent_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runtime_environment_versions" ADD CONSTRAINT "runtime_environment_versions_environment_id_runtime_environments_id_fk" FOREIGN KEY ("environment_id") REFERENCES "public"."runtime_environments"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runtime_environments" ADD CONSTRAINT "runtime_environments_online_version_fk" FOREIGN KEY ("online_version_id","id") REFERENCES "public"."runtime_environment_versions"("id","environment_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "policy_approvals" ADD CONSTRAINT "policy_approvals_policy_id_content_policies_id_fk" FOREIGN KEY ("policy_id") REFERENCES "public"."content_policies"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "policy_events" ADD CONSTRAINT "policy_events_policy_id_content_policies_id_fk" FOREIGN KEY ("policy_id") REFERENCES "public"."content_policies"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "violation_cases" ADD CONSTRAINT "violation_cases_policy_id_content_policies_id_fk" FOREIGN KEY ("policy_id") REFERENCES "public"."content_policies"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "api_tools" ADD CONSTRAINT "api_tools_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "skill_files" ADD CONSTRAINT "skill_files_skill_id_skills_id_fk" FOREIGN KEY ("skill_id") REFERENCES "public"."skills"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tool_approval_policies" ADD CONSTRAINT "tool_approval_policies_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tool_approval_policies" ADD CONSTRAINT "tool_approval_policies_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tool_approval_policies" ADD CONSTRAINT "tool_approval_policies_tool_id_api_tools_id_fk" FOREIGN KEY ("tool_id") REFERENCES "public"."api_tools"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_members_pk" ON "agent_members" USING btree ("agent_id","business_id");--> statement-breakpoint
CREATE INDEX "agent_members_business_idx" ON "agent_members" USING btree ("business_id");--> statement-breakpoint
CREATE UNIQUE INDEX "role_permissions_pk" ON "role_permissions" USING btree ("role_id","permission_id","scope");--> statement-breakpoint
CREATE INDEX "role_permissions_permission_idx" ON "role_permissions" USING btree ("permission_id");--> statement-breakpoint
CREATE UNIQUE INDEX "roles_name_idx" ON "roles" USING btree ("name");--> statement-breakpoint
CREATE UNIQUE INDEX "roles_system_key_idx" ON "roles" USING btree ("system_key");--> statement-breakpoint
CREATE UNIQUE INDEX "user_roles_pk" ON "user_roles" USING btree ("business_id","role_id");--> statement-breakpoint
CREATE INDEX "user_roles_role_idx" ON "user_roles" USING btree ("role_id");--> statement-breakpoint
CREATE INDEX "agent_favorites_business_idx" ON "agent_favorites" USING btree ("business_id");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_hook_files_agent_path_idx" ON "agent_hook_files" USING btree ("agent_id","path");--> statement-breakpoint
CREATE INDEX "agent_hook_files_agent_idx" ON "agent_hook_files" USING btree ("agent_id");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_output_styles_agent_slug_idx" ON "agent_output_styles" USING btree ("agent_id","slug");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_output_styles_selected_idx" ON "agent_output_styles" USING btree ("agent_id") WHERE "agent_output_styles"."is_selected" = true;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_plugins_pk" ON "agent_plugins" USING btree ("agent_id","plugin_id");--> statement-breakpoint
CREATE INDEX "agent_plugins_plugin_idx" ON "agent_plugins" USING btree ("plugin_id");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_rules_agent_slug_idx" ON "agent_rules" USING btree ("agent_id","slug");--> statement-breakpoint
CREATE INDEX "agent_rules_agent_idx" ON "agent_rules" USING btree ("agent_id");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_servers_pk" ON "agent_servers" USING btree ("agent_id","server_id");--> statement-breakpoint
CREATE INDEX "agent_servers_server_idx" ON "agent_servers" USING btree ("server_id");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_skills_pk" ON "agent_skills" USING btree ("agent_id","skill_id");--> statement-breakpoint
CREATE INDEX "agent_skills_skill_idx" ON "agent_skills" USING btree ("skill_id");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_versions_agent_version_idx" ON "agent_versions" USING btree ("agent_id","version");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_workflows_agent_slug_idx" ON "agent_workflows" USING btree ("agent_id","slug");--> statement-breakpoint
CREATE INDEX "agent_workflows_agent_idx" ON "agent_workflows" USING btree ("agent_id");--> statement-breakpoint
CREATE UNIQUE INDEX "agents_slug_idx" ON "agents" USING btree ("slug");--> statement-breakpoint
CREATE UNIQUE INDEX "agents_single_default_idx" ON "agents" USING btree ("is_default") WHERE "agents"."is_default" = true;--> statement-breakpoint
CREATE INDEX "agents_owner_idx" ON "agents" USING btree ("owner_business_id");--> statement-breakpoint
CREATE INDEX "agents_parent_idx" ON "agents" USING btree ("parent_id");--> statement-breakpoint
CREATE INDEX "agents_runtime_environment_idx" ON "agents" USING btree ("runtime_environment_id") WHERE "agents"."runtime_environment_id" is not null;--> statement-breakpoint
CREATE INDEX "agents_visibility_idx" ON "agents" USING btree ("visibility");--> statement-breakpoint
CREATE INDEX "agents_archived_idx" ON "agents" USING btree ("archived_at") WHERE "agents"."archived_at" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "account_provider_account_idx" ON "account" USING btree ("provider_id","account_id");--> statement-breakpoint
CREATE INDEX "account_user_idx" ON "account" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "session_token_idx" ON "session" USING btree ("token");--> statement-breakpoint
CREATE INDEX "session_user_idx" ON "session" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "user_email_idx" ON "user" USING btree ("email");--> statement-breakpoint
CREATE UNIQUE INDEX "user_username_idx" ON "user" USING btree ("username");--> statement-breakpoint
CREATE UNIQUE INDEX "user_business_id_idx" ON "user" USING btree ("business_id");--> statement-breakpoint
CREATE INDEX "verification_identifier_idx" ON "verification" USING btree ("identifier");--> statement-breakpoint
CREATE INDEX "agent_runs_conversation_idx" ON "agent_runs" USING btree ("conversation_id");--> statement-breakpoint
CREATE INDEX "agent_runs_initiated_by_idx" ON "agent_runs" USING btree ("initiated_by");--> statement-breakpoint
CREATE INDEX "agent_runs_trigger_idx" ON "agent_runs" USING btree ("trigger");--> statement-breakpoint
CREATE INDEX "agent_runs_model_token_idx" ON "agent_runs" USING btree ("model_token_hash") WHERE "agent_runs"."model_token_hash" is not null;--> statement-breakpoint
CREATE INDEX "agent_runs_started_idx" ON "agent_runs" USING btree ("started_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "agent_runs_recent_idx" ON "agent_runs" USING btree ("started_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "agent_runs_agent_started_idx" ON "agent_runs" USING btree ("agent_id","started_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "agent_runs_running_idx" ON "agent_runs" USING btree ("status") WHERE "agent_runs"."status" = 'running';--> statement-breakpoint
CREATE INDEX "agent_runs_status_started_idx" ON "agent_runs" USING btree ("status","started_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "agent_runs_channel_trigger_idx" ON "agent_runs" USING btree ("channel_id","channel_trigger_message_id","agent_id") WHERE "agent_runs"."channel_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_runs_retry_of_idx" ON "agent_runs" USING btree ("retry_of_run_id") WHERE "agent_runs"."retry_of_run_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "channel_agent_bindings_channel_agent_idx" ON "channel_agent_bindings" USING btree ("channel_id","agent_id");--> statement-breakpoint
CREATE INDEX "channel_agent_bindings_agent_idx" ON "channel_agent_bindings" USING btree ("agent_id");--> statement-breakpoint
CREATE INDEX "channel_agent_bindings_conversation_idx" ON "channel_agent_bindings" USING btree ("conversation_id");--> statement-breakpoint
CREATE INDEX "channel_members_business_idx" ON "channel_members" USING btree ("business_id");--> statement-breakpoint
CREATE INDEX "channel_messages_channel_seq_idx" ON "channel_messages" USING btree ("channel_id","seq");--> statement-breakpoint
CREATE UNIQUE INDEX "channel_messages_client_message_idx" ON "channel_messages" USING btree ("channel_id","client_message_id") WHERE "channel_messages"."client_message_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "channel_messages_source_message_idx" ON "channel_messages" USING btree ("source_message_id") WHERE "channel_messages"."source_message_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "channel_messages_agent_run_uniq" ON "channel_messages" USING btree ("channel_id","run_id") WHERE "channel_messages"."kind" = 'agent' and "channel_messages"."run_id" is not null;--> statement-breakpoint
CREATE INDEX "channel_wakes_message_agent_idx" ON "channel_wakes" USING btree ("channel_message_id","agent_id");--> statement-breakpoint
CREATE INDEX "channel_wakes_status_next_idx" ON "channel_wakes" USING btree ("status","next_attempt_at");--> statement-breakpoint
CREATE INDEX "conversations_agent_idx" ON "conversations" USING btree ("agent_id");--> statement-breakpoint
CREATE INDEX "conversations_parent_idx" ON "conversations" USING btree ("parent_id");--> statement-breakpoint
CREATE INDEX "conversations_last_message_idx" ON "conversations" USING btree ("last_message_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "conversations_created_by_idx" ON "conversations" USING btree ("created_by");--> statement-breakpoint
CREATE UNIQUE INDEX "conversations_channel_agent_idx" ON "conversations" USING btree ("channel_id","agent_id") WHERE "conversations"."channel_id" is not null;--> statement-breakpoint
CREATE INDEX "messages_conversation_idx" ON "messages" USING btree ("conversation_id","created_at","id");--> statement-breakpoint
CREATE INDEX "messages_run_idx" ON "messages" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "messages_sender_idx" ON "messages" USING btree ("sender_business_id");--> statement-breakpoint
CREATE INDEX "output_shares_conversation_idx" ON "output_shares" USING btree ("conversation_id");--> statement-breakpoint
CREATE UNIQUE INDEX "output_shares_token_hash_idx" ON "output_shares" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "data_domain_enrichment_proposals_domain_created_idx" ON "data_domain_enrichment_proposals" USING btree ("data_domain_id","created_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "data_domain_identities_domain_business_idx" ON "data_domain_identities" USING btree ("data_domain_id","business_id");--> statement-breakpoint
CREATE INDEX "data_domain_identities_domain_idx" ON "data_domain_identities" USING btree ("data_domain_id");--> statement-breakpoint
CREATE INDEX "data_domain_query_approvals_domain_created_idx" ON "data_domain_query_approvals" USING btree ("data_domain_id","requested_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "data_domain_query_approvals_pending_uniq" ON "data_domain_query_approvals" USING btree ("data_domain_id","run_id","sql_hash") WHERE "data_domain_query_approvals"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "data_domain_query_logs_domain_created_idx" ON "data_domain_query_logs" USING btree ("data_domain_id","created_at","id");--> statement-breakpoint
CREATE INDEX "data_domain_query_logs_run_idx" ON "data_domain_query_logs" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "data_domain_versions_domain_created_idx" ON "data_domain_versions" USING btree ("data_domain_id","created_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "data_domains_slug_idx" ON "data_domains" USING btree ("slug");--> statement-breakpoint
CREATE INDEX "eval_cases_agent_idx" ON "eval_cases" USING btree ("agent_id");--> statement-breakpoint
CREATE INDEX "eval_cases_source_run_idx" ON "eval_cases" USING btree ("source_run_id") WHERE "eval_cases"."source_run_id" is not null;--> statement-breakpoint
CREATE INDEX "eval_results_run_idx" ON "eval_results" USING btree ("eval_run_id");--> statement-breakpoint
CREATE UNIQUE INDEX "eval_results_run_case_idx" ON "eval_results" USING btree ("eval_run_id","case_id");--> statement-breakpoint
CREATE INDEX "eval_runs_agent_created_idx" ON "eval_runs" USING btree ("agent_id","created_at","id");--> statement-breakpoint
CREATE INDEX "eval_runs_created_idx" ON "eval_runs" USING btree ("created_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "eval_runs_agent_running_idx" ON "eval_runs" USING btree ("agent_id") WHERE "eval_runs"."status" = 'running';--> statement-breakpoint
CREATE INDEX "budget_limits_scope_idx" ON "budget_limits" USING btree ("scope_kind","scope_id");--> statement-breakpoint
CREATE UNIQUE INDEX "department_members_business_idx" ON "department_members" USING btree ("business_id");--> statement-breakpoint
CREATE INDEX "resource_grants_business_kind_idx" ON "resource_grants" USING btree ("business_id","resource_kind");--> statement-breakpoint
CREATE UNIQUE INDEX "api_tokens_token_hash_idx" ON "api_tokens" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "api_tokens_owner_idx" ON "api_tokens" USING btree ("owner_business_id");--> statement-breakpoint
CREATE UNIQUE INDEX "external_request_keys_key_idx" ON "external_request_keys" USING btree ("source_kind","source_id","idempotency_key");--> statement-breakpoint
CREATE UNIQUE INDEX "webhook_deliveries_event_idx" ON "webhook_deliveries" USING btree ("endpoint_id","event_type","source_id");--> statement-breakpoint
CREATE INDEX "webhook_deliveries_status_next_idx" ON "webhook_deliveries" USING btree ("status","next_attempt_at");--> statement-breakpoint
CREATE INDEX "webhook_endpoints_owner_idx" ON "webhook_endpoints" USING btree ("owner_business_id");--> statement-breakpoint
CREATE INDEX "webhook_endpoints_direction_idx" ON "webhook_endpoints" USING btree ("direction");--> statement-breakpoint
CREATE UNIQUE INDEX "knowledge_base_pins_pk" ON "knowledge_base_pins" USING btree ("business_id","base_id");--> statement-breakpoint
CREATE INDEX "knowledge_base_pins_business_idx" ON "knowledge_base_pins" USING btree ("business_id","pinned_at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "knowledge_bases_slug_idx" ON "knowledge_bases" USING btree ("slug");--> statement-breakpoint
CREATE UNIQUE INDEX "knowledge_bases_server_idx" ON "knowledge_bases" USING btree ("server_id");--> statement-breakpoint
CREATE INDEX "knowledge_bases_asr_profile_idx" ON "knowledge_bases" USING btree ("asr_profile_id");--> statement-breakpoint
CREATE UNIQUE INDEX "knowledge_folders_base_path_idx" ON "knowledge_folders" USING btree ("base_id","path");--> statement-breakpoint
CREATE INDEX "knowledge_folders_base_parent_idx" ON "knowledge_folders" USING btree ("base_id","parent_id");--> statement-breakpoint
CREATE UNIQUE INDEX "knowledge_model_profiles_kind_name_idx" ON "knowledge_model_profiles" USING btree ("kind","name");--> statement-breakpoint
CREATE UNIQUE INDEX "knowledge_tags_base_name_idx" ON "knowledge_tags" USING btree ("base_id","name");--> statement-breakpoint
CREATE UNIQUE INDEX "knowledge_chunks_version_ordinal_idx" ON "knowledge_chunks" USING btree ("version_id","ordinal");--> statement-breakpoint
CREATE INDEX "knowledge_chunks_search_idx" ON "knowledge_chunks" USING gin ("search_vector");--> statement-breakpoint
CREATE INDEX "knowledge_chunks_base_document_idx" ON "knowledge_chunks" USING btree ("base_id","document_id");--> statement-breakpoint
CREATE UNIQUE INDEX "knowledge_document_tags_pk" ON "knowledge_document_tags" USING btree ("document_id","tag_id");--> statement-breakpoint
CREATE INDEX "knowledge_document_tags_tag_idx" ON "knowledge_document_tags" USING btree ("tag_id");--> statement-breakpoint
CREATE UNIQUE INDEX "knowledge_document_versions_document_version_idx" ON "knowledge_document_versions" USING btree ("document_id","version");--> statement-breakpoint
CREATE INDEX "knowledge_document_versions_blob_idx" ON "knowledge_document_versions" USING btree ("blob_sha256");--> statement-breakpoint
CREATE INDEX "knowledge_document_versions_parent_idx" ON "knowledge_document_versions" USING btree ("parent_version_id");--> statement-breakpoint
CREATE INDEX "knowledge_documents_base_status_idx" ON "knowledge_documents" USING btree ("base_id","status","updated_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "knowledge_documents_base_folder_idx" ON "knowledge_documents" USING btree ("base_id","folder_id");--> statement-breakpoint
CREATE INDEX "knowledge_documents_base_kind_updated_idx" ON "knowledge_documents" USING btree ("base_id","content_kind","updated_at");--> statement-breakpoint
CREATE INDEX "knowledge_documents_source_connection_idx" ON "knowledge_documents" USING btree ("source_connection_id");--> statement-breakpoint
CREATE UNIQUE INDEX "knowledge_documents_source_idx" ON "knowledge_documents" USING btree ("base_id","source_type","source_id") WHERE "knowledge_documents"."source_id" is not null;--> statement-breakpoint
CREATE INDEX "knowledge_document_source_ranges_range_idx" ON "knowledge_document_source_ranges" USING btree ("range_id");--> statement-breakpoint
CREATE INDEX "knowledge_jobs_status_created_idx" ON "knowledge_jobs" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "knowledge_jobs_base_created_idx" ON "knowledge_jobs" USING btree ("base_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "knowledge_jobs_document_idx" ON "knowledge_jobs" USING btree ("document_id");--> statement-breakpoint
CREATE UNIQUE INDEX "knowledge_source_ranges_scope_idx" ON "knowledge_source_ranges" USING btree ("source_id","kind","external_id",coalesce("ref", ''));--> statement-breakpoint
CREATE INDEX "knowledge_sources_base_idx" ON "knowledge_sources" USING btree ("base_id");--> statement-breakpoint
CREATE INDEX "knowledge_sync_items_run_idx" ON "knowledge_sync_items" USING btree ("sync_run_id","created_at");--> statement-breakpoint
CREATE INDEX "knowledge_sync_items_source_idx" ON "knowledge_sync_items" USING btree ("source_id","created_at");--> statement-breakpoint
CREATE INDEX "knowledge_sync_runs_source_idx" ON "knowledge_sync_runs" USING btree ("source_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "knowledge_wiki_pages_base_slug_idx" ON "knowledge_wiki_pages" USING btree ("base_id","slug");--> statement-breakpoint
CREATE INDEX "knowledge_wiki_pages_base_parent_idx" ON "knowledge_wiki_pages" USING btree ("base_id","parent_id","position");--> statement-breakpoint
CREATE UNIQUE INDEX "knowledge_wiki_sources_page_chunk_idx" ON "knowledge_wiki_sources" USING btree ("page_id","chunk_id");--> statement-breakpoint
CREATE INDEX "knowledge_wiki_sources_document_idx" ON "knowledge_wiki_sources" USING btree ("document_id");--> statement-breakpoint
CREATE UNIQUE INDEX "knowledge_wiki_versions_page_version_idx" ON "knowledge_wiki_versions" USING btree ("page_id","version");--> statement-breakpoint
CREATE INDEX "memory_changes_business_created_idx" ON "memory_changes" USING btree ("business_id","created_at");--> statement-breakpoint
CREATE INDEX "memory_changes_agent_created_idx" ON "memory_changes" USING btree ("agent_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "memory_reviews_business_request_idx" ON "memory_reviews" USING btree ("business_id","request_key");--> statement-breakpoint
CREATE UNIQUE INDEX "model_providers_name_idx" ON "model_providers" USING btree ("name");--> statement-breakpoint
CREATE INDEX "model_providers_enabled_priority_idx" ON "model_providers" USING btree ("enabled","priority");--> statement-breakpoint
CREATE INDEX "provider_request_logs_provider_created_idx" ON "provider_request_logs" USING btree ("provider_id","created_at");--> statement-breakpoint
CREATE INDEX "provider_request_logs_run_idx" ON "provider_request_logs" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "provider_request_logs_created_idx" ON "provider_request_logs" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "audit_log_created_idx" ON "audit_log" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "audit_log_chain_seq_idx" ON "audit_log" USING btree ("chain_seq");--> statement-breakpoint
CREATE INDEX "audit_log_action_created_idx" ON "audit_log" USING btree ("action" text_pattern_ops,"created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "notifications_dedupe_idx" ON "notifications" USING btree ("business_id","kind","source_id");--> statement-breakpoint
CREATE INDEX "notifications_list_idx" ON "notifications" USING btree ("business_id","created_at","id");--> statement-breakpoint
CREATE INDEX "notifications_unread_idx" ON "notifications" USING btree ("business_id","created_at") WHERE "notifications"."read_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "plugin_files_plugin_path_idx" ON "plugin_files" USING btree ("plugin_id","path");--> statement-breakpoint
CREATE INDEX "plugin_files_plugin_idx" ON "plugin_files" USING btree ("plugin_id");--> statement-breakpoint
CREATE UNIQUE INDEX "plugins_slug_idx" ON "plugins" USING btree ("slug");--> statement-breakpoint
CREATE UNIQUE INDEX "plugins_runtime_name_idx" ON "plugins" USING btree ("runtime_name");--> statement-breakpoint
CREATE UNIQUE INDEX "plugins_source_id_idx" ON "plugins" USING btree ("source_id");--> statement-breakpoint
CREATE INDEX "agent_schedules_due_idx" ON "agent_schedules" USING btree ("next_due_at") WHERE "agent_schedules"."enabled" = true;--> statement-breakpoint
CREATE INDEX "agent_schedules_agent_idx" ON "agent_schedules" USING btree ("agent_id");--> statement-breakpoint
CREATE UNIQUE INDEX "approval_requests_run_server_tool_decision_idx" ON "approval_requests" USING btree ("run_id","server_id","tool_name","decision_hash") WHERE "approval_requests"."superseded_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "approval_requests_openui_idx" ON "approval_requests" USING btree ("conversation_id","server_id","tool_name","decision_hash") WHERE "approval_requests"."run_id" is null;--> statement-breakpoint
CREATE INDEX "approval_requests_conversation_idx" ON "approval_requests" USING btree ("conversation_id") WHERE "approval_requests"."run_id" is null;--> statement-breakpoint
CREATE INDEX "run_feedback_run_created_idx" ON "run_feedback" USING btree ("run_id","created_at","id");--> statement-breakpoint
CREATE INDEX "run_feedback_eval_case_idx" ON "run_feedback" USING btree ("eval_case_id") WHERE "run_feedback"."eval_case_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "run_instructions_run_message_idx" ON "run_instructions" USING btree ("run_id","channel_message_id") WHERE "run_instructions"."channel_message_id" is not null;--> statement-breakpoint
CREATE INDEX "run_instructions_run_delivered_idx" ON "run_instructions" USING btree ("run_id","delivered_at");--> statement-breakpoint
CREATE UNIQUE INDEX "run_questions_run_request_idx" ON "run_questions" USING btree ("run_id","request_id");--> statement-breakpoint
CREATE INDEX "runtime_environment_versions_environment_created_idx" ON "runtime_environment_versions" USING btree ("environment_id","created_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "runtime_environments_name_idx" ON "runtime_environments" USING btree ("name");--> statement-breakpoint
CREATE UNIQUE INDEX "runtime_environments_default_idx" ON "runtime_environments" USING btree ("is_default") WHERE "runtime_environments"."is_default" = true;--> statement-breakpoint
CREATE INDEX "content_policies_direction_enabled_idx" ON "content_policies" USING btree ("direction","enabled","priority");--> statement-breakpoint
CREATE INDEX "policy_approvals_status_expires_idx" ON "policy_approvals" USING btree ("status","expires_at");--> statement-breakpoint
CREATE INDEX "policy_approvals_requester_hash_idx" ON "policy_approvals" USING btree ("requested_by","payload_hash");--> statement-breakpoint
CREATE INDEX "policy_events_created_idx" ON "policy_events" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "policy_events_run_idx" ON "policy_events" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "policy_events_policy_created_idx" ON "policy_events" USING btree ("policy_id","created_at");--> statement-breakpoint
CREATE INDEX "violation_cases_status_created_idx" ON "violation_cases" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "violation_cases_assignee_idx" ON "violation_cases" USING btree ("assignee_business_id");--> statement-breakpoint
CREATE UNIQUE INDEX "api_tools_server_name_idx" ON "api_tools" USING btree ("server_id","name");--> statement-breakpoint
CREATE UNIQUE INDEX "servers_name_idx" ON "servers" USING btree ("name");--> statement-breakpoint
CREATE UNIQUE INDEX "skill_files_skill_path_idx" ON "skill_files" USING btree ("skill_id","path");--> statement-breakpoint
CREATE INDEX "skill_files_skill_idx" ON "skill_files" USING btree ("skill_id");--> statement-breakpoint
CREATE UNIQUE INDEX "skills_slug_idx" ON "skills" USING btree ("slug");--> statement-breakpoint
CREATE UNIQUE INDEX "skills_source_id_idx" ON "skills" USING btree ("source_id");--> statement-breakpoint
CREATE INDEX "skills_status_updated_idx" ON "skills" USING btree ("status","updated_at");--> statement-breakpoint
CREATE INDEX "tool_approval_policies_lookup_idx" ON "tool_approval_policies" USING btree ("enabled","server_id","agent_id");--> statement-breakpoint
CREATE INDEX "knowledge_chunks_embedding_idx" ON "knowledge_chunks" USING hnsw ("embedding" vector_cosine_ops) WHERE "knowledge_chunks"."enabled" and "knowledge_chunks"."embedding" is not null;--> statement-breakpoint
CREATE FUNCTION refresh_conversation_last_message() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    UPDATE conversations c SET last_message_at = COALESCE(
      (SELECT max(m.created_at) FROM messages m WHERE m.conversation_id = c.id), c.created_at)
    WHERE c.id IN (SELECT conversation_id FROM new_rows);
  ELSE
    UPDATE conversations c SET last_message_at = COALESCE(
      (SELECT max(m.created_at) FROM messages m WHERE m.conversation_id = c.id), c.created_at)
    WHERE c.id IN (SELECT conversation_id FROM old_rows);
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER messages_last_message_ins
AFTER INSERT ON messages
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION refresh_conversation_last_message();
--> statement-breakpoint
CREATE TRIGGER messages_last_message_del
AFTER DELETE ON messages
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION refresh_conversation_last_message();

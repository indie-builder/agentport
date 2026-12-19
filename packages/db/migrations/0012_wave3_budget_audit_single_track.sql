INSERT INTO "budget_limits" ("id", "scope_kind", "scope_id", "metric", "limit_value", "alert_ratio", "enabled", "created_at", "updated_at")
SELECT
  CASE
    WHEN a."id" ~ '^agt_[0-9a-hjkmnp-tv-z]{26}$' THEN 'bl_' || substr(a."id", 5)
    ELSE 'bl_' || substr(md5('budget_limit:agent:' || a."id"), 1, 26)
  END,
  'agent',
  a."id",
  'cost_usd_month',
  a."monthly_budget_usd",
  LEAST(GREATEST(COALESCE(a."budget_alert_ratio", 0.800), 0), 1),
  true,
  a."created_at",
  a."updated_at"
FROM "agents" a
WHERE a."monthly_budget_usd" IS NOT NULL AND a."monthly_budget_usd" >= 0
ON CONFLICT DO NOTHING;--> statement-breakpoint
UPDATE "agent_versions"
SET "definition" = jsonb_set("definition", '{agent}', ("definition"->'agent') - 'monthlyBudgetUsd' - 'budgetAlertRatio')
WHERE ("definition"->'agent') ?| ARRAY['monthlyBudgetUsd', 'budgetAlertRatio'];--> statement-breakpoint
UPDATE "agent_runs"
SET "definition_snapshot" = jsonb_set("definition_snapshot", '{agent}', ("definition_snapshot"->'agent') - 'monthlyBudgetUsd' - 'budgetAlertRatio')
WHERE "definition_snapshot" IS NOT NULL AND ("definition_snapshot"->'agent') ?| ARRAY['monthlyBudgetUsd', 'budgetAlertRatio'];--> statement-breakpoint
UPDATE "eval_runs"
SET "definition_snapshot" = jsonb_set("definition_snapshot", '{agent}', ("definition_snapshot"->'agent') - 'monthlyBudgetUsd' - 'budgetAlertRatio')
WHERE "definition_snapshot" IS NOT NULL AND ("definition_snapshot"->'agent') ?| ARRAY['monthlyBudgetUsd', 'budgetAlertRatio'];--> statement-breakpoint
UPDATE "audit_log"
SET "hash" = 'legacy:' || "id"
WHERE "hash" IS NULL;--> statement-breakpoint
UPDATE "runtime_environments"
SET "dockerfile" = replace("dockerfile", E'\nUSER node\n', E'\nUSER bun\n')
WHERE "dockerfile" LIKE E'%\nUSER node\n%';--> statement-breakpoint
ALTER TABLE "audit_log" ALTER COLUMN "hash" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "runtime_environments" ALTER COLUMN "dockerfile" SET DEFAULT '# syntax=docker/dockerfile:1
ARG RUNTIME_BASE_IMAGE=agentport/sandbox:dev
FROM ${RUNTIME_BASE_IMAGE}

USER root
# 在下面安装额外系统包；安装归档与缓存要及时清理。
# RUN apk add --no-cache <package> && rm -rf /var/cache/apk/*

USER bun
WORKDIR /app
';--> statement-breakpoint
ALTER TABLE "agents" DROP COLUMN "monthly_budget_usd";--> statement-breakpoint
ALTER TABLE "agents" DROP COLUMN "budget_alert_ratio";

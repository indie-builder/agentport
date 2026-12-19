UPDATE "agents"
SET "role" = '通用助手'
WHERE "role" NOT IN ('通用助手', '前端工程师', '后端工程师', '测试工程师', '产品经理', '数据分析师', 'UI 设计师', '内容运营专员', 'DevOps 工程师', '项目管理员', '群聊答疑专员', '运维工程师', '数字分身');--> statement-breakpoint
UPDATE "agent_versions"
SET "definition" = jsonb_build_object(
  'agent',
  "snapshot" || jsonb_build_object(
    'role',
    CASE
      WHEN "snapshot"->>'role' IN ('通用助手', '前端工程师', '后端工程师', '测试工程师', '产品经理', '数据分析师', 'UI 设计师', '内容运营专员', 'DevOps 工程师', '项目管理员', '群聊答疑专员', '运维工程师', '数字分身')
        THEN "snapshot"->>'role'
      ELSE '通用助手'
    END,
    'visibility', COALESCE("snapshot"->>'visibility', 'private'),
    'tags', COALESCE("snapshot"->'tags', '[]'::jsonb)
  ),
  'rules', '[]'::jsonb,
  'outputStyles', '[]'::jsonb,
  'workflows', '[]'::jsonb,
  'hooks', '{"enabled":false,"config":null,"files":[]}'::jsonb,
  'memoryPolicy', '{"enabled":true,"writeMode":"native_auto","injectPersonalMemory":true,"injectRules":true,"topicLimit":20}'::jsonb,
  'resources', '{"servers":[],"skills":[],"plugins":[],"subAgents":[],"runtimeEnvironment":null}'::jsonb
)
WHERE "definition" IS NULL;--> statement-breakpoint
UPDATE "agent_versions"
SET "definition" = jsonb_set("definition", '{agent,role}', '"通用助手"'::jsonb)
WHERE COALESCE("definition"->'agent'->>'role', '') NOT IN ('通用助手', '前端工程师', '后端工程师', '测试工程师', '产品经理', '数据分析师', 'UI 设计师', '内容运营专员', 'DevOps 工程师', '项目管理员', '群聊答疑专员', '运维工程师', '数字分身');--> statement-breakpoint
UPDATE "agent_runs" SET "server_ids" = '[]'::jsonb WHERE "server_ids" IS NULL;--> statement-breakpoint
UPDATE "agent_runs" r
SET "served_provider_id" = src."provider_id"
FROM (
  SELECT DISTINCT ON (l."run_id") l."run_id", l."provider_id"
  FROM "provider_request_logs" l
  WHERE l."run_id" IS NOT NULL AND l."status_code" >= 200 AND l."status_code" < 300 AND l."error_kind" IS NULL
  ORDER BY l."run_id", l."created_at" DESC, l."id" DESC
) src
WHERE r."id" = src."run_id" AND r."served_provider_id" IS NULL;--> statement-breakpoint
UPDATE "approval_requests"
SET "decision_hash" = 'legacy:' || "id",
    "superseded_at" = COALESCE("superseded_at", now())
WHERE "decision_hash" IS NULL;--> statement-breakpoint
UPDATE "eval_runs" SET "case_snapshot" = '[]'::jsonb WHERE "case_snapshot" IS NULL;--> statement-breakpoint
UPDATE "eval_results" er
SET "case_snapshot" = jsonb_build_object(
  'id', COALESCE(ec."id", er."case_id", er."id"),
  'name', COALESCE(ec."name", 'Deleted case'),
  'prompt', COALESCE(ec."prompt", ''),
  'expectation', COALESCE(ec."expectation", ''),
  'judgeMode', COALESCE(ec."judge_mode", 'contains')
)
FROM (SELECT er2."id" AS result_id, er2."case_id" FROM "eval_results" er2 WHERE er2."case_snapshot" IS NULL) missing
LEFT JOIN "eval_cases" ec ON ec."id" = missing."case_id"
WHERE er."id" = missing."result_id" AND er."case_snapshot" IS NULL;--> statement-breakpoint
UPDATE "eval_results"
SET "case_snapshot" = "case_snapshot" || '{"judgeMode":"contains"}'::jsonb
WHERE NOT ("case_snapshot" ? 'judgeMode');--> statement-breakpoint
UPDATE "conversations" c
SET "provider_destination" = src."destination"
FROM (
  SELECT DISTINCT ON (r."conversation_id") r."conversation_id", p."destination"
  FROM "policy_approvals" p
  INNER JOIN "agent_runs" r ON r."id" = p."run_id"
  WHERE p."status" = 'approved' AND p."consumed_at" IS NOT NULL
  ORDER BY r."conversation_id", p."consumed_at" DESC, p."id" DESC
) src
WHERE c."id" = src."conversation_id" AND c."provider_destination" IS NULL;--> statement-breakpoint
WITH RECURSIVE branch_dest AS (
  SELECT id, provider_destination, ARRAY[id] AS path
  FROM "conversations"
  WHERE provider_destination IS NOT NULL
  UNION ALL
  SELECT c.id, bd.provider_destination, bd.path || c.id
  FROM "conversations" c
  INNER JOIN branch_dest bd ON c.parent_id = bd.id
  WHERE c.provider_destination IS NULL AND NOT (c.id = ANY(bd.path))
)
UPDATE "conversations" c
SET "provider_destination" = bd."provider_destination"
FROM branch_dest bd
WHERE c."id" = bd."id" AND c."provider_destination" IS NULL;--> statement-breakpoint
UPDATE "knowledge_document_versions"
SET "faq" = "faq" || '{"isRecommended":true}'::jsonb
WHERE "faq" IS NOT NULL AND NOT ("faq" ? 'isRecommended');--> statement-breakpoint
DROP INDEX "agent_runs_provider_fallback_cost_idx";--> statement-breakpoint
ALTER TABLE "agent_versions" ALTER COLUMN "definition" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_runs" ALTER COLUMN "server_ids" SET DEFAULT '[]'::jsonb;--> statement-breakpoint
ALTER TABLE "agent_runs" ALTER COLUMN "server_ids" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "approval_requests" ALTER COLUMN "decision_hash" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "eval_results" ALTER COLUMN "case_snapshot" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "eval_runs" ALTER COLUMN "case_snapshot" SET NOT NULL;--> statement-breakpoint
CREATE INDEX "agent_runs_provider_fallback_cost_idx" ON "agent_runs" USING btree ("started_at") WHERE "agent_runs"."cost_usd" > 0 and "agent_runs"."provider_failovers" > 0;--> statement-breakpoint
ALTER TABLE "agent_versions" DROP COLUMN "snapshot";--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_role_check" CHECK ("agents"."role" in ('通用助手', '前端工程师', '后端工程师', '测试工程师', '产品经理', '数据分析师', 'UI 设计师', '内容运营专员', 'DevOps 工程师', '项目管理员', '群聊答疑专员', '运维工程师', '数字分身'));

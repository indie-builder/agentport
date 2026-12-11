ALTER TABLE "data_domain_enrichment_proposals" DROP CONSTRAINT "data_domain_enrichment_proposals_status_check";--> statement-breakpoint
ALTER TABLE "data_domains" DROP CONSTRAINT "data_domains_datasource_check";--> statement-breakpoint
ALTER TABLE "data_domain_enrichment_proposals" ALTER COLUMN "status" SET DEFAULT 'queued';--> statement-breakpoint
ALTER TABLE "data_domain_enrichment_proposals" ADD COLUMN "knowledge_base_ids" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "data_domain_query_logs" ADD COLUMN "error_message" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "data_domain_enrichment_proposals" ADD CONSTRAINT "data_domain_enrichment_proposals_source_version_fk" FOREIGN KEY ("source_version_id","data_domain_id") REFERENCES "public"."data_domain_versions"("id","data_domain_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "data_domain_enrichment_proposals_generating_updated_idx" ON "data_domain_enrichment_proposals" USING btree ("updated_at") WHERE "data_domain_enrichment_proposals"."status" = 'generating';--> statement-breakpoint
CREATE INDEX "data_domain_versions_building_updated_idx" ON "data_domain_versions" USING btree ("updated_at") WHERE "data_domain_versions"."status" = 'building';--> statement-breakpoint
ALTER TABLE "data_domain_enrichment_proposals" ADD CONSTRAINT "data_domain_enrichment_proposals_ready_files_check" CHECK ("data_domain_enrichment_proposals"."status" <> 'ready' or "data_domain_enrichment_proposals"."project_files" is not null);--> statement-breakpoint
ALTER TABLE "data_domain_enrichment_proposals" ADD CONSTRAINT "data_domain_enrichment_proposals_decision_check" CHECK (("data_domain_enrichment_proposals"."status" in ('approved', 'rejected')) = ("data_domain_enrichment_proposals"."decided_at" is not null));--> statement-breakpoint
ALTER TABLE "data_domain_enrichment_proposals" ADD CONSTRAINT "data_domain_enrichment_proposals_status_check" CHECK ("data_domain_enrichment_proposals"."status" in ('queued', 'generating', 'ready', 'approved', 'rejected', 'failed'));--> statement-breakpoint
UPDATE "data_domains" SET "datasource" = lower(trim("datasource")) WHERE "datasource" <> lower(trim("datasource"));--> statement-breakpoint
ALTER TABLE "data_domains" ADD CONSTRAINT "data_domains_datasource_check" CHECK ("data_domains"."datasource" in ('postgres', 'duckdb'));
DROP INDEX "knowledge_chunks_embedding_idx";--> statement-breakpoint
ALTER TABLE "knowledge_chunks" ADD COLUMN "is_current_version" boolean DEFAULT true NOT NULL;--> statement-breakpoint
UPDATE "knowledge_chunks" AS c SET "is_current_version" = false FROM "knowledge_documents" AS d WHERE c."document_id" = d."id" AND c."version_id" IS DISTINCT FROM d."current_version_id";--> statement-breakpoint
ALTER TABLE "knowledge_chunks" ALTER COLUMN "embedding" SET DATA TYPE halfvec(1024) USING "embedding"::halfvec(1024);--> statement-breakpoint
CREATE INDEX "knowledge_chunks_embedding_idx" ON "knowledge_chunks" USING hnsw ((binary_quantize("embedding")::bit(1024)) bit_hamming_ops) WHERE "knowledge_chunks"."enabled" and "knowledge_chunks"."is_current_version" and "knowledge_chunks"."embedding" is not null;

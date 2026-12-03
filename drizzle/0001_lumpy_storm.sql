CREATE TABLE "auth_revocations" (
	"kind" text NOT NULL,
	"key" text NOT NULL,
	"valid_after" bigint NOT NULL,
	"expires_at" bigint,
	CONSTRAINT "auth_revocations_kind_key_pk" PRIMARY KEY("kind","key")
);
--> statement-breakpoint
CREATE INDEX "idx_auth_revocations_expires" ON "auth_revocations" USING btree ("expires_at");
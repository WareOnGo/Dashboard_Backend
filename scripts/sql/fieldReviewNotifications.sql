CREATE TABLE IF NOT EXISTS "WarehouseFieldReviewNotification" (
  "id" TEXT PRIMARY KEY REFERENCES "WarehouseFieldReviewEvent"("id") ON DELETE RESTRICT,
  "reviewId" TEXT NOT NULL, "warehouseId" INTEGER NOT NULL, "assigneeId" INTEGER NOT NULL,
  "state" TEXT NOT NULL DEFAULT 'PENDING' CHECK ("state" IN ('PENDING','ACCEPTED','SKIPPED','FAILED','EXPIRED')),
  "payload" JSONB, "attempts" INTEGER NOT NULL DEFAULT 0,
  "availableAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMP(3) NOT NULL, "leaseToken" TEXT, "leaseUntil" TIMESTAMP(3),
  "messageId" TEXT, "lastErrorCode" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
-- statement-breakpoint
CREATE INDEX IF NOT EXISTS "WarehouseFieldReviewNotification_state_availableAt_idx"
  ON "WarehouseFieldReviewNotification"("state","availableAt");
-- statement-breakpoint
ALTER TABLE "WarehouseFieldReviewNotification" ENABLE ROW LEVEL SECURITY;
-- statement-breakpoint
REVOKE ALL ON "WarehouseFieldReviewNotification" FROM PUBLIC;
-- statement-breakpoint
DO $security$
DECLARE api_role TEXT;
BEGIN
  FOREACH api_role IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname=api_role) THEN
      EXECUTE format('REVOKE ALL ON "WarehouseFieldReviewNotification" FROM %I',api_role);
    END IF;
  END LOOP;
END
$security$;

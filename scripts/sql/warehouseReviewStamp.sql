CREATE TABLE IF NOT EXISTS "WarehouseReviewStamp" (
  "warehouseId" INTEGER PRIMARY KEY REFERENCES "Warehouse"(id) ON DELETE CASCADE,
  actor JSONB NOT NULL, "reviewedAt" TIMESTAMPTZ NOT NULL DEFAULT now(), "invalidatedAt" TIMESTAMPTZ
);
-- statement-breakpoint
CREATE TABLE IF NOT EXISTS "WarehouseReviewStampEvent" (
  id TEXT PRIMARY KEY, "warehouseId" INTEGER NOT NULL, actor JSONB NOT NULL,
  revision TEXT NOT NULL, "reviewedAt" TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- statement-breakpoint
CREATE INDEX IF NOT EXISTS "WarehouseReviewStampEvent_warehouse" ON "WarehouseReviewStampEvent"("warehouseId","reviewedAt");
-- statement-breakpoint
CREATE OR REPLACE FUNCTION invalidate_warehouse_review_stamp() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE whid INTEGER;
BEGIN
  IF TG_OP='UPDATE' AND NEW IS NOT DISTINCT FROM OLD THEN RETURN NEW; END IF;
  IF TG_TABLE_NAME='Warehouse' THEN whid := NEW.id;
  ELSIF TG_OP='DELETE' THEN whid := OLD."warehouseId";
  ELSE whid := NEW."warehouseId"; END IF;
  -- Serialize with stamping, including insert/delete of the nested record.
  PERFORM id FROM "Warehouse" WHERE id=whid FOR UPDATE;
  UPDATE "WarehouseReviewStamp" SET "invalidatedAt"=now() WHERE "warehouseId"=whid AND "invalidatedAt" IS NULL;
  IF TG_OP='UPDATE' AND TG_TABLE_NAME='WarehouseData' THEN
    IF OLD."warehouseId"<>NEW."warehouseId" THEN
      UPDATE "WarehouseReviewStamp" SET "invalidatedAt"=now() WHERE "warehouseId"=OLD."warehouseId" AND "invalidatedAt" IS NULL;
    END IF;
  END IF;
  RETURN NULL;
END $$;
-- statement-breakpoint
DROP TRIGGER IF EXISTS warehouse_review_stamp_invalidate ON "Warehouse";
-- statement-breakpoint
CREATE TRIGGER warehouse_review_stamp_invalidate AFTER UPDATE ON "Warehouse"
  FOR EACH ROW EXECUTE FUNCTION invalidate_warehouse_review_stamp();
-- statement-breakpoint
DROP TRIGGER IF EXISTS warehouse_data_review_stamp_invalidate ON "WarehouseData";
-- statement-breakpoint
CREATE TRIGGER warehouse_data_review_stamp_invalidate AFTER INSERT OR UPDATE OR DELETE ON "WarehouseData"
  FOR EACH ROW EXECUTE FUNCTION invalidate_warehouse_review_stamp();
-- statement-breakpoint
DO $$ DECLARE t TEXT; role_name TEXT; BEGIN
  FOREACH t IN ARRAY ARRAY['WarehouseReviewStamp','WarehouseReviewStampEvent'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('REVOKE ALL ON TABLE %I FROM PUBLIC',t);
    FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
      IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=role_name) THEN
        EXECUTE format('REVOKE ALL ON TABLE %I FROM %I',t,role_name);
      END IF;
    END LOOP;
  END LOOP;
END $$;

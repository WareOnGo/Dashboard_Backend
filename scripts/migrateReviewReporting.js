// Explicit read projections for Context Engine. No operational rows are changed.
const { allowedTypes, scope, trimCharacters } = require('../src/warehouseQa/eligibility');
const quote = value => "'" + value.replaceAll("'", "''") + "'";
const views = ['events', 'fields', 'reviews'];
const schema = 'context_review_reporting';

function reportingStatements() {
  const text = key => `coalesce(lower(btrim(i.snapshot->'fields'->>${quote(key)}, ${quote(trimCharacters)})), '')`;
  const eligible = `(${text(scope.type_field)} IN (${allowedTypes.map(quote).join(',')})
    AND ${text('isBroker')} <> 'yes' AND ${text('warehouseOwnerType')} <> 'broker')`;
  return [
    `CREATE SCHEMA IF NOT EXISTS ${schema}`,
    `REVOKE ALL ON SCHEMA ${schema} FROM PUBLIC`,
    `CREATE OR REPLACE VIEW ${schema}.events WITH (security_barrier=true) AS
      SELECT e.id, 'field_review'::text AS kind, r."warehouseId" AS warehouse_id,
        r.id AS review_id, NULL::text AS run_id, e.action,
        e."createdAt" AT TIME ZONE 'UTC' AS occurred_at,
        e."actorEmail" AS actor_email, e."actorName" AS actor_name,
        e.payload->>'fieldKey' AS field_key,
        CASE WHEN e.action='CREATED' THEN jsonb_array_length(coalesce(e.payload->'fields','[]'::jsonb))
          WHEN e."flagId" IS NOT NULL THEN 1 ELSE 0 END AS affected_fields,
        CASE WHEN e.action='VERIFIED' THEN (e.payload->>'changed')::boolean END AS value_changed
      FROM public."WarehouseFieldReviewEvent" e JOIN public."WarehouseFieldReview" r ON r.id=e."reviewId"
      WHERE e.action IN ('CREATED','SUBMITTED','VERIFIED','RETURNED','REOPENED','CANCELLED','REASSIGNED')
      UNION ALL
      SELECT e.id, 'ai_evaluation', e."warehouseId", NULL, e."runId", e.action,
        e."createdAt", e.actor->>'email', e.actor->>'name', e.payload->'operation'->>'field_key', 0, NULL
      FROM public."WarehouseQaEvent" e
      WHERE e."warehouseId" IS NOT NULL AND e.action IN
        ('QA_QUEUED','QA_EVALUATED','QA_EVALUATION_FAILED','QA_RETRY_SCHEDULED','QA_SKIPPED',
         'QA_REVIEW_SUPERSEDED','RETRY','DECISION','ADMIN_FLAGS','REMOVE_ADMIN_FLAG','REVIEW_CLEAN','CONFIRM')`,
    `CREATE OR REPLACE VIEW ${schema}.fields WITH (security_barrier=true) AS
      SELECT f.id, 'field_review'::text AS kind, f."warehouseId" AS warehouse_id,
        f."reviewId" AS review_id, NULL::text AS run_id, f."fieldKey" AS field_key,
        f."labelSnapshot" AS label, f.status,
        CASE WHEN creation.snapshot->>'origin' IN ('AI','HUMAN') THEN creation.snapshot->>'origin'
          WHEN creation.snapshot IS NOT NULL AND creation.snapshot->'qa' IS NULL THEN 'HUMAN'
          ELSE 'UNKNOWN' END AS origin,
        f."createdAt" AT TIME ZONE 'UTC' AS created_at,
        f."respondedAt" AT TIME ZONE 'UTC' AS responded_at,
        f."decidedAt" AT TIME ZONE 'UTC' AS decided_at,
        CASE WHEN f.status='AWAITING_ADMIN' THEN f."respondedAt" AT TIME ZONE 'UTC'
          WHEN f.status='CHANGES_REQUESTED' THEN transitions.returned_at
          WHEN f.status='NEEDS_RESPONSE' THEN coalesce(transitions.reopened_at, creation.created_at) END AS waiting_since,
        f."createdBy" AS raised_by, f."respondedBy" AS responded_by, f."decidedBy" AS decided_by,
        f.comment AS note, f.explanation AS response_note,
        CASE WHEN f.status='CHANGES_REQUESTED' THEN f."returnComment" ELSE f."decisionReason" END AS reviewer_note, f.decision,
        NULL::text AS decision_reason, NULL::text AS evaluation_label,
        creation.snapshot->'qa'->>'run_id' AS qa_run_id
      FROM public."WarehouseFieldFlag" f
      LEFT JOIN LATERAL (
        SELECT s AS snapshot, e."createdAt" AT TIME ZONE 'UTC' AS created_at
        FROM public."WarehouseFieldReviewEvent" e
        CROSS JOIN LATERAL jsonb_array_elements(coalesce(e.payload->'fieldSnapshots','[]'::jsonb)) s
        WHERE e."reviewId"=f."reviewId" AND e.action='CREATED' AND s->>'flagId'=f.id
        ORDER BY e."createdAt", e.id LIMIT 1
      ) creation ON true
      LEFT JOIN LATERAL (
        SELECT max(e."createdAt" AT TIME ZONE 'UTC') FILTER (WHERE action='RETURNED') AS returned_at,
          max(e."createdAt" AT TIME ZONE 'UTC') FILTER (WHERE action='REOPENED') AS reopened_at
        FROM public."WarehouseFieldReviewEvent" e WHERE e."reviewId"=f."reviewId" AND e."flagId"=f.id
      ) transitions ON true
      UNION ALL
      SELECT md5('qa:'||i."runId"||':'||i."warehouseId"||':'||(c->>'field_key'))::uuid::text, 'ai_evaluation',
        i."warehouseId", NULL, i."runId", c->>'field_key', c->>'label', c->>'decision',
        CASE c->>'source' WHEN 'MACHINE' THEN 'AI' WHEN 'ADMIN' THEN 'HUMAN' ELSE 'UNKNOWN' END,
        i."createdAt", NULL, NULL, NULL, NULL, NULL, NULL,
        coalesce(nullif(btrim(c->>'admin_note'),''), (
          SELECT string_agg(DISTINCT finding->>'explanation', chr(10) ORDER BY finding->>'explanation')
          FROM jsonb_array_elements(coalesce(c->'findings','[]'::jsonb)) finding
          WHERE btrim(finding->>'explanation')<>''
        )), NULL, NULL, c->>'decision', c->>'decision_reason',
        c->>'evaluation_label', i."runId"
      FROM public."WarehouseQaItem" i
      CROSS JOIN LATERAL jsonb_array_elements(coalesce(i.result->'candidates','[]'::jsonb)) c`,
    `CREATE OR REPLACE VIEW ${schema}.reviews WITH (security_barrier=true) AS
      SELECT r.id, 'field_review'::text AS kind, r."warehouseId" AS warehouse_id,
        r.id AS review_id, NULL::text AS run_id, w.id IS NOT NULL AS warehouse_exists, w.city, w.state,
        r."assigneeId" AS assignee_id, p.name AS assignee_name, p.email AS assignee_email,
        p.is_active AS assignee_active, r."createdAt" AT TIME ZONE 'UTC' AS created_at,
        r."closedAt" AT TIME ZONE 'UTC' AS closed_at,
        CASE WHEN r."closedAt" IS NOT NULL THEN 'closed'
          WHEN f.reviewer_fields>0 THEN 'to_verify' ELSE 'awaiting_employee' END AS stage,
        NULL::text AS ai_stage, NULL::text AS processing_status, NULL::text AS ai_status,
        'warehouse'::text AS source_mode, true AS eligible, NULL::text AS policy_version,
        NULL::text AS linked_review_id, f.field_count, f.employee_fields, f.reviewer_fields,
        f.verified_fields, f.cancelled_fields, f.ai_fields, f.human_fields, f.unknown_origin_fields,
        CASE WHEN r."closedAt" IS NOT NULL THEN NULL WHEN f.reviewer_fields>0 THEN f.reviewer_since
          ELSE f.employee_since END AS waiting_since, f.unknown_wait_fields,
        0::integer AS reviewed_clean_fields
      FROM public."WarehouseFieldReview" r
      LEFT JOIN public."Warehouse" w ON w.id=r."warehouseId"
      LEFT JOIN public."VerifiedNumber" p ON p.id=r."assigneeId"
      CROSS JOIN LATERAL (
        SELECT count(*)::integer AS field_count,
          count(*) FILTER (WHERE status IN ('NEEDS_RESPONSE','CHANGES_REQUESTED'))::integer AS employee_fields,
          count(*) FILTER (WHERE status='AWAITING_ADMIN')::integer AS reviewer_fields,
          count(*) FILTER (WHERE status='VERIFIED')::integer AS verified_fields,
          count(*) FILTER (WHERE status='CANCELLED')::integer AS cancelled_fields,
          count(*) FILTER (WHERE origin='AI')::integer AS ai_fields,
          count(*) FILTER (WHERE origin='HUMAN')::integer AS human_fields,
          count(*) FILTER (WHERE origin='UNKNOWN')::integer AS unknown_origin_fields,
          min(waiting_since) FILTER (WHERE status='AWAITING_ADMIN') AS reviewer_since,
          min(waiting_since) FILTER (WHERE status IN ('NEEDS_RESPONSE','CHANGES_REQUESTED')) AS employee_since,
          count(*) FILTER (WHERE status IN ('NEEDS_RESPONSE','CHANGES_REQUESTED','AWAITING_ADMIN') AND waiting_since IS NULL)::integer AS unknown_wait_fields
        FROM ${schema}.fields WHERE review_id=r.id
      ) f
      UNION ALL
      SELECT md5('qa:'||i."runId"||':'||i."warehouseId")::uuid::text, 'ai_evaluation', i."warehouseId", NULL, i."runId",
        w.id IS NOT NULL, w.city, w.state, NULL, NULL, NULL, NULL, i."createdAt", NULL,
        CASE WHEN i.status IN ('QUEUED','RUNNING') THEN 'ai_processing'
          WHEN i.status='FAILED' AND (i.result IS NULL OR i.result->>'stage'='AI_REVIEW') THEN 'ai_failed'
          WHEN i.result->>'stage'='AI_REVIEW' THEN 'ai_pending'
          ELSE 'ai_history' END,
        i.result->>'stage', i.status, i.result->'coverage'->>'ai_status',
        run.metadata->>'source', ${eligible}, run.metadata->'profile'->>'policy_version',
        i.result->'handoff'->>'review_id', f.field_count, 0, 0, 0, 0, f.ai_fields, f.human_fields, f.unknown_origin_fields,
        CASE WHEN (i.result->>'stage'='AI_REVIEW' AND i.status NOT IN ('QUEUED','RUNNING'))
            OR (i.status='FAILED' AND i.result IS NULL) THEN
          (SELECT max(e."createdAt") FROM public."WarehouseQaEvent" e
            WHERE e."runId"=i."runId" AND e."warehouseId"=i."warehouseId"
              AND e.action=CASE WHEN i.status='FAILED' THEN 'QA_EVALUATION_FAILED' ELSE 'QA_EVALUATED' END) END,
        0,
        (SELECT count(*)::integer FROM jsonb_each(coalesce(i.result->'clean_reviews','{}'::jsonb)) c WHERE c.value->>'covered'='true')
      FROM public."WarehouseQaItem" i JOIN public."WarehouseQaRun" run ON run.id=i."runId"
      LEFT JOIN public."Warehouse" w ON w.id=i."warehouseId"
      CROSS JOIN LATERAL (
        SELECT count(*)::integer AS field_count,
          count(*) FILTER (WHERE origin='AI')::integer AS ai_fields,
          count(*) FILTER (WHERE origin='HUMAN')::integer AS human_fields,
          count(*) FILTER (WHERE origin='UNKNOWN')::integer AS unknown_origin_fields
        FROM ${schema}.fields WHERE run_id=i."runId" AND warehouse_id=i."warehouseId"
      ) f`,
    ...views.map(view => `REVOKE ALL ON ${schema}.${view} FROM PUBLIC`),
    `GRANT USAGE ON SCHEMA ${schema} TO context_engine_runtime`,
    ...views.map(view => `GRANT SELECT ON ${schema}.${view} TO context_engine_runtime`),
  ];
}

async function migrate(db, apply = false) {
  if (!apply) return { mode: 'dry-run', views: views.map(v => `${schema}.${v}`), business_writes: false };
  return db.$transaction(async tx => {
    await tx.$executeRawUnsafe("SET LOCAL lock_timeout='5s'");
    await tx.$executeRawUnsafe("SET LOCAL statement_timeout='30s'");
    const roles = await tx.$queryRawUnsafe(`SELECT rolname FROM pg_roles WHERE rolname='context_engine_runtime'
      AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcreaterole AND NOT rolcreatedb
      AND rolname<>current_user AND NOT EXISTS (SELECT 1 FROM pg_auth_members WHERE member=pg_roles.oid)`);
    if (roles.length !== 1) throw new Error('REVIEW_REPORTING_RUNTIME_REQUIRED');
    // Definer views must not silently report only rows visible to a restricted
    // migration login. Use the source owner/bypass role, as native migrations do.
    const restricted = await tx.$queryRawUnsafe(`SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relname IN
        ('Warehouse','VerifiedNumber','WarehouseFieldReview','WarehouseFieldFlag','WarehouseFieldReviewEvent','WarehouseQaRun','WarehouseQaItem','WarehouseQaEvent')
      AND (NOT has_table_privilege(c.oid,'SELECT') OR row_security_active(c.oid))`);
    if (restricted.length) throw new Error('REVIEW_REPORTING_SOURCE_ACCESS_REQUIRED');
    const collisions = await tx.$queryRawUnsafe(`SELECT 1 FROM pg_namespace n WHERE n.nspname='${schema}'
      AND pg_get_userbyid(n.nspowner)<>current_user
      UNION ALL SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='${schema}' AND (c.relkind<>'v' OR pg_get_userbyid(c.relowner)<>current_user)`);
    if (collisions.length) throw new Error('REVIEW_REPORTING_OWNER_REQUIRED');
    for (const sql of reportingStatements()) await tx.$executeRawUnsafe(sql);
    // Existing unexpected grants are a configuration error, not permission to
    // revoke another application's privileges or widen this reader.
    const unsafe = await tx.$queryRawUnsafe(`SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='${schema}' AND (
        has_table_privilege('context_engine_runtime',c.oid,'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
        OR has_schema_privilege('context_engine_runtime',n.oid,'CREATE')
        OR EXISTS (SELECT 1 FROM aclexplode(c.relacl) a WHERE a.grantee=0)
        OR EXISTS (SELECT 1 FROM pg_roles api WHERE api.rolname IN ('anon','authenticated','service_role')
          AND has_table_privilege(api.oid,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')))
      UNION ALL SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relname IN
        ('WarehouseFieldReview','WarehouseFieldFlag','WarehouseFieldReviewEvent','WarehouseQaRun','WarehouseQaItem','WarehouseQaEvent')
      AND (has_table_privilege('context_engine_runtime',c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
        OR has_any_column_privilege('context_engine_runtime',c.oid,'SELECT,INSERT,UPDATE,REFERENCES'))`);
    if (unsafe.length) throw new Error('REVIEW_REPORTING_GRANTS_UNSAFE');
    return { mode: 'apply', views: views.map(v => `${schema}.${v}`), business_writes: false };
  }, { timeout: 45000 });
}
module.exports = { migrate, reportingStatements };
if (require.main === module) {
  if (process.argv.slice(2).some(arg => arg !== '--apply')) throw new Error('Use [--apply]');
  if (!process.env.REVIEW_REPORTING_DATABASE_URL) throw new Error('REVIEW_REPORTING_DATABASE_URL_REQUIRED');
  const db = new (require('@prisma/client').PrismaClient)({ datasourceUrl: process.env.REVIEW_REPORTING_DATABASE_URL, log: [] });
  migrate(db, process.argv.includes('--apply')).then(result => console.log(JSON.stringify(result)))
    .catch(error => { console.error(/^[A-Z_]+$/.test(error.message) ? error.message : 'REVIEW_REPORTING_MIGRATION_FAILED'); process.exitCode=1; })
    .finally(() => db.$disconnect());
}

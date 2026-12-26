// The dashboard owns the raw audit table. Only the projections below are shared.
const schema = 'context_audit_reporting';
const views = ['events', 'coverage'];
const runtime = 'context_engine_runtime';
const workEmail = '^[a-z0-9._+-]{1,64}@wareongo[.]com$';
const uuid = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';

// Only literal field names can cross this boundary. Keep historical names even
// after a form migration. Never project arbitrary keys, old/new values or labels.
const fields = `
  address alt_phone_number availability availabilityLastReviewedOn builtup_area cam canopyType
  carpet_area ccRoads centreHeight chargeableArea city clearHeightFt compliances contactNumber
  contactPerson distance_from_highway dockApronLengthFt dockDimension dockPlatformType
  fire_compliance_cert_type fire_exits flooringType floorStrengthPerSqm gateSizeFt googleLocation
  handoverDate handoverLeadUnit handoverLeadValue handoverType hasBorewell insulationPresent
  insulationType is_builder isBroker land_parcel_size lastEditedBy liftAccess liftLoadCapacity
  lightingDetails listing_type lockInDate media micromarket nearest_transport negotiated_rent
  numberOfDocks offeredSpaceSqft otherDockingSpecs otherSpecifications owner_of_multiple_sites
  owner_warmnth ownerAltPoc ownerCompanyName passengerLiftCount photos plinthHeightFt postalCode
  ratePerSqft scoutNotes scoutVoiceNotes serviceLiftCount setbackArea state status suitableFor
  totalFloors totalSpaceSqft uploadedBy ventilationAirChangesPerDay ventilationType visibility
  wallAndSecurityRoom warehouseData warehouseOwnerType warehouseType washroom_count waterSupply
  wogVerified zone submittedBy geometry name enabled email phone_number empID role is_active
  adminAccess analystAccess callDashboardAccess dashboardAccess editAllWarehouseEntries
  editOwnWarehouseEntries reviewerAccess viewAllWarehouseEntries viewOwnWarehouseEntries
  client note visitDate indexed photosWebp ai_description ldp_copy
`
  .trim()
  .split(/\s+/);
const dataFields =
  'approachRoadWidth dimensions fireNocAvailable fireSafetyMeasures landType latitude longitude parkingDockingSpace pollutionZone powerKva vaastuCompliance'.split(
    ' '
  );
fields.push('other', ...dataFields, ...dataFields.map((key) => 'warehouseData.' + key));
const allowedFields = `ARRAY['${fields.join("','")}']::text[]`;

// Guard every cast. Historical payloads and client-reported exports are untrusted.
const integer = (value, min = 1) => `CASE WHEN (${value}) ~ '^[0-9]{1,10}$' THEN
  CASE WHEN (${value})::bigint BETWEEN ${min} AND 2147483647 THEN (${value})::int END END`;
const array = (value) => `CASE WHEN jsonb_typeof(${value})='array' THEN ${value} ELSE '[]'::jsonb END`;
const allowed = (value, names, fallback = "'unknown'") =>
  `CASE WHEN (${value}) IN (${names
    .split(' ')
    .map((s) => "'" + s + "'")
    .join(',')}) THEN (${value}) ELSE ${fallback} END`;

// Aggregate the entire staging history before selecting the requested dates.
// Repeated approval of one submission must never multiply its audit events.
const projection = `
WITH submissions AS (
  SELECT lower("entityId") AS sid,
    min(${integer("metadata->>'warehouseId'")}) FILTER (WHERE action='APPROVE') AS approved_id,
    max(${integer("metadata->>'warehouseId'")}) FILTER (WHERE action='APPROVE') AS last_id,
    array_agg(DISTINCT CASE WHEN metadata->>'source'='SCOUT_FORM' THEN 'SCOUT' ELSE metadata->>'source' END)
      FILTER (WHERE action='CREATE' AND metadata->>'source' IS NOT NULL) AS sources
  FROM public.audit_logs WHERE entity='staged_warehouse' AND action IN ('CREATE','APPROVE')
    AND lower("entityId") ~ '${uuid}'
  GROUP BY lower("entityId")
), base AS (
  SELECT l.*,
    CASE WHEN entity='auth' AND action='LOGIN' AND lower(btrim("userEmail")) IN ('anonymous','')
      AND lower(btrim(metadata->>'email')) ~ '${workEmail}'
      THEN lower(btrim(metadata->>'email')) ELSE lower(btrim("userEmail")) END AS actor,
    entity='presentation' AND action='EXPORT' AS exporting,
    entity='staged_warehouse' AS staged,
    ${integer('"entityId"')} AS numeric_id,
    ${integer("metadata->>'warehouseId'")} AS wid,
    ${integer("metadata->>'removedWarehouseId'")} AS removed_id,
    ${integer("metadata->>'previousWarehouseId'")} AS previous_id,
    s.approved_id, s.last_id,
    CASE WHEN action='CREATE' THEN metadata->>'source'
      WHEN cardinality(s.sources)=1 THEN s.sources[1] END AS submitted_via
  FROM public.audit_logs l LEFT JOIN submissions s
    ON l.entity='staged_warehouse' AND lower(l."entityId")=s.sid
), safe AS (
  SELECT CASE WHEN id ~ '${uuid}' THEN id ELSE 'legacy_' || md5(id) END AS id,
    "createdAt" AS recorded_utc,
    ${allowed('entity', 'warehouse staged_warehouse contact visit_note file micro_market verified_number auth presentation app_setting', "'other'")} AS entity_type,
    ${allowed('action', 'CREATE READ UPDATE DELETE APPROVE REJECT REOPEN EXPORT LOGIN LOGOUT REFRESH SEARCH IDENTITY_NORMALIZED REVIEW_CLEANUP', "'OTHER'")} AS action_type,
    CASE WHEN actor ~ '${workEmail}' THEN actor END AS actor_email,
    CASE WHEN actor LIKE 'system:%' THEN 'system' WHEN actor LIKE 'webhook:%' THEN 'webhook'
         WHEN actor='anonymous' THEN 'anonymous' WHEN nullif(actor,'') IS NULL THEN 'unknown'
         ELSE 'other' END AS actor_fallback,
    CASE WHEN entity='auth' AND action='LOGIN' AND lower(btrim("userEmail")) IN ('anonymous','')
      AND actor ~ '${workEmail}' THEN 'login_metadata' ELSE 'recorded' END AS actor_source,
    CASE WHEN staged AND lower("entityId") ~ '${uuid}' THEN lower("entityId") END AS staged_id,
    CASE WHEN entity='verified_number' THEN numeric_id END AS target_employee_id,
    CASE WHEN entity='visit_note' THEN numeric_id END AS note_id,
    CASE WHEN entity='micro_market' AND lower("entityId") ~ '${uuid}' THEN lower("entityId") END AS micro_market_id,
    CASE
      WHEN exporting THEN ARRAY(
        SELECT DISTINCT wh FROM (SELECT ${integer('value')} AS wh
          FROM jsonb_array_elements_text(${array("metadata->'warehouseIds'")}) ids(value)) refs
        WHERE wh IS NOT NULL ORDER BY wh)
      WHEN entity IN ('warehouse','contact') THEN
        CASE WHEN numeric_id<>wid THEN ARRAY[numeric_id,wid]
          ELSE array_remove(ARRAY[coalesce(numeric_id,wid)],NULL) END
      WHEN entity='visit_note' THEN array_remove(ARRAY[wid],NULL)
      WHEN staged AND action='REOPEN' THEN ARRAY(SELECT DISTINCT wh FROM unnest(ARRAY[removed_id,previous_id,wid]) wh WHERE wh IS NOT NULL ORDER BY wh)
      WHEN staged THEN array_remove(ARRAY[coalesce(wid,CASE WHEN approved_id=last_id THEN approved_id END)],NULL)
      ELSE ARRAY[]::int[] END AS warehouse_ids,
    CASE WHEN entity IN ('warehouse','contact') AND numeric_id<>wid THEN 'conflict'
      WHEN entity IN ('warehouse','contact') AND numeric_id IS NOT NULL THEN 'entity_id'
      WHEN staged AND action='REOPEN' AND removed_id IS NOT NULL THEN 'removed'
      WHEN staged AND action='REOPEN' AND previous_id IS NOT NULL THEN 'previous'
      WHEN (staged OR entity IN ('warehouse','visit_note','contact')) AND wid IS NOT NULL THEN 'metadata'
      WHEN staged AND action<>'REOPEN' AND approved_id=last_id THEN 'inferred_approval'
      WHEN staged AND action<>'REOPEN' AND approved_id<>last_id THEN 'ambiguous'
      WHEN exporting THEN 'requested' ELSE 'none' END AS link_basis,
    nullif(metadata->>'backfillRunId','') IS NOT NULL AS is_backfill,
    CASE WHEN staged AND (action<>'READ' OR "entityId" IS NOT NULL) THEN CASE WHEN submitted_via='SCOUT_FORM' THEN 'SCOUT'
      ELSE ${allowed('submitted_via', 'SCOUT DASHBOARD PARTNER_API')} END END AS submission_source,
    CASE WHEN staged AND action='APPROVE' AND actor='system:auto-approve' THEN true
      WHEN staged AND action IN ('CREATE','APPROVE') AND jsonb_typeof(metadata->'autoApproved')='boolean'
        THEN (metadata->>'autoApproved')::boolean
      WHEN staged AND action='APPROVE' AND actor ~ '${workEmail}' THEN false END AS auto_approved,
    CASE WHEN entity='contact' AND action='READ' THEN CASE
      WHEN metadata->>'reason'='Opened warehouse record for editing' THEN 'edit_prefill'
      WHEN nullif(btrim(metadata->>'reason'),'') IS NOT NULL THEN 'other_reason' ELSE 'unknown' END END AS reveal_kind,
    CASE WHEN action IN ('UPDATE','IDENTITY_NORMALIZED') THEN CASE
      WHEN jsonb_typeof(metadata->'changes')='array' THEN
        CASE WHEN jsonb_array_length(metadata->'changes')=0 THEN 'no_change'
          WHEN EXISTS (SELECT FROM jsonb_array_elements(metadata->'changes') item
            WHERE jsonb_typeof(item->'field')='string' AND btrim(item->>'field')<>'') THEN 'diff'
          ELSE 'unknown' END
      WHEN jsonb_typeof(metadata->'updatedFields')='array' THEN 'field_list_only'
      ELSE 'unknown' END END AS change_evidence,
    CASE WHEN action IN ('UPDATE','IDENTITY_NORMALIZED') THEN ARRAY(
      SELECT DISTINCT CASE WHEN field=ANY(${allowedFields}) THEN field ELSE 'other' END
      FROM (SELECT CASE WHEN jsonb_typeof(part->'field')='string' THEN part->>'field'
          WHEN jsonb_typeof(metadata->'changes') IS DISTINCT FROM 'array'
            AND jsonb_typeof(part)='string' THEN part#>>'{}' END AS field
        FROM jsonb_array_elements(CASE WHEN jsonb_typeof(metadata->'changes')='array'
          THEN metadata->'changes' ELSE ${array("metadata->'updatedFields'")} END) part) names
      WHERE nullif(btrim(field),'') IS NOT NULL ORDER BY 1) ELSE ARRAY[]::text[] END AS field_names,
    CASE WHEN exporting THEN ${allowed("metadata->>'variant'", 'standard detailed v2 v3 godamwale tci last-mile')} END AS variant,
    CASE WHEN exporting THEN ${allowed("metadata->>'outcome'", 'success failed abandoned')} END AS outcome,
    CASE WHEN exporting THEN ${allowed("metadata->>'reportedBy'", 'server client')} END AS reported_by,
    CASE WHEN exporting THEN ${integer("metadata->>'durationMs'", 0)} END AS duration_ms,
    CASE WHEN exporting THEN ${integer("metadata->>'selectedImageCount'", 0)} END AS selected_image_count,
    CASE WHEN exporting THEN CASE WHEN jsonb_typeof(metadata->'warehouseIds')='array'
      THEN jsonb_array_length(metadata->'warehouseIds') ELSE ${integer("metadata->>'warehouseCount'", 0)} END END AS requested_warehouse_count,
    CASE WHEN entity='warehouse' AND action='READ' AND context='Listed warehouses'
      THEN nullif(btrim(metadata#>>'{filters,search}'),'') IS NOT NULL END AS has_search,
    CASE WHEN action IN ('READ','SEARCH') THEN ${integer("metadata->>'resultCount'", 0)} END AS result_count,
    CASE
      WHEN entity='warehouse' AND action='READ' THEN CASE
        WHEN numeric_id IS NOT NULL THEN 'warehouse_detail'
        WHEN context='Listed warehouses' THEN 'warehouse_list'
        WHEN context='Listed warehouse coordinates' THEN 'warehouse_coordinates'
        WHEN context='Listed warehouse filter options' THEN 'warehouse_filters'
        WHEN context='Viewed warehouse statistics' THEN 'warehouse_statistics' ELSE 'other' END
      WHEN entity='warehouse' AND action IN ('CREATE','UPDATE','DELETE','SEARCH','IDENTITY_NORMALIZED','REVIEW_CLEANUP') THEN 'warehouse_'||lower(action)
      WHEN entity='contact' AND action='READ' THEN 'contact_reveal'
      WHEN entity='visit_note' AND action='READ' THEN 'visit_note_list'
      WHEN entity='file' AND action='CREATE' AND context LIKE 'Generated %presigned upload URL%' THEN 'upload_url'
      WHEN staged AND action='READ' THEN CASE WHEN "entityId" IS NULL THEN 'submission_list' ELSE 'submission_detail' END
      WHEN staged AND action IN ('CREATE','UPDATE','DELETE','APPROVE','REJECT','REOPEN','IDENTITY_NORMALIZED') THEN 'submission_'||lower(action)
      WHEN entity IN ('visit_note','micro_market','verified_number','app_setting','file') AND action IN ('CREATE','UPDATE','DELETE','READ')
        THEN entity||'_'||lower(action)
      WHEN entity='auth' AND action IN ('LOGIN','LOGOUT','REFRESH') THEN lower(action)
      ELSE 'other' END AS kind
  FROM base
)
SELECT id,recorded_utc,entity_type AS entity,action_type AS action,
  CASE WHEN variant='last-mile' THEN 'xlsx_export' WHEN variant='unknown' THEN 'other_export'
    WHEN variant IS NOT NULL THEN 'ppt_creation' ELSE kind END AS activity,
  actor_email, CASE WHEN actor_email IS NOT NULL THEN 'work_email' ELSE actor_fallback END AS actor_kind,
  actor_source,staged_id,target_employee_id,note_id,micro_market_id,warehouse_ids,link_basis,
  is_backfill,submission_source,auto_approved,reveal_kind,change_evidence,field_names,
  variant,outcome,reported_by,duration_ms,selected_image_count,requested_warehouse_count,
  has_search,result_count FROM safe`;

// Coverage is independent of the selected filters. Let callers determine how
// many historical windows to fetch without inspecting raw source records.
const coverage = `SELECT (SELECT count(*) FROM public.audit_logs) AS recorded_events,
  to_char((SELECT min("createdAt") FROM public.audit_logs)+interval '330 minutes','YYYY-MM-DD') AS first_date,
  to_char((SELECT max("createdAt") FROM public.audit_logs)+interval '330 minutes','YYYY-MM-DD') AS last_date,
  ${allowedFields} AS allowed_fields`;

function reportingStatements() {
  return [
    `CREATE SCHEMA IF NOT EXISTS ${schema}`,
    `REVOKE ALL ON SCHEMA ${schema} FROM PUBLIC`,
    `CREATE OR REPLACE VIEW ${schema}.events WITH (security_barrier=true, security_invoker=false) AS ${projection}`,
    `CREATE OR REPLACE VIEW ${schema}.coverage WITH (security_barrier=true, security_invoker=false) AS ${coverage}`,
    `GRANT USAGE ON SCHEMA ${schema} TO ${runtime}`,
    ...views.flatMap((name) => [
      `REVOKE ALL ON ${schema}.${name} FROM PUBLIC`,
      `GRANT SELECT ON ${schema}.${name} TO ${runtime}`,
    ]),
  ];
}
async function migrate(db, apply = false) {
  const plan = { views: views.map((name) => schema + '.' + name), business_writes: false };
  if (!apply) return { ...plan, mode: 'dry-run' };
  return db.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe("SET LOCAL lock_timeout='5s'");
      await tx.$executeRawUnsafe("SET LOCAL statement_timeout='30s'");
      await tx.$executeRawUnsafe('SET LOCAL search_path=pg_catalog');
      const roles = await tx.$queryRawUnsafe(`SELECT 1 FROM pg_roles r WHERE rolname='${runtime}'
      AND rolname<>current_user AND NOT (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication)
      AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member=r.oid)
      AND NOT has_table_privilege(r.oid,'public.audit_logs','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      AND NOT has_any_column_privilege(r.oid,'public.audit_logs','SELECT,INSERT,UPDATE,REFERENCES')`);
      if (roles.length !== 1) throw new Error('AUDIT_REPORTING_RESTRICTED_RUNTIME_REQUIRED');
      const unsafe = await tx.$queryRawUnsafe(`SELECT 1 WHERE row_security_active('public.audit_logs')
      OR NOT has_table_privilege('public.audit_logs','SELECT')
      UNION ALL SELECT 1 FROM pg_namespace n LEFT JOIN pg_class c ON c.relnamespace=n.oid
      WHERE n.nspname='${schema}' AND (pg_get_userbyid(n.nspowner)<>current_user OR
        c.relkind<>'v' OR c.relname NOT IN ('events','coverage') OR pg_get_userbyid(c.relowner)<>current_user)`);
      if (unsafe.length) throw new Error('AUDIT_REPORTING_OWNER_REQUIRED');
      for (const statement of reportingStatements()) await tx.$executeRawUnsafe(statement);
      const grants = await tx.$queryRawUnsafe(`SELECT 1 FROM pg_namespace n
      WHERE n.nspname='${schema}' AND (
        EXISTS (SELECT FROM aclexplode(n.nspacl) a WHERE a.grantee<>n.nspowner
          AND (a.grantee<>'${runtime}'::regrole OR a.privilege_type<>'USAGE' OR a.is_grantable))
        OR EXISTS (SELECT FROM pg_class c, LATERAL aclexplode(c.relacl) a
          WHERE c.relnamespace=n.oid AND a.grantee<>c.relowner
          AND (a.grantee<>'${runtime}'::regrole OR a.privilege_type<>'SELECT' OR a.is_grantable))
        OR EXISTS (SELECT FROM pg_class c JOIN pg_attribute a ON c.oid=a.attrelid
          WHERE c.relnamespace=n.oid AND a.attacl IS NOT NULL))`);
      if (grants.length) throw new Error('AUDIT_REPORTING_GRANTS_UNSAFE');
      return { ...plan, mode: 'apply' };
    },
    { timeout: 45000 }
  );
}

module.exports = { migrate, reportingStatements, projection, coverage };
if (require.main === module) {
  const apply = process.argv.includes('--apply');
  if (process.argv.slice(2).some((arg) => arg !== '--apply')) throw new Error('Use [--apply]');
  if (apply && !process.env.AUDIT_REPORTING_DATABASE_URL) throw new Error('AUDIT_REPORTING_DATABASE_URL_REQUIRED');
  const db =
    apply &&
    new (require('@prisma/client').PrismaClient)({ datasourceUrl: process.env.AUDIT_REPORTING_DATABASE_URL, log: [] });
  migrate(db, apply)
    .then((result) => console.log(JSON.stringify(result)))
    .catch((error) => {
      console.error(/^[A-Z_]+$/.test(error.message) ? error.message : 'AUDIT_REPORTING_MIGRATION_FAILED');
      process.exitCode = 1;
    })
    .finally(() => db && db.$disconnect());
}

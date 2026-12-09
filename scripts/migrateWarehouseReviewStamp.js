const fs = require('node:fs');
const path = require('node:path');
async function migrate(db, apply = false) {
  if (!apply) return { mode: 'dry-run', tables: ['WarehouseReviewStamp', 'WarehouseReviewStampEvent'], triggers: ['warehouse_review_stamp_invalidate', 'warehouse_data_review_stamp_invalidate'] };
  return db.$transaction(async tx => {
    await tx.$executeRawUnsafe("SET LOCAL lock_timeout='5s'");
    for (const sql of fs.readFileSync(path.join(__dirname, 'sql/warehouseReviewStamp.sql'), 'utf8').split('-- statement-breakpoint'))
      if (sql.trim()) await tx.$executeRawUnsafe(sql);
    const security = await tx.$queryRaw`SELECT c.relname, c.relrowsecurity AS rls,
      (r.rolsuper OR r.rolbypassrls OR (c.relowner=r.oid AND NOT c.relforcerowsecurity)) AS backend_access,
      EXISTS(SELECT 1 FROM pg_roles api WHERE api.rolname IN ('anon','authenticated','service_role')
        AND has_table_privilege(api.oid,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')) AS api_access,
      EXISTS(SELECT 1 FROM aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) acl WHERE acl.grantee=0) AS public_access
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_roles r ON r.rolname=current_user
      WHERE n.nspname=current_schema() AND c.relname IN ('WarehouseReviewStamp','WarehouseReviewStampEvent')`;
    if (security.length !== 2 || security.some(s => !s.rls || !s.backend_access || s.api_access || s.public_access))
      throw new Error('Review stamp permissions verification failed');
    return { mode: 'apply', reviewed_stamps_enabled: true, security };
  }, { timeout: 30000 });
}
module.exports = { migrate };
if (require.main === module) {
  require('dotenv').config({ path: path.resolve(__dirname, '../.env'), quiet: true });
  if (process.argv.slice(2).some(arg => arg !== '--apply')) throw new Error('Usage: node scripts/migrateWarehouseReviewStamp.js [--apply]');
  if (!process.env.AI_QA_DATABASE_URL) throw new Error('Set AI_QA_DATABASE_URL explicitly');
  const db = new (require('@prisma/client').PrismaClient)({ datasourceUrl: process.env.AI_QA_DATABASE_URL, log: [] });
  migrate(db, process.argv.includes('--apply')).then(r => console.log(JSON.stringify(r)))
    .catch(error => { console.error('Review stamp migration failed', { code: error.code, name: error.name }); process.exitCode = 1; })
    .finally(() => db.$disconnect());
}

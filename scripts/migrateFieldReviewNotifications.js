// Additive, explicit migration. No notification backfill and no startup DDL.
const fs = require('node:fs');
const path = require('node:path');
async function security(db) {
  return db.$queryRaw`SELECT c.relrowsecurity AS rls_enabled,
    (r.rolsuper OR r.rolbypassrls OR (c.relowner=r.oid AND NOT c.relforcerowsecurity)) AS server_bypasses_rls,
    (has_table_privilege(c.oid,'SELECT') AND has_table_privilege(c.oid,'INSERT')
      AND has_table_privilege(c.oid,'UPDATE') AND has_table_privilege(c.oid,'DELETE')) AS server_access,
    EXISTS(SELECT 1 FROM pg_roles api WHERE api.rolname IN ('anon','authenticated','service_role')
      AND has_table_privilege(api.oid,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')) AS api_access,
    EXISTS(SELECT 1 FROM aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) acl WHERE acl.grantee=0) AS public_access
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_roles r ON r.rolname=current_user
    WHERE n.nspname=current_schema() AND c.relname='WarehouseFieldReviewNotification'`;
}
async function migrate(db, apply = false) {
  const before = await security(db);
  if (!apply) return { mode: 'dry-run', existed: before.length === 1, security: before };
  const checked = await db.$transaction(async tx => {
    await tx.$executeRawUnsafe("SET LOCAL lock_timeout='5s'");
    await tx.$executeRawUnsafe("SET LOCAL statement_timeout='30s'");
    for (const statement of fs.readFileSync(path.join(__dirname, 'sql/fieldReviewNotifications.sql'), 'utf8').split('-- statement-breakpoint'))
      if (statement.trim()) await tx.$executeRawUnsafe(statement);
    const rows = await security(tx);
    if (rows.length !== 1 || rows.some(row => !row.rls_enabled || !row.server_bypasses_rls
      || !row.server_access || row.api_access || row.public_access))
      throw new Error('QA notification database protections or backend access verification failed');
    return rows;
  }, { timeout: 45000 });
  return { mode: 'apply', existed: before.length === 1, security: checked };
}
module.exports = { migrate };
if (require.main === module) {
  require('dotenv').config({ path: path.resolve(__dirname, '../.env'), quiet: true });
  if (process.argv.slice(2).some(arg => arg !== '--apply'))
    throw new Error('Usage: node scripts/migrateFieldReviewNotifications.js [--apply]');
  const db = new (require('@prisma/client').PrismaClient)();
  migrate(db, process.argv.includes('--apply')).then(result => console.log(JSON.stringify(result, null, 2)))
    .catch(error => { console.error('QA notification migration failed', { name: error.name, code: error.code }); process.exitCode = 1; })
    .finally(() => db.$disconnect());
}

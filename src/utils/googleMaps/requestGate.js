// One shared admission timestamp across API replicas. Bound pool and statement
// waits so a locked row cannot stall the HTTP queue. Transactions finish before
// HTTP begins; no database connection is held while waiting on Google.
function createRequestGate(getDb, intervalMs = 2000) {
    const now = '(extract(epoch FROM clock_timestamp()) * 1000)::bigint';
    const bounded = operation => getDb().$transaction(async db => {
        await db.$executeRawUnsafe("SET LOCAL statement_timeout = '2s'");
        return operation(db);
    }, { maxWait: 1000, timeout: 5000 });
    return {
        claim() {
            return bounded(async db => {
                const claimed = await db.$queryRawUnsafe(`
                INSERT INTO app_setting (application,key,value,"updatedAt")
                VALUES ('warehouse-geocoding','google_next_request_ms',to_jsonb(${now} + $1::bigint),clock_timestamp())
                ON CONFLICT (application,key) DO UPDATE
                SET value=to_jsonb(${now} + $1::bigint), "updatedAt"=clock_timestamp()
                WHERE (app_setting.value #>> '{}')::bigint <= ${now}
                RETURNING key`, intervalMs);
                if (claimed.length) return 0;
                const [row] = await db.$queryRawUnsafe(`SELECT
                GREATEST((value #>> '{}')::bigint - ${now},0)::double precision AS "waitMs"
                FROM app_setting WHERE application='warehouse-geocoding' AND key='google_next_request_ms'`);
                return Math.max(1, row?.waitMs || 0);
            });
        },
        defer(delayMs) {
            return bounded(db => db.$executeRawUnsafe(`
                INSERT INTO app_setting (application,key,value,"updatedAt")
                VALUES ('warehouse-geocoding','google_next_request_ms',to_jsonb(${now} + $1::bigint),clock_timestamp())
                ON CONFLICT (application,key) DO UPDATE
                SET value=to_jsonb(GREATEST((app_setting.value #>> '{}')::bigint,${now} + $1::bigint)),
                    "updatedAt"=clock_timestamp()`, Math.ceil(delayMs)));
        },
    };
}
module.exports = { createRequestGate };

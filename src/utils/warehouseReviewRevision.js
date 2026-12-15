const { createHmac } = require('node:crypto');

// JSON.stringify normalizes Date/toJSON values before invoking this replacer.
const sortedKeys = (_key, value) => value && typeof value === 'object' && !Array.isArray(value)
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
  : value;

// Fingerprint the same raw Prisma snapshot that is returned to the dashboard.
module.exports = warehouse => {
  const snapshot = { ...warehouse, WarehouseData: warehouse.WarehouseData || null };
  delete snapshot.review_revision;
  // The response omits contact details. An unkeyed hash would let a reader
  // guess those hidden values offline; the existing server secret prevents it.
  return createHmac('sha256', process.env.JWT_SECRET)
    .update('wareongo:warehouse-review:v1\0')
    .update(JSON.stringify(snapshot, sortedKeys))
    .digest('hex').slice(0, 32);
};

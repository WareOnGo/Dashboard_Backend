// Replay the public, quoted field examples from the caller SOP. No warehouse
// connection, outgoing requests or raw example text in the output.
const fs = require('node:fs');
const engine = require('../src/warehouseQa/engine');
const { row } = require('../tests/fixtures/warehouseQa');

const keys = new Map();
for (const rule of Object.values(engine.policy).filter(r => r.field_key)) {
  for (const key of [rule.field_key, ...(rule.legacy_sop_names || [])]) keys.set(key, rule.field_key);
}

function replay(markdown) {
  const counts = { checked: 0, contextual: 0, masked: 0, mismatches: [] };
  let key;
  for (const [index, source] of markdown.split(/\r?\n/).entries()) {
    const line = source.replaceAll('\\', '');
    if (line.startsWith('### ')) key = keys.get(line.split(' ')[1]);
    if (!key || !line.startsWith('|')) continue;
    const [, bucket, expected, examples] = line.split('|');
    if (!examples || !['BAD', 'GOOD', 'REVIEW'].includes(expected)) continue;
    for (const match of examples.matchAll(/"([^"]+)"/g)) {
      if (['contactNumber', 'alt_phone_number', 'ownerAltPoc'].includes(key) || /invisible/i.test(bucket)) {
        counts.masked++;
        continue;
      }
      let value = match[1];
      if (key === 'media') value = { imageCount: Number(value) };
      if (key === 'totalSpaceSqft' || key === 'warehouseData.fireNocAvailable') value = JSON.parse(value);
      const snapshot = row(1, { [key]: value });
      // Cross-field dependencies are tested separately using complete fixtures.
      const checks = engine.deterministic(snapshot).filter(check => check.field_key === key
        && (check.rule_id.startsWith('F.') || check.rule_id === 'Q.DOMAIN_SPELLING'));
      const isField = check => check.rule_id.startsWith('F.') && check.field_key === key;
      let field = checks.find(isField);
      if (!field) field = engine.aiRequest(snapshot, snapshot.as_of_date).host.find(isField);
      const actual = checks.some(check => check.verdict === 'BAD') ? 'BAD' : field?.verdict;
      if (!actual) {
        counts.contextual++;
        continue;
      }
      counts.checked++;
      if (actual !== expected) counts.mismatches.push({ line: index + 1, key, expected, actual });
    }
  }
  return counts;
}

if (require.main === module) {
  if (process.argv.length !== 3) throw new Error('Usage: node scripts/replayWarehouseQaExamples.js <caller-sop.md>');
  const report = replay(fs.readFileSync(process.argv[2], 'utf8'));
  console.log(JSON.stringify(report, null, 2));
  if (!report.checked || report.mismatches.length) process.exitCode = 1;
}
module.exports = { replay };

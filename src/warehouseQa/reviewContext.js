const { byKey } = require('../fieldReview/fields');
const { clone, hash } = require('./common');

// These fields are reviewed by the admin, not evaluated by the QA model. Keep
// them out of the inference registry, source projection and execution identity.
const manualKeys = new Set(['media']);

function contextFields(warehouseId, setup = {}) {
  if (setup.unavailable) return [];
  return (setup.fields || [])
    .filter((field) => manualKeys.has(field.key))
    .map((field) => ({
      ...byKey[field.key],
      value: clone(field.value),
      version: field.version,
      lastEditedBy: field.lastEditedBy || null,
      context_hash: hash({ warehouseId, key: field.key, value: field.value, version: field.version })
    }));
}

function savedContextFields(result) {
  return result.candidates
    .filter((candidate) => candidate.source === 'ADMIN' && manualKeys.has(candidate.field_key))
    .map((candidate) => ({
      ...byKey[candidate.field_key],
      value: clone(candidate.value),
      version: candidate.context_version,
      lastEditedBy: candidate.last_edited_by || null,
      context_hash: candidate.context_hash
    }));
}

module.exports = { contextFields, savedContextFields };

// Retire a review without replacing its predictions, notes or captured evidence.
function deletedSourceResult(result, actor, at = new Date()) {
  if (!result) return null;
  return {
    ...result,
    stage: 'STALE',
    version: result.version + 1,
    last_modified_at: at.toISOString(),
    staleness: { current: false, reason: 'SOURCE_DELETED', changed_fields: [] },
    removed_from_queue: { reason: 'SOURCE_DELETED', at: at.toISOString(), actor }
  };
}

module.exports = { deletedSourceResult };

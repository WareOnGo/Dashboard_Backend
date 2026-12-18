const engine = require('./engine');
const { randomUUID } = require('node:crypto');
const { MODEL } = require('./inference');
const { hash, clone, fail } = require('./common');
const { exclusion, forwardKey } = require('./source');
const { applyDecision, metrics } = require('./workflow');
const { candidateComment } = require('./reviewComments');
const { requireEligible } = require('./eligibility');
const { execution, executionHash } = require('./execution');
const { freshness, changedFields } = require('./freshness');
const { effectiveStage } = require('./queueFilters');
const { contextFields, savedContextFields } = require('./reviewContext');

const actorFor = (user) => ({
  id: String(user.id || user.email),
  name: user.name || user.email || String(user.id),
  email: user.email || null
});
const describe = (run) => ({
  ...run.metadata,
  id: run.id,
  warehouse_count: run.warehouse_count,
  eligible_warehouse_count: run.eligible_warehouse_count ?? run.warehouse_count,
  generated_at_utc: run.metadata.generated_at_utc || run.createdAt.toISOString(),
  status: run.pending ? 'RUNNING' : run.failed ? 'PARTIAL' : 'COMPLETED'
});
const resultFor = (item) => ({
  ...item.result,
  manual_fields: savedContextFields(item.result),
  eligible_for_review: !exclusion(item.snapshot),
  scope_exclusion: exclusion(item.snapshot),
  candidates: item.result.candidates.map((candidate) => ({
    ...candidate,
    suggested_note: candidateComment(candidate, item.result.fields)
  })),
  coverage: {
    ...item.result.coverage,
    evaluation_status:
      item.result.coverage.ai_status === 'POLICY_CHANGED'
        ? 'NOT_EVALUATED'
        : item.result.checks.some((check) => check.verdict === 'NOT_EVALUATED' || check.missing_inputs.length)
          ? 'PARTIAL'
          : 'COMPLETE'
  },
  queue_stage: effectiveStage(item.result),
  run_id: item.runId,
  entered_by: item.snapshot.entered_by || null,
  sent_by: item.sent_by || null,
  waiting_days: Math.max(0, Math.floor(((item.result.stage === 'AI_REVIEW' ? Date.now() : Date.parse(item.result.last_modified_at) || item.createdAt.getTime()) - item.createdAt.getTime()) / 86400000)),
  source_captured_at_utc: item.snapshot.source_captured_at_utc || null,
  run_created_at: item.createdAt.toISOString()
});

class QaService {
  constructor({
    repository,
    source,
    worker,
    runBy = 'Raghav',
    forwardStart,
    localStorage = source?.mode === 'pilot',
    fieldReviews = null,
    handoffMode = 'staged',
    pilotAssignees = []
  }) {
    this.repository = repository;
    this.source = source;
    this.worker = worker;
    this.runBy = runBy;
    this.forwardStart = forwardStart;
    this.localStorage = localStorage;
    this.fieldReviews = fieldReviews;
    this.handoffMode = handoffMode;
    this.pilotAssignees = pilotAssignees;
    if (
      handoffMode === 'field-review' &&
      (source?.mode !== 'warehouse' || !fieldReviews || repository.db !== fieldReviews.db)
    )
      fail(503, 'QA_CONFIGURATION', 'Employee handoff must share the field-review database transaction.');
  }

  config() {
    return {
      profile: engine.profile,
      profile_hash: engine.profileHash,
      registry: Object.values(engine.registry),
      assignees: this.source.mode === 'pilot' ? this.pilotAssignees : [],
      environment: this.localStorage ? 'LOCAL_SANDBOX' : 'STAGED_REVIEW',
      source: this.source.mode,
      handoff_mode: this.handoffMode === 'field-review' ? 'FIELD_REVIEW' : 'STAGED_ONLY',
      execution_hash: executionHash,
      warehouse_writes: 0,
      model: MODEL
    };
  }

  async runs() {
    const runs = (await this.repository.runs()).filter((run) => run.warehouse_count > 0).map(describe);
    const stats = await this.repository.reviewStats(this.queueOptions());
    return [
      {
        id: 'inbox',
        status: 'INBOX',
        warehouse_count: stats.total,
        model: MODEL,
        generated_at_utc: new Date().toISOString()
      },
      ...runs
    ];
  }

  async summary(filters = {}) {
    const options = this.queueOptions(filters);
    if (this.source.mode === 'warehouse') {
      options.warehouseIds = await this.source.matchingIds({ ...filters, sentBy: undefined, reviewStage: undefined });
      options.search = '';
    }
    const stats = await this.repository.reviewStats(options);
    return {
      run_id: 'inbox',
      pending_warehouses: stats.warehouses,
      pending_reviews: stats.total,
      flagged_columns: stats.flagged_columns
    };
  }

  async health() {
    const queue = await this.repository.queueHealth();
    const configured = !!this.worker.inference?.apiKey?.();
    return {
      ready:
        configured &&
        !this.worker.stopping &&
        queue.failed === 0 &&
        queue.expired_leases === 0 &&
        queue.oldest_pending_seconds < 3600,
      model_configured: configured,
      worker_stopping: !!this.worker.stopping,
      handoff_mode: this.handoffMode,
      execution_hash: executionHash,
      queue
    };
  }

  async drain() {
    await this.worker.drain();
    return this.health();
  }

  async status(id) {
    const run = await this.repository.run(id);
    if (!run) fail(404, 'QA_RUN_NOT_FOUND', 'QA run not found.');
    const items = await this.repository.items(id);
    const counts = Object.fromEntries(
      ['QUEUED', 'RUNNING', 'COMPLETED', 'FAILED', 'SKIPPED'].map((status) => [
        status,
        items.filter((item) => item.status === status).length
      ])
    );
    return {
      ...describe({
        ...run,
        warehouse_count: items.length,
        eligible_warehouse_count: items.filter((item) => !exclusion(item.snapshot)).length,
        pending: counts.QUEUED + counts.RUNNING,
        failed: counts.FAILED
      }),
      counts
    };
  }

  async processRun(id) {
    const current = await this.status(id);
    if (current.counts.QUEUED || current.counts.RUNNING) {
      // Keep processing inside an authenticated HTTP request. Manual QA must
      // also work on hosts that suspend background CPU between requests.
      await this.worker.drain();
      return this.status(id);
    }
    return current;
  }

  async reviewers(id) {
    if (id !== 'inbox' && !(await this.repository.run(id)))
      fail(404, 'QA_RUN_NOT_FOUND', 'QA run not found.');
    return this.repository.reviewers(this.queueOptions({ runId: id }));
  }

  queueOptions(options = {}) {
    // Native handoff shares the warehouse database. Pilot/separate-source QA
    // must not mistake the absence of a local Warehouse row for source deletion.
    return { ...options, existingWarehousesOnly: this.handoffMode === 'field-review' };
  }

  async list(id, query = {}) {
    if (id !== 'inbox' && !(await this.repository.run(id)))
      fail(404, 'QA_RUN_NOT_FOUND', 'QA run not found.');
    const options = this.queueOptions({ page: 1, limit: 20, stage: 'AI_REVIEW', search: '', ...query, runId: id });
    if (this.source.mode === 'warehouse') {
      options.warehouseIds = await this.source.matchingIds({ ...query, sentBy: undefined, reviewStage: undefined });
      options.search = '';
    }
    return this.reviewPage(options);
  }

  async reviewPage(options) {
    const [items, stats] = await Promise.all([
      this.repository.reviewPage(options),
      this.repository.reviewStats(options)
    ]);
    const counts = { ...stats.metrics, reviewed_clean_columns: stats.reviewed_clean_columns };
    const { accepted, rejected_incorrect: incorrect, admin_found_misses: missed } = counts;
    return {
      warehouses: items.map(resultFor),
      total: stats.total,
      flagged_columns: stats.flagged_columns,
      page: options.page,
      limit: options.limit,
      metrics: {
        ...counts,
        reviewed_precision: accepted + incorrect ? accepted / (accepted + incorrect) : null,
        reviewed_recall: accepted + missed ? accepted / (accepted + missed) : null,
        limitations: metrics([]).limitations
      }
    };
  }

  async reviewSetup(item, user, tx = null) {
    if (this.source?.mode === 'pilot') return { assignees: this.pilotAssignees, activeFields: [] };
    if (!this.fieldReviews) return { assignees: [], activeFields: [], unavailable: true };
    try {
      return tx
        ? await this.fieldReviews.setupTx(tx, item.warehouseId, user)
        : await this.source.read((client) => this.fieldReviews.setupTx(client, item.warehouseId, user));
    } catch (error) {
      if (error.code === 'WAREHOUSE_NOT_FOUND') return { assignees: [], activeFields: [], unavailable: true };
      throw error;
    }
  }

  async detail(id, whid, user) {
    const item = await this.repository.item(id, whid);
    if (!item.result) fail(409, 'QA_EVALUATION_PENDING', 'Evaluation has not finished.');
    const events = (await this.repository.events(id, whid)).map((event) => ({
      ...event,
      actor: event.actor.name,
      created_at: event.createdAt
    }));
    const assignment = await this.reviewSetup(item, user);
    const run = await this.repository.run(id);
    return {
      ...resultFor(item),
      manual_fields: item.result.stage === 'AI_REVIEW'
        ? contextFields(whid, assignment)
        : savedContextFields(item.result),
      events,
      assignment,
      execution_current: run?.metadata.execution_hash === executionHash
    };
  }

  async export(id) {
    if (id !== 'inbox' && !(await this.repository.run(id)))
      fail(404, 'QA_RUN_NOT_FOUND', 'QA run not found.');
    // Historical exports retain deleted/out-of-scope sources. Do not reuse the
    // operational queue's existence filter. Fetch one extra to detect overflow.
    const data = await this.reviewPage({ runId: id, stage: 'all', page: 1, limit: 1001, scopeOnly: false });
    if (data.total > 1000 || data.warehouses.length > 1000)
      fail(413, 'QA_EXPORT_TOO_LARGE', 'Export an individual QA run to keep the download bounded.');
    const events = await this.repository.eventsForRuns([
      ...new Set(data.warehouses.map((row) => row.run_id))
    ]);
    const byItem = new Map();
    for (const event of events) {
      const key = event.runId + ':' + event.warehouseId;
      if (!byItem.has(key)) byItem.set(key, []);
      byItem.get(key).push({ ...event, actor: event.actor.name, created_at: event.createdAt });
    }
    return {
      ...data,
      limit: 1000,
      exported_at: new Date().toISOString(),
      profile: engine.profile,
      warehouses: data.warehouses.map((row) => ({
        ...row,
        events: byItem.get(row.run_id + ':' + row.warehouse_id) || []
      }))
    };
  }

  async admitSubmission(repo, rows, { skipDuplicates = false, unreviewedOnly = false } = {}) {
    const ids = [...new Set(rows.filter((row) => !exclusion(row)).map((row) => row.warehouse_id))].sort(
      (a, b) => a - b
    );
    // Every external entry point takes the same locks, in numeric order. A
    // second request reads committed admissions after the first one finishes.
    for (const id of ids) await repo.lock('qa-admission:' + id);
    const active = await repo.activeItems(ids, executionHash, {
      nativeHandoff: this.handoffMode === 'field-review'
    });
    if (active.length && !skipDuplicates) {
      const labels = active.map((item) => 'WH' + item.warehouseId).join(', ');
      fail(
        409,
        'QA_WAREHOUSE_IN_PIPELINE',
        `${labels} ${active.length === 1 ? 'is' : 'are'} already in the QA/review pipeline. Open the existing review or remove ${active.length === 1 ? 'this ID' : 'these IDs'} and try again. No new batch was created.`
      );
    }
    const duplicateIds = new Set(active.map((item) => item.warehouseId));
    const reviewedIds = new Set(unreviewedOnly ? (await repo.previouslySubmittedIds(ids)).filter(id => !duplicateIds.has(id)) : []);
    return {
      rows: rows.filter((row) => !duplicateIds.has(row.warehouse_id) && !reviewedIds.has(row.warehouse_id)),
      duplicateIds: [...duplicateIds], reviewedIds: [...reviewedIds]
    };
  }

  async enqueue(
    repo,
    body,
    actor,
    rows,
    { forward = false, window = null, hasMore = false, duplicateIds = [], reviewedIds = [], missingIds = [] } = {}
  ) {
    const requestHash = hash({ body, actor });
    const summary = { sent: [], already_in_review: duplicateIds, already_reviewed: reviewedIds, not_peb: [], broker: [], not_found: missingIds };
    for (const row of rows) {
      const reason = exclusion(row);
      summary[reason === 'SKIPPED_BROKER' ? 'broker' : reason ? 'not_peb' : 'sent'].push(row.warehouse_id);
    }
    const metadata = {
      submission_summary: summary,
      model: MODEL,
      mode: forward ? 'NEW_SUBMISSION' : body.mode || 'BACKFILL',
      profile: engine.profile,
      profile_hash: engine.profileHash,
      execution,
      execution_hash: executionHash,
      source: this.source.mode,
      source_captured_at_utc: rows[0]?.source_captured_at_utc || null,
      runBy: this.runBy,
      executedBy: actor,
      warehouse_writes: 0,
      forward_window: window,
      forward_has_more: hasMore,
      duplicate_warehouse_ids: duplicateIds
    };
    await repo.insertRun(body.request_id, requestHash, actor, metadata);
    let queued = 0,
      skipped = 0;
    for (const row of rows) {
      const reason = exclusion(row);
      const inserted = await repo.insertItem(body.request_id, row, {
        status: reason ? 'SKIPPED' : 'QUEUED',
        dedupKey: forward ? forwardKey(row) : null
      });
      if (!inserted) continue;
      if (reason) skipped++;
      else queued++;
      await repo.event({
        runId: body.request_id,
        warehouseId: row.warehouse_id,
        actor,
        action: reason ? 'QA_SKIPPED' : 'QA_QUEUED',
        payload: {
          scope: 'PER_WHID',
          reason,
          runBy: this.runBy,
          executedBy: actor,
          snapshot_id: row.snapshot_id,
          warehouse_writes: 0
        }
      });
    }
    return { id: body.request_id, status: queued ? 'QUEUED' : 'COMPLETED', queued, skipped: skipped + duplicateIds.length + reviewedIds.length + missingIds.length, summary };
  }

  async create(body, user, { unreviewedOnly = false } = {}) {
    // Include this server-only admission rule in the idempotency fingerprint.
    if (unreviewedOnly) body = { ...body, unreviewed_only: true };
    const actor = actorFor(user);
    const result = await this.repository.transaction(async (repo) => {
      await repo.lock('qa-request:' + body.request_id);
      const prior = await repo.run(body.request_id);
      if (prior) {
        if (prior.requestHash !== hash({ body, actor }))
          fail(409, 'QA_IDEMPOTENCY_CONFLICT', 'Request ID was already used for a different operation.');
        const summary = prior.metadata.submission_summary;
        return { id: prior.id, status: summary?.sent.length ? 'QUEUED' : 'COMPLETED', replayed: true,
          ...(summary ? { summary, queued: summary.sent.length, skipped: Object.entries(summary).filter(([key]) => key !== 'sent').reduce((n, [, ids]) => n + ids.length, 0) } : {}) };
      }
      const rows = await this.source.load(body.warehouse_ids, body.mode, { allowMissing: true });
      const found = new Set(rows.map(row => row.warehouse_id));
      const admitted = await this.admitSubmission(repo, rows, { skipDuplicates: true, unreviewedOnly });
      return this.enqueue(repo, body, actor, admitted.rows, {
        duplicateIds: admitted.duplicateIds, reviewedIds: admitted.reviewedIds, missingIds: body.warehouse_ids.filter(id => !found.has(id))
      });
    });
    void this.worker.drain();
    return result;
  }

  async cron(body) {
    const actor = { id: 'warehouse-qa-cron', name: 'Warehouse QA cron', email: null };
    if (body.warehouse_ids) {
      const result = await this.create(
        { request_id: body.request_id, warehouse_ids: body.warehouse_ids, mode: 'BACKFILL', model: MODEL },
        actor
      );
      await this.worker.drain();
      return this.status(result.id);
    }
    const result = await this.repository.transaction(async (repo) => {
      await repo.lock('qa-request:' + body.request_id);
      await repo.lock('qa-forward-scan');
      const previous = await repo.run(body.request_id);
      if (previous) {
        if (previous.requestHash !== hash({ body, actor }))
          fail(409, 'QA_IDEMPOTENCY_CONFLICT', 'Request ID was already used for a different operation.');
        // Page outcome belongs to this invocation, not to a cursor that another
        // caller may have advanced after a lost response.
        const hasMore = previous.metadata.forward_has_more;
        if (typeof hasMore !== 'boolean')
          fail(
            409,
            'QA_LEGACY_CRON_REPLAY',
            'This older cron run has no saved page outcome. Continue with a new request ID.'
          );
        return { id: previous.id, has_more: hasMore };
      }
      const key = 'forward:' + engine.profileHash;
      const cursor = await repo.cursor(key);
      const start = cursor?.initial_start || body.since || this.forwardStart;
      if (!start || !Number.isFinite(Date.parse(start)))
        fail(
          400,
          'QA_FORWARD_START_REQUIRED',
          'Set since for the first forward scan or configure AI_QA_FORWARD_START_AT.'
        );
      if (cursor && body.since && new Date(body.since).toISOString() !== cursor.initial_start)
        fail(
          409,
          'QA_CURSOR_ALREADY_STARTED',
          'The forward cursor is already established. Use explicit warehouse IDs for backfill.'
        );
      const end = new Date(Date.now() - 120000).toISOString();
      if (Date.parse(start) >= Date.parse(end))
        fail(
          400,
          'QA_INVALID_FORWARD_START',
          'Forward scan start must precede the two-minute settling window.'
        );
      const window = cursor?.window || {
        start: cursor?.completed_until
          ? new Date(Math.max(Date.parse(start), Date.parse(cursor.completed_until) - 3600000)).toISOString()
          : start,
        end,
        after: null
      };
      const selected = await this.source.scan(window, body.limit);
      const rows = selected.length
        ? await this.source.load(
            selected.map((row) => row.id),
            'NEW_SUBMISSION'
          )
        : [];
      const last = selected.at(-1);
      const hasMore = selected.length === body.limit;
      const admitted = await this.admitSubmission(repo, rows, { skipDuplicates: true });
      const run = await this.enqueue(repo, body, actor, admitted.rows, {
        forward: true,
        window,
        hasMore,
        duplicateIds: admitted.duplicateIds
      });
      await repo.setCursor(key, {
        initial_start: new Date(start).toISOString(),
        completed_until: hasMore ? cursor?.completed_until || null : window.end,
        window: hasMore
          ? { ...window, after: { createdAt: last.createdAt.toISOString(), id: last.id } }
          : null
      });
      return { ...run, has_more: hasMore };
    });
    await this.worker.drain();
    return { ...(await this.status(result.id)), has_more: result.has_more ?? false };
  }

  async confirm(repo, item, body, user, actor, operation = 'confirm') {
    const { runId, warehouseId: whid } = item;
    if ((await repo.run(runId)).metadata.execution_hash !== executionHash)
      fail(409, 'QA_EXECUTION_CHANGED', 'The QA policy or engine changed. Run a new batch before assigning.');
    // Live approval reads evidence and creates the ordinary review under the
    // same warehouse locks. Staged mode only reads its separate source.
    const live = this.handoffMode === 'field-review';
    let current = null;
    if (live) {
      const reviewer = await this.fieldReviews.actor(repo.db, user, true);
      if (!reviewer.isAdmin)
        fail(403, 'QA_ADMIN_REQUIRED', 'Admin access is required to approve AI reviews.');
      try {
        await this.fieldReviews.warehouse(repo.db, whid, true);
        [current] = await this.source.loadTx(repo.db, [whid], item.snapshot.mode);
      } catch (error) {
        if (!['WAREHOUSE_NOT_FOUND', 'QA_WAREHOUSE_NOT_FOUND'].includes(error.code)) throw error;
      }
    } else {
      try {
        [current] = await this.source.load([whid], item.snapshot.mode);
      } catch (error) {
        if (error.code !== 'QA_WAREHOUSE_NOT_FOUND') throw error;
      }
    }
    const setup = operation === 'confirm' ? await this.reviewSetup(item, user, live ? repo.db : null) : {};
    const updated = !current
      ? {
          ...clone(item.result),
          version: item.result.version + 1,
          last_modified_at: new Date().toISOString()
        }
      : applyDecision(clone(item.result), operation, body, actor, {
          assignees: setup.assignees || [],
          manualFields: contextFields(whid, setup)
        });
    const state = freshness(item.snapshot, current, updated);
    // A bulk decision covers the entire evaluation, including a clean result
    // with no candidate dependencies. Recheck every field in that snapshot.
    if (operation !== 'confirm' && current && state.current) {
      const changed = changedFields(item.snapshot, current);
      if (changed.length) Object.assign(state, { current: false, reason: 'SOURCE_CHANGED', changed_fields: changed });
    }
    if (!state.current) {
      updated.stage = 'STALE';
      updated.handoff = null;
      updated.staleness = state;
      if (current) {
        const changed = new Set(changedFields(item.snapshot, current));
        const recheck = {
          ...current,
          mode: 'RECHECK',
          field_provenance: Object.fromEntries(
            Object.keys(current.fields).map((key) => [
              key,
              changed.has(key) ? 'NEW_VALUE' : 'UNCHANGED_LEGACY'
            ])
          )
        };
        const next = { request_id: randomUUID(), warehouse_ids: [whid], mode: 'RECHECK', model: MODEL };
        await this.enqueue(repo, next, actor, [recheck]);
        updated.recheck_run_id = next.request_id;
      }
    } else if (operation === 'confirm' && live && updated.handoff) {
      const created = await this.fieldReviews.createInTransaction(repo.db, updated.handoff.payload, user, {
        sources: Object.fromEntries(
          updated.candidates
            .filter((candidate) => candidate.decision === 'APPROVED')
            .map((candidate) => [candidate.field_key, candidate.source === 'MACHINE' ? 'AI' : 'HUMAN'])
        ),
        evaluation: {
          run_id: runId,
          snapshot_id: item.snapshot.snapshot_id,
          execution_hash: executionHash,
          runBy: this.runBy,
          executedBy: actor
        }
      });
      updated.stage = 'ASSIGNED';
      updated.handoff = {
        ...updated.handoff,
        status: 'CREATED',
        review_id: created.id,
        field_review_created: true
      };
      delete updated.handoff.production_request_sent;
    }
    return updated;
  }

  async mutate(runId, whid, operation, body, user) {
    const actor = actorFor(user);
    const requestHash = hash({ runId, whid, operation, body, actor });
    const result = await this.repository.transaction(async (repo) => {
      await repo.lock('qa-review-request:' + body.request_id);
      const prior = await repo.request(body.request_id);
      if (prior) {
        if (prior.requestHash !== requestHash)
          fail(409, 'QA_IDEMPOTENCY_CONFLICT', 'Request ID was already used for a different operation.');
        return prior.response;
      }
      // Match worker finalization before taking item/warehouse row locks. An
      // older confirmation must not hold an item that supersession needs while
      // waiting for the worker's warehouse lock.
      await repo.lock('qa-warehouse-review:' + whid);
      const item = await repo.item(runId, whid, true);
      requireEligible(item.snapshot);
      if (!item.result || ['QUEUED', 'RUNNING'].includes(item.status))
        fail(409, 'QA_EVALUATION_PENDING', 'Wait for evaluation to finish before reviewing.');
      if (item.result.stage !== 'AI_REVIEW')
        fail(
          409,
          'QA_REVIEW_CONFLICT',
          'This review is no longer awaiting a decision. Refresh before continuing.'
        );
      if (item.result.version !== body.expected_version)
        fail(409, 'QA_REVIEW_CONFLICT', 'Review changed. Refresh before deciding.');
      let updated;
      if (operation === 'retry') {
        if ((await repo.run(runId)).metadata.execution_hash !== executionHash)
          fail(
            409,
            'QA_EXECUTION_CHANGED',
            'The QA policy or engine changed. Run a new batch for this warehouse.'
          );
        if (item.status !== 'FAILED' || item.result.version !== body.expected_version)
          fail(409, 'QA_REVIEW_CONFLICT', 'Only the current failed evaluation can be retried.');
        if (
          item.result.candidates.some((c) => c.source === 'ADMIN' || c.decision !== 'PENDING') ||
          Object.keys(item.result.clean_reviews || {}).length
        )
          fail(
            409,
            'QA_REVIEW_CONFLICT',
            'This older failed evaluation already has decisions. Run a new batch to preserve them.'
          );
        updated = clone(item.result);
        updated.version++;
        updated.coverage.ai_status = 'RETRYING';
        await repo.requeue(runId, whid, updated);
      } else {
        if (item.status === 'FAILED')
          fail(409, 'QA_EVALUATION_FAILED', 'Retry the failed evaluation before reviewing its columns.');
        updated =
          ['confirm', 'dismiss', 'approve'].includes(operation)
            ? await this.confirm(repo, item, body, user, actor, operation)
            : applyDecision(clone(item.result), operation, body, actor);
        await repo.saveResult(runId, whid, updated);
      }
      await repo.event({
        runId,
        warehouseId: whid,
        actor,
        action: operation.toUpperCase().replaceAll('-', '_'),
        requestId: body.request_id,
        requestHash,
        payload: {
          scope: 'PER_WHID',
          runBy: this.runBy,
          executedBy: actor,
          version_before: item.result.version,
          version_after: updated.version,
          operation: body,
          warehouse_writes: 0
        },
        response: updated
      });
      return updated;
    });
    if (result.stage === 'ASSIGNED') this.fieldReviews?.notifications?.wake();
    if (operation === 'retry' || result.recheck_run_id) void this.worker.drain();
    if (result.stage === 'STALE')
      fail(
        409,
        'QA_SOURCE_CHANGED',
        result.recheck_run_id
          ? 'Warehouse evidence changed. Your review was preserved and a fresh evaluation was queued.'
          : 'This warehouse no longer exists. Its review history was preserved; no assignment was created.'
      );
    return result;
  }
}
module.exports = { QaService, actorFor };

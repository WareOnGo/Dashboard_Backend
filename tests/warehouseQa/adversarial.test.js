const engine = require('../../src/warehouseQa/engine');
const { row, output } = require('../fixtures/warehouseQa');
const { QaInference } = require('../../src/warehouseQa/inference');
const { importPilot } = require('../../scripts/importWarehouseQaPilot');
const { fireCertificateState } = require('../../src/warehouseQa/answers');

const noc = 'warehouseData.fireNocAvailable';
const safety = 'warehouseData.fireSafetyMeasures';
const cert = 'fire_compliance_cert_type';

function fieldCheck(key, value, mode = 'BACKFILL') {
  const snapshot = row(1, { [key]: value });
  snapshot.mode = mode;
  return engine.deterministic(snapshot).find((c) => c.field_key === key && c.rule_id.startsWith('F.'));
}

describe('public address boundaries', () => {
  test.each([
    'Shed No: 4',
    'Unit #32',
    'Main Road, North Logistics Pvt Ltd',
    'New Supply Chain LLP',
    'North Warehousing',
    'Main Road, Opp. City Mall',
    'Nr. Station',
    'Next to the mall, Whitefield',
    'WM36+JW5',
    'WM36+JW5, KIADB',
    'google.co.in/maps?q=ABC',
    'maps.app.goo.gl/123',
    'share.google/abc',
    'https://goo.gl/xyz',
    'maps.\u200Bapp.goo.gl/test',
    'https://example.com/industrial',
    'Makali Village Main Road',
    'Type: Bangalore',
    '123456'
  ])('blocks %s even in a short address or industrial locality', (address) => {
    const snapshot = row(1, { address });
    expect(fieldCheck('address', address).verdict).toBe('BAD');
    const { request } = engine.aiRequest(snapshot, snapshot.as_of_date);
    expect(request.fields.map((f) => f.field_key)).not.toContain('address');
  });
  test.each([
    'Plot No: 21, Main Road',
    'Plot21, KIADB',
    'Sy.No. 52, Tumkur',
    'D No 3, Main Street',
    '25/1A Village Road',
    'No. 21, Industrial Estate',
    'Whitefield',
    'New Town',
    'Greater Noida West',
    'Makali, Main Road',
    'KIADB Aerospace Industrial Area',
    'Bommasandra Industrial Area Phase II',
    'Electronic City Phase 2, Bengaluru',
    'Hosur Road',
    'Bangalore Rural'
  ])('allows %s', (address) => expect(fieldCheck('address', address).verdict).toBe('GOOD'));
});

describe('stored and newly entered values', () => {
  test.each([
    ['2(As per client Requirement)', 'GOOD'],
    ['10 -12as per client requirement', 'GOOD'],
    ['8+6', 'GOOD'],
    ['5–6', 'GOOD'],
    ['0', 'GOOD'],
    [0, 'GOOD'],
    ['50', 'GOOD'],
    ['8 (Can be extended by 2 or 4 APCR)', 'GOOD'],
    ['NA', 'GOOD'],
    ['  N/A  ', 'GOOD'],
    ['51-52', 'REVIEW'],
    ['49+2', 'REVIEW'],
    ['50 (Expandable by 1)', 'REVIEW'],
    ['9007199254740991+1', 'BAD'],
    ['9007199254740992-9007199254740993', 'BAD'],
    ['2-1', 'BAD'],
    ['3–02', 'BAD'],
    ['0+01', 'GOOD'],
    ['2 (Expandable by 02)', 'GOOD'],
    ['5-6-7', 'BAD'],
    ['8+6+3', 'BAD'],
    ['-1', 'BAD'],
    ['.5', 'BAD'],
    ['1.0', 'BAD'],
    ['3e2', 'BAD'],
    ['2()', 'BAD'],
    ['8+', 'BAD'],
    ['2 (per customer)', 'BAD']
  ])('dock %j yields %s in all QA modes', (value, expected) => {
    for (const mode of ['NEW_SUBMISSION', 'BACKFILL', 'RECHECK'])
      expect(fieldCheck('numberOfDocks', value, mode).verdict).toBe(expected);
  });
  test.each([
    ['5,00,000 sq ft', 'GOOD'],
    ['500,000.00 sq ft', 'GOOD'],
    ['1,00,000 sqft', 'GOOD'],
    ['5,00,001 sq ft', 'REVIEW'],
    ['1,00 sq ft', 'BAD'],
    ['50,00,00 sq ft', 'BAD'],
    ['1,000,00 sq ft', 'BAD'],
    ['5,,000 sq ft', 'BAD'],
    ['100,50 sq ft', 'BAD']
  ])('interprets grouped area %s without changing raw evidence', (value, expected) => {
    for (const field of ['builtup_area', 'carpet_area']) {
      const check = fieldCheck(field, value);
      expect(check.verdict).toBe(expected);
      expect(check.evidence).toContainEqual({ field_key: field, value });
    }
  });
  test.each(['22 Negotiable', '22 (Negotiable)', '22(negotiable)', ' 22.50  ( Negotiable ) '])(
    'accepts one suffix on %s',
    (text) => {
      expect(fieldCheck('ratePerSqft', text).verdict).toBe('GOOD');
    }
  );
  test.each([
    '22 Negotiable (cash only)',
    '22 (Negotiable) extra',
    '22 Negotiable\ncall',
    '22Negotiable (call first)',
    '22 Negotiable Negotiable',
    '22 Negotiable, 25',
    '22 Negotiable.'
  ])('rejects commentary in %s even on legacy records', (text) => {
    expect(fieldCheck('ratePerSqft', text).verdict).toBe('BAD');
  });
  test('trims category whitespace for matching but retains evidence and presence', () => {
    for (const [key, value] of [
      ['flooringType', ' Not Known '],
      ['ventilationType', [' Not Known\t']],
      ['canopyType', ' None ']
    ]) {
      const check = fieldCheck(key, value);
      expect(check.verdict).toBe('GOOD');
      expect(check.evidence[0].value).toEqual(value);
    }
    expect(fieldCheck('canopyType', '  ').verdict).toBe('BAD');
  });
});

describe('NOC status refers to the right document', () => {
  test.each([
    ['Fire NOC already received; advisory pending', true],
    ['Advisory pending, Fire N.O.C. issued', true],
    ['Fire NOC and Advisory', true],
    ['Fire NOC', true],
    ['Valid Fire NOC', true],
    ['FireNOC', true],
    ['Fire-NOC available', true],
    ['Will apply for Fire NOC', false],
    ['Fire NOC will be provided', false],
    ['Fire NOC not yet issued', false],
    ['Needs to Apply', false],
    ['Fire NOC, not yet received', false],
    ['Not yet applied for Fire NOC', false],
    ['No valid Fire NOC', false],
    ['Need to apply for Fire NOC.', false],
    ['Fire NOC not required', false],
    ['Fire NOC pending; advisory received', false],
    ['Fire N.O.C. is not available', false],
    ['No Fire NOC', false],
    ['Fire NOC: NA', false]
  ])('checks both flag directions for %s', (text, held) => {
    for (const flag of [true, false]) {
      const snapshot = row(1, { [noc]: flag, [cert]: text, [safety]: 'Hydrants' });
      const { host } = engine.aiRequest(snapshot, snapshot.as_of_date);
      expect(host.find((c) => c.rule_id === 'X.FIRE_NOC_TEXT')?.verdict).toBe(held === flag ? 'GOOD' : 'BAD');
      expect(fireCertificateState(text)).toBe(held ? 'held' : 'absent');
    }
  });
  test.each(['Advisory pending', 'Fire NOC valid but Fire NOC expired', 'Fire NOC renewal under discussion'])(
    'leaves unclear status for semantic review on %s',
    (text) => {
      expect(fireCertificateState(text)).toBeNull();
      const snapshot = row(1, { [cert]: text });
      expect(engine.aiRequest(snapshot, snapshot.as_of_date).request.requested_checks).toContainEqual({
        rule_id: 'X.FIRE_NOC_TEXT',
        field_key: noc
      });
    }
  );
  test.each([
    ['fire_exits', 42],
    [cert, {}],
    ['fire_exits', undefined]
  ])('bad sibling %s cannot hide missing measures', (field, value) => {
    const snapshot = row(1, { [noc]: true, [safety]: null, [field]: value });
    if (value === undefined) delete snapshot.fields[field];
    const { host } = engine.aiRequest(snapshot, snapshot.as_of_date);
    const detail = (k) => host.find((c) => c.rule_id === 'X.FIRE_NOC_DETAILS' && c.field_key === k);
    expect(detail(field).verdict).toBe('NOT_EVALUATED');
    expect(detail(safety).verdict).toBe('BAD');
    expect(detail(safety).evidence.map((e) => e.field_key)).toEqual([noc, safety]);
  });
});

describe('domain spelling on otherwise deferred text', () => {
  test.each([
    'Warehuse availalbe',
    'Sprinkers and fire extiguisher',
    'Hydrants and sprinklers availabl',
    'WAREHOSUE',
    'Certiificate',
    'Spriinklers',
    'Extiguisher',
    'ventiltion',
    'equipmnet'
  ])('flags %s', (value) => {
    const checks = engine.deterministic(row(1, { otherSpecifications: value }));
    expect(checks).toContainEqual(
      expect.objectContaining({
        field_key: 'otherSpecifications',
        case_code: 'KNOWN_DOMAIN_TYPO',
        verdict: 'BAD'
      })
    );
  });
  test.each([
    'Available warehouse with sprinklers and hydrants',
    'Packing, loading and bill of lading',
    'PUF, Puf, Puff',
    'industrial flooring',
    'No fire extinguishers available'
  ])('does not infer coverage from %s', (value) => {
    expect(
      engine
        .deterministic(row(1, { otherSpecifications: value }))
        .some((c) => c.field_key === 'otherSpecifications')
    ).toBe(false);
  });
});

function semanticRequest() {
  const snapshot = row(1, {
    [noc]: true,
    [safety]: 'Hydrants and sprinklers',
    [cert]: 'Fire Advisory',
    fire_exits: '3 exits',
    insulationPresent: 'Yes',
    insulationType: 'PUF panels'
  });
  const { request } = engine.aiRequest(snapshot, snapshot.as_of_date);
  const response = output(request);
  const check = (id, key) => response.results.find((c) => c.rule_id === id && c.field_key === key);
  return {
    snapshot,
    request,
    response,
    details: check('X.FIRE_NOC_DETAILS', safety),
    exits: check('F.FIRE_EXITS', 'fire_exits'),
    text: check('X.FIRE_NOC_TEXT', noc),
    insulation: check('X.INSULATION', 'insulationPresent')
  };
}
test.each([
  [
    'unrelated exit only',
    ({ details, exits }) => {
      details.case_code = 'NOC_DETAILS_ABSENT';
      details.evidence = exits.evidence;
    }
  ],
  ['exit appended to correct evidence', ({ details, exits }) => details.evidence.push(...exits.evidence)],
  ['missing flag', ({ details }) => details.evidence.pop()],
  ['flag alone', ({ details }) => details.evidence.shift()],
  [
    'whitespace quote',
    ({ details }) => {
      details.evidence[0].quote = ' ';
    }
  ],
  [
    'unsupported exemption',
    ({ details }) => {
      details.case_code = 'NOC_DETAILS_NOT_APPLICABLE';
    }
  ],
  ['equipment offered as proof of a certificate', ({ text }) => text.evidence.splice(1, 1)],
  ['checkbox alone for insulation', ({ insulation }) => insulation.evidence.pop()],
  [
    'stale target',
    ({ snapshot }) => {
      snapshot.fields[safety] = 'None';
    }
  ],
  [
    'invented missing answer',
    ({ details }) => {
      details.case_code = 'NOC_DETAILS_ABSENT';
      details.missing_inputs = [safety];
    }
  ]
])('rejects invalid semantic evidence for %s', (_, mutate) => {
  const plan = semanticRequest();
  expect(engine.acceptAi(plan.snapshot, plan.request, plan.response)).toHaveLength(
    plan.request.requested_checks.length
  );
  mutate(plan);
  expect(() => engine.acceptAi(plan.snapshot, plan.request, plan.response)).toThrow(
    expect.objectContaining({ code: 'QA_INVALID_EVIDENCE' })
  );
});

test('pilot dry-run reproduces host-only results and fails closed on altered provenance, checks or a missing model response', async () => {
  const snapshot = row(1, { wallAndSecurityRoom: 'NA', [safety]: 'None' });
  const inference = new QaInference({ repository: { cache: async () => null } });
  const evaluated = await inference.evaluate(snapshot);
  const data = { runs: [], events: [], requests: [], items: [{ run_id: 'host', snapshot, ...evaluated }] };
  await expect(importPilot({}, data)).resolves.toMatchObject({ mode: 'dry-run', warehouses: 1 });
  for (const corrupt of [
    (item) => {
      item.artifact.provenance.execution_hash = 'stale';
    },
    (item) => {
      item.snapshot.fields.wallAndSecurityRoom = 'Requires review';
    },
    (item) => {
      item.result.checks[0].verdict = 'ALTERED';
    },
    (item) => {
      item.artifact.request = {};
    },
    (item) => {
      item.artifact.raw_output = {};
    },
    (item) => {
      item.artifact = { request: { policy_version: '9.9' }, raw_output: {} };
    },
    (item) => {
      item.result.model.call_required = true;
    }
  ]) {
    const copy = structuredClone(data);
    corrupt(copy.items[0]);
    await expect(importPilot({}, copy)).rejects.toThrow(/pilot/i);
  }
});

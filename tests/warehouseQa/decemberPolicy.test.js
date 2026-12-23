const engine = require('../../src/warehouseQa/engine');
const { row, result } = require('../fixtures/warehouseQa');
const { QaInference } = require('../../src/warehouseQa/inference');
const { freshness } = require('../../src/warehouseQa/freshness');

const road = 'warehouseData.approachRoadWidth';
const parking = 'warehouseData.parkingDockingSpace';
const noc = 'warehouseData.fireNocAvailable';
const safety = 'warehouseData.fireSafetyMeasures';
const cert = 'fire_compliance_cert_type';
const removed = [
  'chargeableArea',
  'totalFloors', 'liftAccess', 'passengerLiftCount', 'serviceLiftCount', 'liftLoadCapacity',
  'status',
  'distance_from_highway',
  'lightingDetails',
  'availabilityReview',
  'handover',
  'lockInDate'
];
function evaluate(fields, mode = 'BACKFILL') {
  const snapshot = { ...row(1, fields), mode };
  const { host, request } = engine.aiRequest(snapshot, snapshot.as_of_date);
  return { checks: [...engine.deterministic(snapshot), ...host], request };
}
function fieldChecks(fields, key, mode) {
  const { checks, request } = evaluate(fields, mode);
  expect(request.requested_checks.filter((c) => c.field_key === key)).toEqual([]);
  const matches = checks.filter((c) => c.review_field_key === key);
  expect(matches.some((c) => c.rule_id !== 'Q.DOMAIN_SPELLING')).toBe(true);
  return matches;
}

const passes = {
  builtup_area: [null, ' ', '100 sq ft', '499', '5000 sq ft', '500000 sft'],
  carpet_area: [null, '', 100, 499, 500000],
  totalSpaceSqft: [[100], [499, 500000], [100, 100]],
  gateSizeFt: [null, '', 8, '30 feet', 60],
  [road]: [null, 10, '200 ft', '60.96 metres'],
  floorStrengthPerSqm: ['To be confirmed', '1T', '20 tonnes/sq m'],
  ventilationType: ['Not Known', ['Not Known']],
  flooringType: ['Not Known'],
  numberOfDocks: [
    '02', '00', '01-3', '3+04', 'Expandable',
    '2 (extendable)',
    '2(Can be extended)',
    '8(Expandable)',
    '3+6 (expandable)',
    '5-6',
    '8+6',
    '3, 1',
    'As per requirement',
    'APCR',
    'NA',
    'N/A',
    'None',
    'No',
    '0'
  ],
  cam: ['NA', 'N/A', 'None', 'No', 0],
  [parking]: ['Yes', 'Available', 'Ample', 'NA'],
  wallAndSecurityRoom: ['NA', 'will be built', 'will be constructed', 'Security Room will be constructed'],
  insulationType: ['Can be provided', 'As per requirement'],
  [safety]: ['APCR', 'As per requirement', ' as  PER requirement '],
  address: ['Nelamangala', 'Makali'],
  contactPerson: ['Owner', 'Property Owner'],
  ratePerSqft: ['22 Negotiable', 'GF-80, FF-60'],
  setbackArea: [null, 'None'],
  dockDimension: ['8 x 10 ft', '40 × 40 feet', '12.192 x 12.192 metres']
};
for (const [key, values] of Object.entries(passes)) {
  test.each(values.map((v) => [v]))(key + ' accepts %j without a model decision', (value) => {
    const fields = {
      builtup_area: null,
      carpet_area: null,
      insulationPresent: 'Yes',
      insulationType: 'Can be provided',
      [key]: value
    };
    const checks = fieldChecks(fields, key);
    expect(checks.every((c) => ['GOOD', 'NOT_APPLICABLE'].includes(c.verdict))).toBe(true);
    expect(evaluate(fields).checks.find((c) => c.rule_id === 'X.INSULATION').verdict).toBe('GOOD');
  });
}

const fails = {
  gateSizeFt: [7.99, 60.01],
  [road]: ['9.99 ft', '200.01 feet', '61 m'],
  builtup_area: [99],
  carpet_area: ['99.9 sq ft'],
  totalSpaceSqft: [[99, 500], [100.5]],
  plinthHeightFt: [null, ' '],
  floorStrengthPerSqm: [null, '', 0],
  numberOfDocks: ['2:3', '-1', '2-1'],
  [safety]: ['Yes', 'Available'],
  dockDimension: ['50 × 102', '41x48 ft', '8x295', '40.1 x 8 feet', '8 x 13 m'],
  address: [
    'https://maps.app.goo.gl/ABC',
    'https://www.google.co.in/maps?q=test',
    'https://goo.gl/maps/abc',
    'maps.google.com/?q=abc'
  ],
  ratePerSqft: ['19 Negotiable (depends on HP Power)', '125 Negotiable(3Lac per month)'],
  setbackArea: ['NA', 'N/A'],
  canopyType: [null, ' ']
};
for (const [key, values] of Object.entries(fails)) {
  test.each(values.map((v) => [v]))(key + ' rejects %j in all modes', (value) => {
    for (const mode of ['BACKFILL', 'RECHECK', 'NEW_SUBMISSION']) {
      expect(fieldChecks({ [key]: value }, key, mode).some((c) => c.verdict === 'BAD')).toBe(true);
    }
  });
}

test.each([null, 'Sale', 'Rent', 'Unknown'])(
  'retired fields cannot change findings or model input for %j',
  (listing_type) => {
    const fields = Object.fromEntries(removed.map((k) => [k, 'Hyderant Fire NOC']));
    Object.assign(fields, {
      listing_type,
      ratePerSqft: '22 Negotiable',
      address: 'Private locality',
      contactPerson: 'Private owner',
      [safety]: 'Hydrants',
      [cert]: 'Advisory'
    });
    const snapshot = row(1, fields);
    const { request, prompt } = engine.aiRequest(snapshot, snapshot.as_of_date);
    expect(request.fields.map((f) => f.field_key).filter((k) => removed.includes(k))).toEqual([]);
    expect(JSON.stringify(request)).not.toMatch(/Private locality|Private owner|Hyderant Fire NOC/);
    expect(prompt).not.toMatch(/compliances|listing_type|SALE_PRICE_POLICY/);
    const { checks, candidates } = result(snapshot);
    expect(
      checks.filter(
        (c) => removed.includes(c.field_key) || c.evidence.some((e) => removed.includes(e.field_key))
      )
    ).toEqual([]);
    expect(candidates.some((c) => c.field_key === 'ratePerSqft')).toBe(false);
  }
);
test('area order still rejects a larger carpet area and skips an absent comparison', () => {
  for (const [value, verdict] of [
    [null, 'GOOD'],
    [150, 'GOOD'],
    [250, 'BAD']
  ]) {
    const { checks } = evaluate({ builtup_area: 200, carpet_area: value });
    expect(checks.filter((c) => c.rule_id === 'X.AREA_ORDER').map((c) => c.verdict)).toEqual([verdict]);
  }
});
test.each([safety, 'fire_exits', cert])('absence in %s depends on the Fire NOC flag', (key) => {
  for (const value of ['NA', 'N/A', 'None', 'No']) {
    for (const flag of [false, true]) {
      const checks = fieldChecks({ [noc]: flag, [key]: value }, key);
      expect(checks.some((c) => c.verdict === 'BAD')).toBe(flag);
    }
  }
});
test.each([
  [false, 'Fire NOC', 'BAD'],
  [false, 'Fire NOC and Advisory', 'BAD'],
  [false, 'No Fire NOC', 'GOOD'],
  [true, 'Needs to Apply', 'BAD'],
  [true, 'Fire NOC pending', 'BAD'],
  [true, 'Fire NOC', 'GOOD']
])('NOC %s with certificate %s is %s', (flag, value, verdict) => {
  const { checks } = evaluate({ [noc]: flag, [cert]: value, [safety]: 'Hydrants' });
  expect(checks.find((c) => c.rule_id === 'X.FIRE_NOC_TEXT').verdict).toBe(verdict);
});
test('checked NOC requires fire measures even when the certificate is supplied', () => {
  const { checks } = evaluate({ [noc]: true, [cert]: 'Fire NOC', [safety]: null });
  expect(checks.find((c) => c.rule_id === 'X.FIRE_NOC_DETAILS' && c.field_key === safety).verdict).toBe(
    'BAD'
  );
});
test.each([null, 'NA', 'None'])('insulation marked yes rejects %j', (value) => {
  expect(
    evaluate({ insulationPresent: 'Yes', insulationType: value }).checks.find(
      (c) => c.rule_id === 'X.INSULATION'
    ).verdict
  ).toBe('BAD');
});
test('known spelling errors are BAD across the registry, including lists, while approved variants pass', () => {
  const keys = engine.policy['Q.DOMAIN_SPELLING'].inputs.filter(k => k !== 'warehouseType');
  const fields = Object.fromEntries(keys.map((k) => [k, 'Availble']));
  Object.assign(fields, {
    ventilationType: ['Tubro'],
    [safety]: 'Hyderants and Spriklers',
    land_parcel_size: '3acers'
  });
  const errors = engine
    .deterministic(row(1, fields))
    .filter((c) => c.case_code === 'KNOWN_DOMAIN_TYPO' && c.verdict === 'BAD');
  expect(errors.map((c) => c.field_key).sort()).toEqual(keys.sort());
  expect(
    engine
      .deterministic(row(1, { insulationType: 'Puff / Puf' }))
      .some((c) => c.case_code === 'KNOWN_DOMAIN_TYPO')
  ).toBe(false);
});
test('spelling approval depends on the affected field only', () => {
  const original = row(1, { otherSpecifications: 'Availble' });
  const reviewed = result(original);
  reviewed.candidates.find((c) => c.field_key === 'otherSpecifications').decision = 'APPROVED';
  expect(
    freshness(original, row(1, { otherSpecifications: 'Availble', city: 'Changed' }), reviewed).current
  ).toBe(true);
  expect(freshness(original, row(1, { otherSpecifications: 'Available' }), reviewed).current).toBe(false);
});
test('literal-only review completes without a model call or source mutation', async () => {
  const snapshot = row(1, {
    wallAndSecurityRoom: 'NA',
    [safety]: 'NA',
    fire_exits: 'NA',
    [cert]: 'NA',
    insulationPresent: 'Yes',
    insulationType: 'Can be provided'
  });
  const before = structuredClone(snapshot);
  const fetchImpl = jest.fn();
  const inference = new QaInference({
    repository: { cache: async () => null },
    apiKey: () => null,
    fetchImpl
  });
  const response = await inference.evaluate(snapshot);
  expect(fetchImpl).not.toHaveBeenCalled();
  expect(response.result.model.call_required).toBe(false);
  expect(snapshot).toEqual(before);
});

test('archived NOC evidence remains importable without adding compliances to current requests', async () => {
  const { importPilot } = require('../../scripts/importWarehouseQaPilot');
  const example = require('../../src/warehouseQa/policy.v0.7.json').find(
    (r) => r.id === 'EXAMPLE.NOC_NEGATION'
  );
  const snapshot = row(4821);
  const artifact = { request: example.input, raw_output: example.expected_output };
  const data = {
    runs: [],
    items: [{ run_id: 'archive', snapshot, result: result(snapshot), artifact }],
    events: [],
    requests: []
  };
  await expect(importPilot({}, data)).resolves.toMatchObject({ mode: 'dry-run', warehouses: 1 });
  expect(() => engine.acceptAi(snapshot, example.input, example.expected_output)).toThrow(
    'Unsupported evidence'
  );
});
test('unlisted misspellings in semantic fields can be flagged with quoted evidence', () => {
  const snapshot = row(1, { wallAndSecurityRoom: 'Security rooom present' });
  const { request } = engine.aiRequest(snapshot, snapshot.as_of_date);
  const response = require('../fixtures/warehouseQa').output(request);
  const security = response.results.find((c) => c.rule_id === 'F.SECURITY');
  security.case_code = 'TEXT_MISSPELLING';
  security.evidence[0].quote = 'rooom';
  expect(engine.acceptAi(snapshot, request, response).find((c) => c.rule_id === 'F.SECURITY').verdict).toBe(
    'BAD'
  );
});

test.each(['builtup_area', 'carpet_area', 'gateSizeFt', road, 'dockDimension'])(
  'optional %s distinguishes absence from a placeholder',
  (key) => {
    expect(fieldChecks({ [key]: null }, key)[0].verdict).toBe('GOOD');
    expect(fieldChecks({ [key]: 'NA' }, key)[0].verdict).toBe('BAD');
    expect(fieldChecks({ [key]: 'None' }, key)[0].verdict).toBe(key === 'dockDimension' ? 'GOOD' : 'BAD');
  }
);
test('dock sizes with a star separator use the same threshold', () => {
  expect(fieldChecks({ dockDimension: '50*102 ft' }, 'dockDimension')[0].case_code).toBe(
    'DOCK_DIMENSION_OUTLIER'
  );
});

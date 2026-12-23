const engine = require('../../src/warehouseQa/engine');
const { snapshot } = require('../../src/warehouseQa/source');
const { row, result } = require('../fixtures/warehouseQa');

const noc = 'warehouseData.fireNocAvailable';
const safety = 'warehouseData.fireSafetyMeasures';
const power = 'warehouseData.powerKva';
function check(fields, rule, mode = 'BACKFILL') {
  const source = { ...row(91, fields), mode };
  return engine.deterministic(source).find(c => c.rule_id === rule);
}
function capture(fields) {
  return snapshot({ id: 91, warehouseType: 'Shed', ...fields }, {}, 'BACKFILL', '2026-12-23T08:00:00Z');
}

test.each([
  ['Shed', [249999], 'GOOD'], [' shed ', [125000, 125000], 'GOOD'],
  ['SHED', [101, 250000], 'BAD'], ['Shed', [500001], 'BAD'], ['PEB', [250000], 'NOT_APPLICABLE']
])('Shed threshold is per offered unit for %s %j', (warehouseType, totalSpaceSqft, verdict) => {
  expect(check({ warehouseType, totalSpaceSqft }, 'X.SHED_AREA').verdict).toBe(verdict);
});
test.each([
  ['city', 'F.CITY'], ['state', 'F.STATE'], ['googleLocation', 'F.MAP_LINK'],
  ['warehouseData.landType', 'F.LAND_TYPE'], ['flooringType', 'F.FLOORING'], ['canopyType', 'F.CANOPY']
])('checks only presence and placeholders for %s', (key, rule) => {
  for (const blank of [null, '  ', 'Available', 'Not verified']) expect(check({ [key]: blank }, rule).verdict).toBe('BAD');
  expect(check({ [key]: 'Older category' }, rule).verdict).toBe('GOOD');
});
test.each([false, true])('only stored gallery images count when verification is %s', wogVerified => {
  for (const count of [0, 1, 3, 4, 10, 15]) {
    const images = Array.from({ length: count }, (_, i) => 'private-image-' + i);
    const source = capture({ wogVerified, media: { images: [...images, ' ', null], videos: Array(8).fill('video') },
      photos: Array(8).fill('old photo'), photosWebp: Array(8).fill('webp') });
    expect(source.fields.media).toEqual({ imageCount: count, verified: wogVerified });
    const evaluated = result(source);
    const findings = evaluated.candidates.filter(c => c.field_key === 'media');
    expect(findings).toHaveLength(count < 4 ? 1 : 0);
    if (count < 4) expect(findings[0].findings).toHaveLength(wogVerified ? 2 : 1);
    expect(JSON.stringify(evaluated)).not.toMatch(/private-image-|old photo|webp/);
  }
});
test.each([
  ['contactNumber', '098765 43210, +91 91234 56789', 'GOOD'],
  ['contactNumber', '+447400123456', 'GOOD'], ['contactNumber', '+44 7400123456', 'BAD'],
  ['contactNumber', '+442079460123', 'BAD'], ['alt_phone_number', '+442079460123', 'GOOD'],
  ['contactNumber', '9876543210, 123', 'BAD'], ['contactNumber', '9876543210,', 'BAD'],
  ['contactNumber', '9876543210,9999999999', 'BAD'], ['contactNumber', '98765\u200b43210', 'BAD'],
  ['contactNumber', '\ufeff9876543210', 'BAD'], ['contactNumber', '080 2345 6789', 'BAD'],
  ['alt_phone_number', '080 2345 6789', 'GOOD'], ['alt_phone_number', 'Manager', 'BAD'],
  ['alt_phone_number', '+10000001234', 'BAD'], ['alt_phone_number', '0123456789', 'BAD'],
  ['ownerAltPoc', 'Ravi 98765\u200b43210', 'BAD'],
  ['ownerAltPoc', 'Ravi (Manager)', 'GOOD'], ['ownerAltPoc', 'Ravi +91 98765 43210', 'BAD'],
  ['ownerAltPoc', 'NA', 'BAD']
])('checks private field %s locally without retaining the input (%#)', (key, raw, verdict) => {
  const source = capture({ [key]: raw });
  const checks = engine.deterministic(source);
  expect(checks.find(c => c.field_key === key).verdict).toBe(verdict);
  expect(source.fields[key]).toEqual({ validation: expect.any(String) });
  const { request } = engine.aiRequest(source, source.as_of_date);
  expect(request.fields.map(f => f.field_key)).not.toContain(key);
  if (raw.length > 7) expect(JSON.stringify({ source, checks, request })).not.toContain(raw);
});
test.each([
  ['Delhi','110001','GOOD'], ['Haryana','110001','BAD'], [' Goa ', '403001', 'GOOD'],
  ['Maharashtra','400001','GOOD'], ['Unknown state','560001','NOT_EVALUATED'],
  ['Karnataka','56 0001','NOT_APPLICABLE'], ['Karnataka',null,'NOT_APPLICABLE']
])('PIN prefix match for %s %s', (state, postalCode, verdict) => {
  expect(check({ state, postalCode }, 'R.PIN_STATE').verdict).toBe(verdict);
});
test.each([
  [false, 'APCR', 'GOOD'], [true, 'APCR', 'BAD'],
  ['No', 'APCR', 'GOOD'], ['Yes', 'APCR', 'BAD'], [true, ' As per client requirement ', 'BAD'],
  [false, 'Hydrants can be provided', 'GOOD'], [true, 'Hydrants, Sprinklers planned', 'REVIEW'],
  [true, 'Fire Hydrants and Sprinklers can be installed with additional Cost', 'REVIEW'],
  [false, 'Hyderants will be installed', 'BAD'], [true, 'Hyderants will be installed', 'BAD'],
  [false, 'Y', 'BAD'], [false, 'Available', 'BAD'], [false, 'N/W', 'BAD'], [false, null, 'BAD']
])('fire NOC %s and measures %j give %s', (flag, measures, verdict) => {
  const source = row(1, { [noc]: flag, [safety]: measures });
  const { host } = engine.aiRequest(source, source.as_of_date);
  expect(host.find(c => c.rule_id === 'F.FIRE_MEASURES').verdict).toBe(verdict);
});
test('a mixture of current equipment and plans needs contextual evaluation', () => {
  const source = row(1, { [noc]: true, [safety]: 'Hydrants available, sprinklers planned' });
  const { request } = engine.aiRequest(source, source.as_of_date);
  expect(request.requested_checks.some(c => c.rule_id === 'F.FIRE_MEASURES')).toBe(true);
});
test.each(['BACKFILL','RECHECK','NEW_SUBMISSION'])('verdict boundaries are stable in %s', mode => {
  const examples = [
    ['compliances', 'F.COMPLIANCES', ['NA','Fully compliant','HMDA Approval','Fire NOC will be provided', 'No Fire NOC'], ['Available','All available','Yes','Grade A','Not compliant','Near Road']],
    ['floorStrengthPerSqm','F.FLOOR_STRENGTH',['4-5 mt/sqm','5–6 t/sqm','12 tonnes/sq m','4 t/sq m','6 mt/sqm'],['6','5 kg/m2','6-5 t/sqm','4-5','5-6 kg']],
    ['washroom_count','F.WASHROOMS',['02','Male: 0; Female: 0','Female: 1','8M, 8F','24 (each floor 8)','6+4 labor','APCR','None'],['1 Washroom','Available','-2','Common Washroom']],
    ['dockDimension','F.DOCK_DIMENSION',['None','2.5x3 metres','8x10ft'],['8x10','50x102','8x13 metres']],
    [power,'F.POWER',['8','15kva (expandable)','5KVA upto 24KVA','10 HP, expandable'],['8x2','-1 kVA','Available']],
    ['ratePerSqft','F.ASKING_RATE',['GF-80 FF-60','22 Negotiable'],['22/-','26 to 30','22 Negotiable now']],
    ['postalCode','F.POSTAL_CODE',['560001'],['NA','56000','560 001','560001.']],
    ['contactPerson','F.CONTACT_NAME',['Property Owner','Avilable Logistics Park'],['Owner (Broker)','Company Consultants','Agent']]
  ];
  for (const [key, rule, pass, fail] of examples) {
    for (const value of [...pass, ...fail]) {
      const actual = check({ [key]: value }, rule, mode);
      expect([rule, value, actual.verdict]).toEqual([rule, value, pass.includes(value) ? 'GOOD' : 'BAD']);
    }
  }
});
test('a Sale needs a rate but does not use the rent threshold', () => {
  for (const listing_type of ['Sale',' SALE ']) {
    expect(check({ listing_type, ratePerSqft: '800' },'F.ASKING_RATE').case_code).toBe('RATE_SALE');
    for (const value of ['', 'NA', 'Not verified'])
      expect(check({ listing_type, ratePerSqft: value },'F.ASKING_RATE').verdict).toBe('BAD');
  }
});
test('misspelling overrides an otherwise valid value without double assignment', () => {
  const evaluated = result(row(1, { compliances: 'Industrial CLU, Fire Hyderant', [power]: '5 kVA Availble' }));
  for (const field of ['compliances', power]) {
    const candidate = evaluated.candidates.filter(c => c.field_key === field);
    expect(candidate).toHaveLength(1);
    expect(candidate[0].verdict).toBe('BAD');
    expect(candidate[0].findings.map(f => f.rule_id)).toContain('Q.DOMAIN_SPELLING');
  }
});

test.each([['Yes', 'Fire NOC', 'GOOD'], ['No', 'Fire NOC', 'BAD'], ['true', 'Needs to Apply', 'BAD']])(
  'legacy Fire NOC answer %s agrees with the same cross-field checks as the checkbox', (flag, cert, verdict) => {
    const fields = { [noc]: flag, fire_compliance_cert_type: cert };
    expect(check(fields, 'F.FIRE_NOC').verdict).toBe('GOOD');
    const source = row(1, fields);
    const { host } = engine.aiRequest(source, source.as_of_date);
    expect(host.find(c => c.rule_id === 'X.FIRE_NOC_TEXT').verdict).toBe(verdict);
    expect(source.fields[noc]).toBe(flag);
  }
);

test.each([
  'Hydrants installed, sprinklers planned',
  'Sprinklers planned, hydrants installed',
  'Fire hydrants are already installed and sprinklers will be provided',
  'Extinguishers working; smoke detectors under installation',
  'Alarms operational but sprinklers not yet installed'
])('explicit installation plus plans passes both fire checks in either order: %s', text => {
  const source = row(1, { [noc]: true, [safety]: text });
  const { request, host } = engine.aiRequest(source, source.as_of_date);
  expect(request.requested_checks.some(c => c.field_key === safety)).toBe(false);
  expect(host.filter(c => c.field_key === safety).map(c => c.case_code))
    .toEqual(['FIRE_MEASURES_CURRENT', 'NOC_DETAILS_OK']);
});

test.each([
  'Hydrants not installed, sprinklers planned',
  'Hydrants will be installed and sprinklers planned',
  'Hyderants installed, sprinklers planned',
  'Hydrants installed only if requested, sprinklers planned',
  'Hydrants installed, fire hydrant not installed',
  'No hydrants installed, sprinklers planned'
])('negation, conditions and spelling cannot establish installed equipment: %s', text => {
  const source = row(1, { [noc]: true, [safety]: text });
  const { host } = engine.aiRequest(source, source.as_of_date);
  expect(host.filter(c => c.field_key === safety && c.verdict === 'GOOD')).toEqual([]);
});

test.each([
  ['Grade A industrial warehouse', 'BAD'], ['Commercial rent 20', 'BAD'],
  ['Fire truck parking', 'BAD'], ['2 ground level docks, industrial area', 'BAD'],
  ['Industrial CLU, Fire NOC', 'GOOD'], ['KIADB Industrial Land', 'GOOD'],
  ['Fire Advisory', 'GOOD'], ['Hydrants available', 'GOOD'], ['Land conversion', 'GOOD']
])('compliance requires a relevant status or approval: %s', (compliances, verdict) => {
  expect(check({ compliances }, 'F.COMPLIANCES').verdict).toBe(verdict);
});

test.each([
  ['G-4t, F-3t', 'GOOD'], ['GF: 4 tonnes/sq m, FF: 3T', 'GOOD'],
  ['G-4, F-3t', 'BAD'], ['G-4t, F-3kg', 'BAD'], ['G-4t, G-3t', 'BAD'],
  ['G-4t, GF-2t', 'BAD'], ['G-4t, F-0t', 'BAD'], ['G-4t, F--2t', 'BAD'],
  ['G-4t, F-3t,', 'BAD'], ['G-4t, F-3t unknown', 'BAD']
])('every stated floor needs a positive load and explicit unit: %s', (floorStrengthPerSqm, verdict) => {
  expect(check({ floorStrengthPerSqm }, 'F.FLOOR_STRENGTH').verdict).toBe(verdict);
});

test.each([
  [{ builtup_area: '80 sq ft', carpet_area: '1000 sq ft' }, 'X.AREA_ORDER', 'CARPET_GT_BUILTUP'],
  [{ clearHeightFt: '55 feet', centreHeight: '12 metres' }, 'X.HEIGHT_ORDER', 'CENTRE_LT_CLEAR'],
  [{ clearHeightFt: 'unknown', centreHeight: '12 metres' }, 'X.HEIGHT_ORDER', 'HEIGHT_DEPENDENCY'],
  [{ builtup_area: '80 acres', carpet_area: '1000 sq ft' }, 'X.AREA_ORDER', 'AREA_DEPENDENCY']
])('range and order are independent when units can be converted (%#)', (fields, rule, code) => {
  expect(check(fields, rule).case_code).toBe(code);
});

test('whitespace and duplicate image entries cannot count as distinct photos', () => {
  const source = capture({ media: { images: ['a', ' a ', 'b', 'c', ' ', null, 'b'] }, wogVerified: true });
  expect(source.fields.media).toEqual({ imageCount: 3, verified: true });
});

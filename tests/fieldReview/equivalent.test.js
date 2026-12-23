const {equivalent}=require('../../src/fieldReview/equivalent');
test.each([
 ['32','32.0 feet','clearHeightFt'],
 ['24,000 ft','24000 feet','dockApronLengthFt'],
 ['25','25.00','ratePerSqft'],
 ['0091 99999 99999','+919999999999','contactNumber'],
 [['FMCG','PHARMA'],['PHARMA','FMCG'],'suitableFor'],
 [null,'','ownerAltPoc'],
])('formatting-only differences compare equal: %s and %s', (a,b,key)=>expect(equivalent(a,b,key)).toBe(true));
test.each([
 [null,0,'chargeableArea'],
 ['32 feet','32 metres','clearHeightFt'],
 ['50','50 sq ft','builtup_area'],
 [[25000,23000],[23000,25000],'totalSpaceSqft'],
 ['12,5','125','ratePerSqft'],
 ['24.5','25','ratePerSqft'],
])('preserves meaning, floor order and missing versus zero: %s and %s',(a,b,key)=>expect(equivalent(a,b,key)).toBe(false));

test('dock count corrections can remove a leading zero or replace a malformed list', () => {
  expect(equivalent('02', '2', 'numberOfDocks')).toBe(false);
  expect(equivalent('1,002', '1002', 'numberOfDocks')).toBe(false);
  expect(equivalent('2 ', '2', 'numberOfDocks')).toBe(true);
});

test.each([
  ['dockDimension', '8x10', '8 x 10 feet', false],
  ['dockDimension', '8x10 ft', '8 x 10 feet', true],
  ['floorStrengthPerSqm', '4', '4 tonnes/sq m', false],
  ['floorStrengthPerSqm', '4.00 tonnes/sq m', '4 tonnes/sq m', true],
  ['contactNumber', '98765\u00a043210', '+919876543210', false],
  ['contactNumber', '+44 7400123456', '+447400123456', false],
  ['contactNumber', '98765-43210', '+919876543210', false],
  ['contactNumber', '0091 98765 43210', '+919876543210', false],
  ['alt_phone_number', '\ufeff9876543210', '9876543210', false],
  ['contactNumber', '98765 43210', '+919876543210', true]
])('only meaningful changes to %s require a write (%#)', (key, a, b, equal) => {
  expect(equivalent(a, b, key)).toBe(equal);
  expect(equivalent(b, a, key)).toBe(equal);
});

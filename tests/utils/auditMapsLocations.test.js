const { classify, distanceMetres, csvCell } = require('../../scripts/auditMapsLocations');
const row = { googleLocation: 'https://www.google.com/maps?q=0,77', latitude: 0, longitude: 77 };
test('audit distinguishes mismatches, rounding, absent and unresolved pins without treating zero as missing', () => {
    expect(classify(row, { latitude: 0, longitude: 77 }, 1).status).toBe('MATCH');
    expect(classify(row, { latitude: 0.0000001, longitude: 77 }, 1).status).toBe('MATCH');
    expect(classify(row, { latitude: 0.001, longitude: 77 }, 1).status).toBe('MISMATCH');
    expect(classify(row, { error: 'ambiguous' }, 1).status).toBe('UNRESOLVED');
    expect(classify({ ...row, latitude: null }, { latitude: 0, longitude: 77 }, 1).status).toBe('MISSING_COORDINATES');
    expect(classify({ ...row, longitude: 777 }, { latitude: 0, longitude: 77 }, 1).status).toBe('INVALID_COORDINATES');
    expect(distanceMetres(0, 0, 0, 1)).toBeCloseTo(111195.08, 1);
});
test('CSV quoting preserves commas, quotes and numbers and neutralizes text formulas', () => {
    expect(csvCell('Area, "Gate"')).toBe('"Area, ""Gate"""');
    expect(csvCell('=1+1')).toBe('"\'=1+1"');
    expect(csvCell(-12.5)).toBe('"-12.5"');
});

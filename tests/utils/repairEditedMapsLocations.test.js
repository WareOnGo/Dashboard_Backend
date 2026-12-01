const { proposals, unchanged, matchesCorrection } = require('../../scripts/repairEditedMapsLocations');
const edited = { id: '123', recordType: 'WAREHOUSE', latitude: 12, longitude: 77, micromarket: ['Old'],
    googleLocation: 'https://www.google.com/maps?q=13,78', mapsEditEvents: [{ id: 'audit', from: 'old', to: 'https://www.google.com/maps?q=13,78', createdAt: '2026-12-01T00:00:00Z' }] };
const pin = { url: edited.googleLocation, latitude: 13, longitude: 78, method: 'explicit_pin', utility: 'warehouse-enricher/src/lib/googleMaps' };
test('repair plans require a logged URL edit and an unambiguous result from the internal utility', () => {
    const plan = proposals({ records: [edited, { ...edited, id: '124', mapsEditEvents: [] }, { ...edited, id: '125', recordType: 'STAGED' }] }, [pin]);
    expect(plan.map(row => row.id)).toEqual([123]);
    expect(plan[0].before).toMatchObject({ latitude: 12, longitude: 77 });
    expect(plan[0].after).toEqual({ latitude: 13, longitude: 78 });
    expect(proposals({ records: [edited] }, [{ ...pin, method: 'url_@' }])).toEqual([]);
    expect(proposals({ records: [edited] }, [{ ...pin, error: 'unresolved' }])).toEqual([]);
    expect(proposals({ records: [edited] }, [{ ...pin, latitude: 91 }])).toEqual([]);
    expect(proposals({ records: [edited] }, [{ ...pin, latitude: 12, longitude: 77 }])).toEqual([]);
    expect(proposals({ records: [{ ...edited, mapsEditEvents: [{ valuesUnavailable: true }] }] }, [pin])).toEqual([]);
});
test('repair guards reject any changed URL, coordinate or derived tag without blocking unrelated edits', () => {
    const item = proposals({ records: [edited] }, [pin])[0];
    expect(unchanged({ ...edited, address: 'New address' }, item)).toBe(true);
    expect(unchanged(null, item)).toBeFalsy();
    for (const patch of [{ googleLocation: 'new link' }, { latitude: 0 }, { longitude: 0 }, { micromarket: [] }]) {
        expect(unchanged({ ...edited, ...patch }, item)).toBe(false);
    }
});
test('verification accepts float serialization rounding but rejects meaningful coordinate or tag changes', () => {
    const item = { googleLocation: 'same', after: { latitude: 21.320886599999998, longitude: 81.6777954, micromarket: [] } };
    const stored = { googleLocation: 'same', latitude: 21.3208866, longitude: 81.6777954, micromarket: [] };
    expect(matchesCorrection(stored, item)).toBe(true);
    expect(matchesCorrection({ ...stored, latitude: stored.latitude + 1e-7 }, item)).toBe(false);
    expect(matchesCorrection({ ...stored, micromarket: ['changed'] }, item)).toBe(false);
    expect(matchesCorrection({ ...stored, latitude: null }, item)).toBe(false);
});

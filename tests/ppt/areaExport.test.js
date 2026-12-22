const PptGenerationService = require('../../src/services/pptGenerationService');
const { exportedSlides, xmlTableRows } = require('./exportedTables');

const service = new PptGenerationService({});
const longList = [125000, 135000, 145000, 155000, 165000, 175000, 185000, 195000, 205000, 215000, 225000, 235000];
const longText = '1,25,000/ 1,35,000/ 1,45,000/ 1,55,000/ 1,65,000/ 1,75,000'
    + '/ 1,85,000/ 1,95,000/ 2,05,000/ 2,15,000/ 2,25,000/ 2,35,000';
const warehouse = (totalSpaceSqft, i) => ({
    id: 20000 + i, address: 'Plot 12345', city: 'Bhiwandi', ratePerSqft: '1234',
    totalSpaceSqft, otherSpecifications: 'Office 4500 sq. ft.', WarehouseData: {},
});
const details = { clientRequirement: 'Plot 12345, 150,000 sft', mapsLocation: false, pocSlide: false };

test.each([
    ['standard', 'Carpet Area'],
    ['detailed', 'Carpet Area'],
    ['v2', 'Offered Area'],
    ['v3', 'Area details'],
    ['godamwale', 'Offered Area'],
    ['tci', 'Area details'],
])('%s keeps every size in one ordered cell, including lists past the text limit', async (variant, label) => {
    const warehouses = [[20000], [125000, 20000, 12345678], longList, [25000, 25000]].map(warehouse);
    const slides = await exportedSlides(await service.createBuffer(variant, warehouses, {}, details));
    const tables = slides.map(xmlTableRows);
    const sizes = ['20,000', '1,25,000 / 20,000 / 1,23,45,678', longText, '25,000 / 25,000'];
    const expected = sizes.map(size => label === 'Area details'
        ? `Offered area – ${size} sq. ft.` : `${size} sqft`);
    // The compact Standard sidebar would overlap Commercials on line five.
    if (variant === 'standard') expected[2] = `${longList.join(', ')} sqft`;
    expect(tables.flat().filter(row => row[0] === label).map(row => row[1]))
        .toEqual(expected);

    if (variant !== 'detailed' && variant !== 'tci') {
        const index = tables.find(rows => rows[0]?.includes('Offered Area (Sq.ft)'));
        expect(index.slice(1).map(row => row[4])).toEqual(sizes);
        expect(index[1].slice(1, 4)).toEqual(['20000', 'Plot 12345', '1234/-']);
    }
    if (variant === 'standard' || variant === 'detailed') {
        expect(slides[0]).toContain('Plot 12345, 1,50,000 sft');
        expect(tables.flat().some(row => row[1] === 'Office 4,500 sq. ft.')).toBe(true);
    }
});

test('Standard keeps grouping through the last size that fits its sidebar', async () => {
    const warehouses = [longList.slice(0, 11), longList].map(warehouse);
    const slides = await exportedSlides(await service.createBuffer('standard', warehouses, {}, details));
    const rows = slides.flatMap(xmlTableRows).filter(row => row[0] === 'Carpet Area');
    expect(rows.map(row => row[1])).toEqual([
        longText.slice(0, longText.lastIndexOf('/')) + ' sqft',
        longList.join(', ') + ' sqft',
    ]);
});

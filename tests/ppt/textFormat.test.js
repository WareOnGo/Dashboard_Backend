const { formatArea, areaField, formatSqftInText } = require('../../src/ppt/utils/textFormat');

describe('PPT area formatting', () => {
    test('keeps sizes in order and shows the unit only once', () => {
        const sizes = Object.freeze([950, 1000, 20000, 100000, 12345678]);
        expect(areaField(sizes).value)
            .toBe('950/ 1,000/ 20,000/ 1,00,000/ 1,23,45,678 sqft');
    });

    test('accepts single values, existing commas and decimal precision', () => {
        expect(formatArea(1234567)).toBe('12,34,567');
        expect(formatArea(['125,000', '1,25,000', '125000.5000']))
            .toBe('1,25,000 / 1,25,000 / 1,25,000.5000');
    });

    test.each([null, undefined, '', 'NA', 'N/A', []])('uses the template fallback for %j', value => {
        expect(areaField(value, { fallback: 'To be confirmed' }).value)
            .toBe('To be confirmed');
    });

    test('only groups explicit sizes in requirements and specifications', () => {
        const text = 'Bengaluru 560001 - 20000 sq ft, 150,000 SFT, 4000.50ft². Call 9876543210.';
        expect(formatSqftInText(text))
            .toBe('Bengaluru 560001 - 20,000 sq ft, 1,50,000 SFT, 4,000.50ft². Call 9876543210.');
        expect(formatSqftInText('WH 20000, rent 15000/month, 50k sqft'))
            .toBe('WH 20000, rent 15000/month, 50k sqft');
    });

    test('formats both ends when a pair shares its unit', () => {
        expect(formatSqftInText('20000-125000 sqft or 75000 to 150000 square feet'))
            .toBe('20,000-1,25,000 sqft or 75,000 to 1,50,000 square feet');
        expect(formatSqftInText('20000 / 25000 / 125000 sq. ft.')).toBe('20,000 / 25,000 / 1,25,000 sq. ft.');
        expect(formatSqftInText('Office 20000-125000 sqft')).toBe('Office 20,000-1,25,000 sqft');
    });

    test.each(['Bengaluru 560001 – ', 'Bengaluru 560001-', 'Plot 12345 / ', '01/04/2026 – '])(
        'preserves a location, ID or date before the size (%s)', prefix => {
            expect(formatSqftInText(prefix + '20000 sqft')).toBe(prefix + '20,000 sqft');
        },
    );
});

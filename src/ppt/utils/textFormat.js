/**
 * Cleans and title-cases free-text location strings from the database.
 * Collapses newlines/extra whitespace, strips trailing commas, and
 * capitalizes the first letter of each word (preserving existing
 * uppercase, e.g. acronyms like "MIDC").
 * @param {string} text - Raw location text (e.g. warehouse address)
 * @returns {string} Cleaned, title-cased string ('' if input is empty)
 */
function formatLocationText(text) {
    if (!text) return '';
    return text
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/[\s,]+$/, '')
        .replace(/\b\w/g, (c) => c.toUpperCase());
}

/** Shared location label for the index and property slide titles. */
function formatWarehouseLocation(warehouse) {
    return formatLocationText(warehouse.address)
        || formatLocationText([warehouse.city, warehouse.state].filter(Boolean).join(', '))
        || 'N/A';
}

const indianNumber = new Intl.NumberFormat('en-IN');
// Accept ungrouped digits, Western grouping or Indian grouping. Keep a comma
// between separate quantities from being mistaken for a grouping separator.
const areaNumber = /^(\d+|\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})+,\d{3})(\.\d+)?$/;

function formatAreaNumber(text) {
    return text.replace(areaNumber,
        (_, whole, fraction = '') => indianNumber.format(whole.replaceAll(',', '')) + fraction);
}

/** Separate alternative sizes with a slash so commas only group digits. */
function formatArea(totalSpaceSqft, fallback = 'N/A') {
    const sizes = Array.isArray(totalSpaceSqft) ? totalSpaceSqft : [totalSpaceSqft];
    const values = sizes.map(size => String(size ?? '').trim())
        .filter(size => size && !/^n\/?a$/i.test(size))
        .map(formatAreaNumber);
    // Three lakh-sized values fit per line in the narrow Standard sidebar
    // with a trailing space only. Keep the break after each slash so a
    // renderer never has to split a number to wrap a longer list.
    return values.join(values.length > 3 ? '/ ' : ' / ') || fallback;
}

// The existing templates estimate row heights from the original text length.
// Keep that measurement separate from the grouped text written to the slide.
function areaField(sizes, { prefix = '', suffix = ' sqft', fallback = 'N/A' } = {}) {
    const area = formatArea(sizes, '');
    if (!area) return { value: fallback };
    const original = Array.isArray(sizes) ? sizes.join(', ') : sizes;
    return {
        value: `${prefix}${area}${suffix}`,
        layoutValue: `${prefix}${original}${suffix}`,
    };
}

// Only infer a shared unit for a range/list starting a requirement or after
// a clear separator. In "Bengaluru 560001 – 20000 sqft" the PIN is not an area.
const amount = /\d[\d,.]{0,24}/g;
const listStart = /^|[:(]\s*|\s[-–—]\s+|\b(?:or|and|area|size|office|available|required)\s+/;
const precedingSize = /\d[\d,]{3,15}(?:\.\d+)?\s*(?:[-–—/]|to)\s*/;
const sqftUnit = /sft\b|(?:sq\.?|square)\s*(?:ft|feet|foot)\b|ft²/;
const sqftInText = new RegExp(
    String.raw`(?:(?:${listStart.source})(?:${precedingSize.source})+)?\b${amount.source}(?=\s*(?:${sqftUnit.source}))`, 'gim',
);

function formatSqftInText(text) {
    if (typeof text !== 'string') return text;
    return text.replace(sqftInText, size => size.replace(amount, formatAreaNumber));
}

module.exports = { formatLocationText, formatWarehouseLocation, formatArea, areaField, formatSqftInText };

/**
 * The property field set the TCI deck introduced, in a render-neutral form.
 *
 * Extracted so "the TCI columns" has one definition rather than one per deck:
 * the v3 deck renders the same fields in WareOnGo's own styling, and a fix to
 * how a value is derived — the eaves-height unit stripping, the CLU wording, the
 * fire-safety concatenation — lands in both.
 *
 * Values are plain strings. A row that should link carries `url`, and each deck
 * styles the link itself, since the hyperlink colour is part of its theme rather
 * than part of the data.
 *
 * @typedef {Object} PropertyRow
 * @property {'header'|'subheader'|'field'} kind
 * @property {string} label
 * @property {string} [value]
 * @property {string} [layoutValue] - original text for row height calculations
 * @property {string} [url]  - present when the value should be a hyperlink
 */

const { areaField } = require('../utils/textFormat');
const { formatHandover } = require('../utils/handover');

// Treat empty strings and the literal placeholders "NA" / "N/A" as null — they
// show up across the data set as stand-ins for "no value" and shouldn't override
// a row's default text.
const NA_RE = /^\s*(na|n\/a)\s*$/i;
const asValue = (v) => {
    if (v == null) return null;
    if (typeof v !== 'string') return v;
    const trimmed = v.trim();
    if (!trimmed || NA_RE.test(trimmed)) return null;
    return trimmed;
};

/**
 * Build the field list for one property.
 *
 * @param {Object} warehouse
 * @param {Object} [flags]
 * @param {boolean} [flags.commercials]  - false withholds the rent
 * @param {boolean} [flags.mapsLocation] - false withholds the coordinates
 * @param {Date} [now] - Reference date captured when the export starts
 * @param {Object} [fallbacks] - Deck-specific missing-value wording
 * @returns {PropertyRow[]}
 */
function propertyFields(warehouse, flags = {}, now = new Date(), fallbacks = {}) {
    const showCommercials = flags.commercials !== false;
    const showMapsLocation = flags.mapsLocation !== false;

    const projectName = warehouse.projectName
        || warehouse.address
        || [warehouse.city, warehouse.state].filter(Boolean).join(', ')
        || `Property ${warehouse.id}`;

    const wd = warehouse.WarehouseData || {};
    const lat = wd.latitude;
    const lng = wd.longitude;
    const hasCoords = typeof lat === 'number' && typeof lng === 'number';
    const mapsUrl = warehouse.googleLocation
        || (hasCoords ? `https://www.google.com/maps/search/?api=1&query=${lat},${lng}` : null);
    const coordsText = hasCoords ? `${lat}, ${lng}`
        : (fallbacks.coordinates ?? (warehouse.googleLocation ? 'See link' : 'Available on demand'));

    // The dashboard's Offered Area and the index both use totalSpaceSqft.
    // offeredSpaceSqft is a legacy column and can contain stale values.
    const area = areaField(warehouse.totalSpaceSqft, {
        prefix: 'Offered area – ', suffix: ' sq. ft.', fallback: fallbacks.area,
    });

    // Fire safety: concatenate measures with NOC status. "NA"/"N/A"/blank
    // measures are treated as null so we only show the NOC half when the
    // measures string is a placeholder.
    const fireMeasures = asValue(wd.fireSafetyMeasures);
    const fireNocLabel = wd.fireNocAvailable == null
        ? (fallbacks.fireNoc ?? 'NOC status not available')
        : `NOC ${wd.fireNocAvailable ? 'Available' : 'Not available'}`;
    const fireSafetyValue = [fireMeasures, fireNocLabel].filter(Boolean).join(', ');

    // Power: prefer the numeric KVA field; fall back to "Available" per PM
    // direction since this column isn't reliably backfilled yet.
    const powerKva = asValue(wd.powerKva);
    const electricalValue = powerKva
        ? (/^\d+(?:\.\d+)?$/.test(String(powerKva)) ? `${powerKva} KVA` : String(powerKva))
        : 'Available';

    // Blank/Other land types use the deck's CLU fallback; anything else shows
    // as "<landType> CLU".
    const landTypeStr = asValue(wd.landType);
    const isUnverifiedCLU = !landTypeStr || /^others?$/i.test(landTypeStr);
    const cluValue = isUnverifiedCLU ? (fallbacks.land ?? 'Unverified CLU')
        : /\bCLU$/i.test(landTypeStr) ? landTypeStr : `${landTypeStr} CLU`;

    // Some rows already carry the unit ("10 ft", "10ft", "10 FT.") — strip any
    // trailing ft/feet token before re-appending so we don't end up with "10 ft ft".
    const eaves = (() => {
        const v = asValue(warehouse.clearHeightFt);
        if (!v) return fallbacks.eaves ?? 'N/A';
        const text = String(v).trim();
        if (/\s*(ft|feet)\.?\s*$/i.test(text)) return `${text.replace(/\s*(ft|feet)\.?\s*$/i, '').trim()} ft`;
        return /^\d+(?:\.\d+)?$/.test(text) ? `${text} ft` : text;
    })();

    const rental = showCommercials
        ? (asValue(warehouse.ratePerSqft) ? `${asValue(warehouse.ratePerSqft)} + GST` : (fallbacks.rental ?? 'On request'))
        : (fallbacks.rental ?? 'Available on Demand');

    const coords = showMapsLocation ? coordsText : (fallbacks.coordinates ?? 'Available on Demand');

    return [
        { kind: 'header', label: 'Project name', value: projectName },
        { kind: 'subheader', label: 'Building Structural Details' },
        { kind: 'field', label: 'Type of Option', value: asValue(warehouse.warehouseType) || 'N/A' },
        { kind: 'field', label: 'Google Coordinates', value: coords, url: (showMapsLocation && mapsUrl) || undefined },
        { kind: 'field', label: 'Status of Land', value: cluValue },
        { kind: 'field', label: 'Area details', ...area },
        { kind: 'field', label: 'Rental per sq. ft.', value: rental },
        { kind: 'field', label: 'Eaves Height', value: eaves },
        { kind: 'field', label: 'Type Of Flooring', value: asValue(warehouse.flooringType) || (fallbacks.flooring ?? 'Unverified') },
        { kind: 'field', label: 'Floor Load Capacity', value: asValue(warehouse.floorStrengthPerSqm) || (fallbacks.floorLoad ?? 'Unverified') },
        { kind: 'field', label: 'No. of docks', value: asValue(warehouse.numberOfDocks) ? `${asValue(warehouse.numberOfDocks)} Nos` : (fallbacks.docks ?? 'N/A') },
        // TCI retains its temporary defaults; V3 supplies its own wording.
        { kind: 'field', label: 'Canopy details', value: asValue(warehouse.canopyType) || (fallbacks.canopy ?? 'Running Canopy') },
        { kind: 'field', label: 'Ventilation details', value: asValue(warehouse.ventilationType) || (fallbacks.ventilation ?? 'Turbo vent') },
        { kind: 'field', label: 'Insulation details', value: asValue(warehouse.insulationType) || 'Not available' },
        { kind: 'field', label: 'Electrical workload', value: electricalValue },
        { kind: 'field', label: 'Toilets', value: 'Available' },
        { kind: 'field', label: 'Building Stability Certificate', value: 'Available' },
        { kind: 'field', label: 'Fire safety details', value: fireSafetyValue || 'N/A' },
        // Use the same handover date/lead time and fallback as the index.
        { kind: 'field', label: 'Handover timeline', value: formatHandover(warehouse, now, fallbacks.handover) },
    ];
}

module.exports = { propertyFields, asValue };

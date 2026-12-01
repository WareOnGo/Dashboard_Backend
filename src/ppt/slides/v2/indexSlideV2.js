const { COLORS, FONT } = require('./themeV2');
const { addFooter, addTopRightLogo } = require('./chromeV2');
const { formatLocationText } = require('../../utils/textFormat');
const { formatHandover } = require('../../utils/handover');
const { asValue } = require('../propertyFields');

function generateIndexSlideV2(pptx, warehouses, flags = {}, fallbacks = {}) {
    // Same contract as generateDetailedSlideV2: flags default to true (show real
    // data), and `commercials: false` redacts the rent to "Available on Demand".
    // The index slide lists every warehouse's rent, so it has to honour this too
    // — redacting only the per-property slides left the whole rate table on the
    // page immediately after the title.
    const showCommercials = flags.commercials !== false;
    const slide = pptx.addSlide();
    slide.background = { color: COLORS.bg };

    slide.addText('INDEX', {
        x: 0.5, y: 0.395, w: 9.0, h: 0.6,
        fontFace: FONT, fontSize: 21, bold: true, color: COLORS.navy, align: 'center',
    });

    const headerCellOpts = {
        bold: true, color: COLORS.bg, fill: { color: COLORS.navy },
        fontFace: FONT, fontSize: 8, align: 'center', valign: 'middle',
    };
    const headers = ['S.No', 'WH ID', 'Location', 'Quoted Monthly Rental (INR/Sq.ft)', 'Offered Area (Sq.ft)', 'Handover']
        .map((text) => ({ text, options: headerCellOpts }));

    const bodyCellBase = { fontFace: FONT, fontSize: 8, color: COLORS.navy, valign: 'middle', align: 'center' };

    const rows = warehouses.map((w, i) => {
        const location = formatLocationText(w.address) || formatLocationText([w.city, w.state].filter(Boolean).join(', ')) || 'N/A';
        const area = Array.isArray(w.totalSpaceSqft) ? w.totalSpaceSqft.join(', ') : (w.totalSpaceSqft || 'N/A');
        // V3 opts into its fallback wording, including legacy blank/NA values.
        const displayedArea = fallbacks.area ? (asValue(area) ?? fallbacks.area) : area;
        const rate = fallbacks.rental ? asValue(w.ratePerSqft) : w.ratePerSqft;
        return [
            { text: String(i + 1), options: bodyCellBase },
            { text: String(w.id), options: bodyCellBase },
            { text: location, options: bodyCellBase },
            {
                text: showCommercials
                    ? (rate != null ? `${rate}/-` : (fallbacks.rental ?? 'On request'))
                    : (fallbacks.rental ?? 'Available on Demand'),
                options: bodyCellBase,
            },
            { text: String(displayedArea), options: bodyCellBase },
            { text: formatHandover(w, pptx.handoverReferenceDate, fallbacks.handover), options: bodyCellBase },
        ];
    });

    slide.addTable([headers, ...rows], {
        x: 0.5, y: 1.135, w: 9.0,
        colW: [0.6, 0.8, 2.7, 2.0, 1.4, 1.5],
        rowH: 0.4,
        border: { type: 'solid', pt: 0.5, color: COLORS.divider },
        fill: { color: COLORS.bg },
    });

    addTopRightLogo(slide);
    addFooter(slide);
}

module.exports = { generateIndexSlideV2 };

// Missing-value wording from "PPT V3 Fallbacks", dated 1 December 2026.
// Passed explicitly so the shared TCI fields and V2 index keep their defaults.
const FALLBACKS_V3 = Object.freeze({
    coordinates: 'Available on demand',
    land: 'CLU to be confirmed',
    area: 'To be confirmed',
    rental: 'Available on demand',
    eaves: 'To be confirmed',
    flooring: 'To be confirmed',
    floorLoad: 'To be confirmed',
    docks: 'To be confirmed',
    plinth: 'To be confirmed',
    canopy: 'To be confirmed',
    ventilation: 'To be confirmed',
    toilets: 'To be confirmed',
    fireNoc: 'NOC status to be confirmed',
    handover: 'To be confirmed',
});

module.exports = { FALLBACKS_V3 };

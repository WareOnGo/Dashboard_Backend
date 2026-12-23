// Evaluate private inputs before a snapshot leaves the read transaction. Only
// the validation result, presence or photo count is retained, never the raw data.
const { invisible, validContactList } = require('../utils/warehouseContact');
const { alternateWashrooms } = require('./answers');
const { blank, scalar, measured } = require('./normalization');

// Users sometimes paste a contact or a shared file link into an equipment
// description. Project the same text for model input and evidence validation.
const embeddedPhone = /\+?\p{Nd}(?:[\s\p{Cf}\p{Pd}()./]*\p{Nd}){6,}/gu;
// Include protocol-relative CDN links and pasted host/path forms. Bound the
// hostname scan so long free-text answers stay cheap to process.
const embeddedLink = /(?:(?:https?:)?\/\/|www\.|\b[a-z\d][a-z\d.-]{0,251}\.[a-z]{2,24}(?=[:/]))[^\s<>"']+/gi;
function modelValue(value) {
  if (typeof value !== 'string') return value;
  return value
    .replace(embeddedLink, '[link removed]')
    .replace(embeddedPhone, '[phone removed]');
}
function privateCode(key, value) {
  if (key === 'ownerAltPoc') {
    if (typeof value !== 'string') return 'ALT_NAME_INVALID';
    if (value.search(embeddedPhone) !== -1 || /^\s*\d+\s*$/.test(value)) return 'ALT_CONTAINS_PHONE';
    if (/^(?:n\/?a|none|no|-|yes|available|not verified|apcr|as per requirement)$/i.test(value.trim())
        || !/\p{L}/u.test(value)) return 'ALT_NAME_INVALID';
    return 'ALT_NAME_OK';
  }
  return validContactList(value, key === 'alt_phone_number')
    ? 'PHONE_VALID' : 'PHONE_INVALID';
}
function photoCount(media) {
  if (Array.isArray(media?.images))
    return new Set(media.images.filter(url => typeof url === 'string' && url.trim()).map(url => url.trim())).size;
  return Number.isSafeInteger(media?.imageCount) && media.imageCount >= 0 ? media.imageCount : 0;
}
function localProjection(key, warehouse) {
  if (key === 'media') return {
    imageCount: photoCount({ images: warehouse.media?.images }),
    verified: warehouse.wogVerified === true
  };
  const value = warehouse[key];
  if (blank(value)) return null;
  if (key === 'googleLocation') return /^(?:na|n\/a|none|no|-|yes|available|not verified|apcr|as per requirement)$/i.test(value.trim()) ? null : 'Provided';
  return { validation: privateCode(key, value) };
}

// State prefixes from the warehouse SOP export. A shared prefix can match
// multiple states. An unmapped state cannot establish a mismatch.
const prefixes = {
  'delhi': ['11'],
  'haryana': ['12', '13'],
  'punjab': ['14', '15', '16'],
  'chandigarh': ['16'],
  'himachal pradesh': ['17'],
  'jammu and kashmir': ['18', '19'],
  'ladakh': ['19'],
  'uttar pradesh': ['20', '21', '22', '23', '24', '25', '26', '27', '28'],
  'uttarakhand': ['24', '26'],
  'rajasthan': ['30', '31', '32', '33', '34'],
  'gujarat': ['36', '37', '38', '39'],
  'maharashtra': ['40', '41', '42', '43', '44'],
  'goa': ['40'],
  'madhya pradesh': ['45', '46', '47', '48'],
  'chhattisgarh': ['49'],
  'telangana': ['50'],
  'andhra pradesh': ['51', '52', '53'],
  'karnataka': ['56', '57', '58', '59'],
  'tamil nadu': ['60', '61', '62', '63', '64', '65', '66'],
  'puducherry': ['60'],
  'kerala': ['67', '68', '69'],
  'west bengal': ['70', '71', '72', '73', '74'],
  'odisha': ['75', '76', '77'],
  'assam': ['78'],
  'bihar': ['80', '81', '82', '84', '85'],
  'jharkhand': ['81', '82', '83']
};
function pinCase({ state, postalCode }) {
  if (!/^[1-9]\d{5}$/.test(String(postalCode ?? '').trim())) return 'PIN_SKIP';
  const region = String(state ?? '').toLowerCase().trim().replace(/\s+/g, ' ').replace(/ & /g, ' and ');
  const allowed = Object.hasOwn(prefixes, region) && prefixes[region];
  if (!allowed) return 'PIN_REFERENCE_MISSING';
  return allowed.includes(String(postalCode).trim().slice(0, 2)) ? 'PIN_STATE_OK' : 'PIN_STATE_CONFLICT';
}
function washroomCase(text) {
  if (/^(?:(?:male|female):\s*\d+|male:\s*\d+\s*;\s*female:\s*\d+|female:\s*\d+\s*;\s*male:\s*\d+)$/i.test(text))
    return 'WASHROOM_CANONICAL';
  if (alternateWashrooms(text)) return 'WASHROOM_LEGACY';
  return /^-\d/.test(text) ? 'WASHROOM_NEGATIVE' : 'WASHROOM_INVALID';
}
function complianceCase(text) {
  if (/^(?:n\/?a|none|no|nil|not available|as per (?:client )?requirements?|apcr|fully compliant|compliant|all (?:approved|approvals(?: held)?|compliances?)|approved|pending|yet to apply|needs? to apply)$/i.test(text)
    || /\b(?:clu|land (?:use|conversion)|(?:industrial|commercial|agricultural|residential) land|fire (?:advisory|clearance|safety certificate|certificate|approval)|noc|approvals?|licen[cs]es?|khata|kiadb|sprinklers?|hydrants?|occupancy certificate|oc|plan sanctioned)\b/i.test(text)) return 'COMPLIANCES_OK';
  return 'COMPLIANCES_INVALID';
}
function floorLoads(text) {
  if (typeof text !== 'string' || !text.includes(',')) return false;
  const seen = new Set();
  return text.split(',').every(part => {
    const entry = /^\s*(g|gf|f|ff|sf|tf|\d+f)\s*[-:]\s*(.+)$/i.exec(part);
    if (!entry) return false;
    const floor = entry[1].toLowerCase().replace(/^([gf])f$/, '$1');
    if (seen.has(floor)) return false;
    seen.add(floor);
    const { values, unit } = measured(entry[2], 'floorStrengthPerSqm');
    return unit === 'tonnes/sq m' && values?.[0].gt(0);
  });
}
function loadRange(text) {
  const range = /^(\d+(?:\.\d+)?|\.\d+)\s*[-–]\s*(\d+(?:\.\d+)?|\.\d+)\s*(?:t|mt|tons?|tonnes?)(?:\s*(?:\/|per)\s*(?:sq\.?\s*m\.?|m[²2]))?$/i.exec(text);
  return range && scalar(range[1]).gt(0) && scalar(range[2]).gte(range[1]);
}
module.exports = { localProjection, privateCode, photoCount, pinCase, washroomCase, complianceCase, loadRange, floorLoads, invisible, modelValue };

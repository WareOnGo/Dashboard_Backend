const { policy } = require('./policy');

// Keep address and contact data local. Check identifying details before the
// locality exception so a short address cannot hide a link or named private site.
function addressCase(value) {
  if (typeof value !== 'string') return 'ADDRESS_JUNK';
  const text = value
    .normalize('NFKC')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .trim();
  if (text.length < 4 || !/\p{L}/u.test(text) || /^type\s*:/i.test(text)) return 'ADDRESS_JUNK';
  const link =
    /(?:https?:\/\/|www\.|maps\.app\.|goo\.gl\/|maps\.google\.|google\.[a-z.]+\/maps|share\.google\/|g\.co\/|plus\.codes\/)/i;
  const plusCode = /\b[2-9CFGHJMPQRVWX]{4,8}\+[2-9CFGHJMPQRVWX]{2,}\b/i;
  const site =
    /\b(?:gala|khata)(?=\b|\d|no\.?\s*\d)|\b(?:h|shed|unit|building|godown|site|house|flat)\.?\s*nos?(?=\b|\d)|\b(?:house|flat|unit|shed|site|building)\s*[#:-]?\s*\d/i;
  const organization =
    /\b(?:pvt|ltd|llp|private limited|p\.\s*v\.\s*t|l\.\s*t\.\s*d|logistics?|warehous(?:e|es|ing)|logipark|enterprises?|business hub|infra park|textile park|complex|supply chain)\b/i;
  const landmark = /\b(?:near|opp|opposite|besides?|behind|next to|adjacent|nr)\b/i;
  if ([link, plusCode, site, organization, landmark].some((pattern) => pattern.test(text)))
    return 'ADDRESS_LEAK';
  if (/\b(?:plot|survey|door|sy\.?\s*no)\s*(?:no\.?|number|#)?\s*[:.-]?\s*\d/i.test(text)) return 'ADDRESS_COMPLETE';
  const industrial =
    /\b(?:kiadb|industrial|sipcot|gidc|midc|riico|apiic|tsiic|sez|aerospace|hardware park|apparel park|it park|tech park)\b/i;
  if (!text.includes(',') && !industrial.test(text) && text.split(/\s+/).length > 3) return 'ADDRESS_PARTS';
  return 'ADDRESS_COMPLETE';
}

const { dictionary, domain_terms: terms } = policy['Q.DOMAIN_SPELLING'].parameters;
const tokens = Object.keys(dictionary).map((s) => s.replace(/[.*+?^$()|[\]{}\\]/g, '\\$&'));
const exact = new RegExp('\\b(?:' + tokens.join('|') + ')\\b', 'i');
// Generate a bounded set once, rather than fuzzy matching against every
// word on every submission. Never classify a valid singular/plural as a typo.
const variants = new Set();
for (const word of terms) {
  for (let i = 0; i < word.length; i++) {
    const left = word.slice(0, i),
      right = word.slice(i + 1);
    variants.add(left + right);
    variants.add(left + word[i] + word[i] + right);
    if (right) variants.add(left + right[0] + word[i] + right.slice(1));
  }
}
for (const word of [...terms, 'lading', 'packing']) variants.delete(word);
const names = new Set(['contactPerson', 'address', 'city', 'state', 'zone', 'nearest_transport']);
function hasTypo(key, value) {
  if (typeof value !== 'string') return false;
  const text = value.normalize('NFKC').replace(/\s+/g, ' ');
  if (exact.test(text) || /\d\s*acers?\b/i.test(text)) return true;
  if (names.has(key)) return false;
  return (text.toLowerCase().match(/[a-z]+/g) || []).some((word) => variants.has(word));
}

module.exports = { addressCase, hasTypo };

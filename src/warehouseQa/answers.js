// Interpret existing warehouse answers for SOP checks without modifying form validation.
const featureAbsent = text => /^(?:n\/?a|none|no|not available)$/i.test(text.trim());
const onRequest = text => /^(?:apcr|as\s+per\s+(?:client\s+)?requirements?)$/i.test(text.trim());
const dockReviewLimit = 50;

// One whole count, an ordered range or a pair of counts, optionally
// qualified by future provision. Never parse just the first number.
function dockCountCase(value) {
    if (typeof value !== 'string' && typeof value !== 'number') return 'DOCK_FORMAT';
    const text = String(value).trim().replace(/\s+/g, ' ');
    if (featureAbsent(text)) return 'DOCK_OK';
    if (/^-?\d*\.\d+$|^-\d+$/.test(text)) return 'DOCK_NEGATIVE';
    const match = /^(\d+)(?:\s*([-–+,])\s*(\d+))?/.exec(text);
    let suffix = text.slice(match?.[0].length || 0).trim();
    if (suffix.startsWith('(') && suffix.endsWith(')')) suffix = suffix.slice(1, -1).trim();
    const expansion = /^(?:expandable|extendable|can be extended|can be expanded)(?: by (\d+)(?: or (\d+))?(?: apcr)?)?$/i.exec(suffix);
    const future = expansion || onRequest(suffix);
    if (!future && (!match || match[0] !== text)) return 'DOCK_FORMAT';
    if (!match) return /[0-9]/.test(text) ? 'DOCK_FORMAT' : 'DOCK_FUTURE';
    const [, first, separator, second] = match;
    const a = Number(first), b = Number(second || 0);
    const range = separator === '-' || separator === '–';
    if (range && a > b) return 'DOCK_REVERSED';
    const total = range ? b : a + b;
    const maximum = total + Math.max(Number(expansion?.[1] || 0), Number(expansion?.[2] || 0));
    if (!Number.isSafeInteger(maximum)) return 'DOCK_NEGATIVE';
    if (maximum > dockReviewLimit) return 'DOCK_LARGE';
    return future ? 'DOCK_FUTURE' : 'DOCK_OK';
}

// A status belongs to its own certificate. Leave ambiguous or competing
// descriptions for semantic review instead of inferring current possession.
function fireCertificateState(value) {
    const text = String(value ?? '').normalize('NFKC').toLowerCase()
        .replace(/\b(?:fire[\s-]*)?n\.?\s*o\.?\s*c\b\.?/g, 'noc').replace(/\s+/g, ' ').replace(/[.\s]+$/, '').trim();
    if (!text || featureAbsent(text)) return null;
    // A comma can introduce the NOC's own status, e.g. "Fire NOC, not issued".
    const clauses = text.replace(/\bnoc\s*[,;]\s*(?=(?:not|yet|pending|needs?|will|can|to be|applied|expired)\b)/g, 'noc ').split(/\s*(?:[;,&]|\band\b|\bbut\b)\s*/);
    const named = clauses.filter(clause => /\bnoc\b/.test(clause));
    const states = new Set();
    for (const clause of named.length ? named : [text]) {
        if (/\b(?:advisory|form b)\b/.test(clause)) return null;
        const status = clause.replace(/\bnoc\b/, '').replace(/[:()–-]/g, ' ').replace(/\s+/g, ' ').trim();
        if (named.length && /^(?:(?:is |has been )?(?:already |currently )?(?:held|available|obtained|received|issued|approved|valid|in place))?$/.test(status)) {
            states.add('held');
        } else if (/^(?:(?:is |has |has been )?(?:no(?: valid)?|none|n\/?a|not (?:yet )?(?:held|available|obtained|received|issued|applied for|approved|required)|pending|applied(?: for)?|(?:needs?|yet) to apply(?: for)?|will apply(?: for)?|(?:will|shall|can) be provided|to be (?:provided|applied for)|under process|on request|expired)|(?:apcr|as per (?:client )?requirements?))$/.test(status)) {
            states.add('absent');
        } else return null;
    }
    return states.size === 1 ? [...states][0] : null;
}

// Older records may state a total or an arrangement instead of a split.
function alternateWashrooms(text) {
    return /^(?:\d+|\d+\s*m\s*(?:&|,)\s*\d+\s*f|\d+(?:\s*\+\s*\d+)+(?:\s+labou?r)?|n\/?a|none|no)$/i.test(text)
        || onRequest(text)
        || /^(?:\d+\s+(?:on |per )?(?:each )?floor|(?:each |per )floor\s*[:=-]?\s*\d+(?: washrooms?(?: for men and women)?)?|\d+\s*\(each floor \d+\)|(?:g[f]?|[fst]f|\d+f)\s*[-:=]\s*\d+(?:\s*[,;]\s*(?:g[f]?|[fst]f|\d+f)\s*[-:=]\s*\d+)*)$/i.test(text);
}

module.exports = { featureAbsent, onRequest, dockCountCase, fireCertificateState, alternateWashrooms };

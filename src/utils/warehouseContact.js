const { parsePhoneNumberFromString } = require('libphonenumber-js/max');

const invisible = /[\p{Cf}\u00a0\u202f]/u;
function validPhone(text, alternate) {
  const value = text.trim();
  if (!value || invisible.test(text) || /[\t\r\n]/.test(text)) return false;
  const indian = !value.startsWith('+') || value.startsWith('+91');
  const validFormat = indian
    ? /^(?:\+91)?0?\d{10}$/.test(value.replace(/ /g, ''))
    : /^\+[1-9]\d{6,14}$/.test(value);
  if (!validFormat) return false;
  const number = parsePhoneNumberFromString(value, { defaultCountry: 'IN', extract: false });
  if (!number?.isValid() || /^(\d)\1+$/.test(number.nationalNumber)) return false;
  return alternate || ['MOBILE', 'FIXED_LINE_OR_MOBILE'].includes(number.getType());
}
function validContactList(value, alternate = false) {
  return typeof value === 'string' && value.split(',').every(part => validPhone(part, alternate));
}
module.exports = { invisible, validContactList };

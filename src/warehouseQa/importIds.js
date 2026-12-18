const { Readable } = require('node:stream');
const { fail } = require('./common');
const MAX_IDS = 10000;
function parseIds(text) {
  const tokens = String(text).trim().split(/[\s,]+/).filter(Boolean);
  if (!tokens.length || tokens.some(s => !/^\d+$/.test(s) || Number(s) < 1 || Number(s) > 2147483647))
    fail(400, 'QA_INVALID_IDS', 'Use positive warehouse IDs separated by commas, spaces or new lines.');
  const ids = [...new Set(tokens.map(Number))];
  if (ids.length > MAX_IDS) fail(413, 'QA_TOO_MANY_IDS', 'Use up to 10,000 warehouse IDs.');
  return ids;
}
// Bound expanded XML before the spreadsheet parser allocates it. ZIP64 and
// encrypted/oversized workbooks are unnecessary for an ID list.
function checkZip(buffer) {
  let end = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 65557); i--)
    if (buffer.readUInt32LE(i) === 0x06054b50) { end = i; break; }
  if (end < 0) throw new Error('Invalid workbook');
  const entries = buffer.readUInt16LE(end + 10);
  let pos = buffer.readUInt32LE(end + 16), size = 0;
  if (entries > 1000) throw new Error('Workbook has too many entries');
  for (let i = 0; i < entries; i++) {
    if (pos + 46 > end || buffer.readUInt32LE(pos) !== 0x02014b50 || (buffer.readUInt16LE(pos + 8) & 1)) throw new Error('Invalid workbook');
    size += buffer.readUInt32LE(pos + 24);
    if (size > 20 * 1024 * 1024) throw new Error('Expanded workbook is too large');
    pos += 46 + buffer.readUInt16LE(pos + 28) + buffer.readUInt16LE(pos + 30) + buffer.readUInt16LE(pos + 32);
  }
}
async function importIds({ filename, content }) {
  try {
    const buffer = Buffer.from(content, 'base64');
    if (!buffer.length || buffer.length > 2 * 1024 * 1024) throw new Error('Use a file up to 2 MB');
    const ExcelJS = require('exceljs');
    const workbook = new ExcelJS.Workbook();
    // ExcelJS normally coerces strings such as 1e2 or 0x10 to numbers before
    // validation. Keep CSV identifiers literal, just like pasted IDs.
    if (/\.csv$/i.test(filename)) await workbook.csv.read(Readable.from(buffer), { map: value => value });
    else if (/\.xlsx$/i.test(filename)) { checkZip(buffer); await workbook.xlsx.load(buffer); }
    else throw new Error('Use CSV or Excel (.xlsx)');
    const sheet = workbook.worksheets[0];
    if (!sheet || sheet.rowCount > MAX_IDS + 1) throw new Error('Use up to 10,000 rows');
    const columns = [];
    sheet.getRow(1).eachCell((cell, number) => {
      if (['warehouseid', 'whid', 'id'].includes(String(cell.value).toLowerCase().replace(/[\s_-]/g, ''))) columns.push(number);
    });
    if (columns.length !== 1) throw new Error('Include exactly one Warehouse ID column in the first row');
    const ids = [];
    sheet.eachRow((row, number) => {
      if (number === 1) return;
      const value = row.getCell(columns[0]).value;
      if (value == null || value === '') return;
      if (!['string', 'number'].includes(typeof value) || !/^\d+$/.test(String(value).trim())) throw new Error('Warehouse IDs must be whole numbers; formulas are not supported');
      ids.push(String(value).trim());
    });
    return parseIds(ids.join(','));
  } catch (error) {
    if (error.code?.startsWith('QA_')) throw error;
    fail(400, 'QA_INVALID_FILE', 'Could not read warehouse IDs. Use CSV or .xlsx (up to 2 MB) with one Warehouse ID column and positive whole-number IDs.');
  }
}
module.exports = { parseIds, importIds, MAX_IDS };

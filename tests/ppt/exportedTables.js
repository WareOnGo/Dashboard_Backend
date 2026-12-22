const JSZip = require('jszip');

// Read actual table cells, in slide order, including values split into text runs.
const xmlTableRows = (xml) => [...xml.matchAll(/<a:tr\b[^>]*>([\s\S]*?)<\/a:tr>/g)]
    .map((row) => [...row[1].matchAll(/<a:tc\b[^>]*>([\s\S]*?)<\/a:tc>/g)]
        .map((cell) => [...cell[1].matchAll(/<a:t>([\s\S]*?)<\/a:t>/g)]
            .map((text) => text[1]).join('')));

async function exportedSlides(buffer) {
    const zip = await JSZip.loadAsync(buffer);
    return Promise.all(zip.file(/^ppt\/slides\/slide\d+\.xml$/)
        .sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }))
        .map(file => file.async('string')));
}

async function exportedTables(buffer) {
    return (await exportedSlides(buffer)).map(xmlTableRows);
}

module.exports = { exportedSlides, exportedTables, xmlTableRows };

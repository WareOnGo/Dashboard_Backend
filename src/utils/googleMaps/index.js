// src/utils/googleMaps/index.js

const { warmUpSession } = require('./session');
const {
  extractCoordinatesFromUrl,
  extractCoordsFromString,
  resolveViaCid,
} = require('./extractor');

/**
 * Geocode a single Google Maps URL to coordinates.
 *
 * Uses the same strict resolver, cache and request throttle as update/preview.
 * Returns nulls on failure so new submissions remain best-effort.
 *
 * @param {string} url - any Google Maps URL (full, share, or shortened)
 * @returns {Promise<{lat: number|null, lng: number|null}>}
 */
async function geocodeUrl(url) {
  try {
    const { latitude: lat, longitude: lng } = await require('./resolvePin').resolvePin(url);
    return { lat, lng };
  } catch {
    // Creation remains best-effort, using the same strict, throttled resolver.
    return { lat: null, lng: null };
  }
}

module.exports = {
  geocodeUrl,
  warmUpSession,
  extractCoordinatesFromUrl,
  extractCoordsFromString,
  resolveViaCid,
};

const { resolvePin } = require('./resolvePin');

// Run before acquiring write locks. The caller saves this patch atomically and
// guards the original URL/coordinates so an in-flight lookup cannot overwrite
// another editor's location change. Unchanged legacy links are left alone.
async function refreshCoordinates(original, patch, { staged = false } = {}) {
    if (!Object.hasOwn(patch, 'googleLocation')) return false;
    const url = typeof patch.googleLocation === 'string' ? patch.googleLocation.trim() : '';
    if (url === (original?.googleLocation || '').trim()) return false;
    const { latitude, longitude } = await resolvePin(url);
    patch.googleLocation = url;
    if (staged) Object.assign(patch, { latitude, longitude });
    else patch.warehouseData = { ...patch.warehouseData, latitude, longitude };
    return true;
}

module.exports = { refreshCoordinates };

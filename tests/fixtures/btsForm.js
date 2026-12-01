// Explicit product matrix: keep independent of the implementation's allowlist.
const btsOptionalPaths = ['ratePerSqft', 'compliances', 'clearHeightFt', 'plinthHeightFt', 'numberOfDocks',
    'canopyType', 'flooringType', 'floorStrengthPerSqm', 'ventilationType', 'warehouseData.powerKva',
    'washroom_count', 'warehouseData.fireNocAvailable', 'warehouseData.fireSafetyMeasures'];
const btsRequiredPaths = ['listing_type', 'contactPerson', 'contactNumber', 'uploadedBy', 'address', 'state', 'city',
    'googleLocation', 'warehouseData.landType', 'warehouseType', 'totalSpaceSqft', 'land_parcel_size'];
const btsForm = () => ({
    listing_type: 'Rent', warehouseType: 'BTS', contactPerson: 'QA Owner', contactNumber: '+919876543210',
    uploadedBy: 'QA1234', address: 'QA site', state: 'Delhi', city: 'New Delhi',
    googleLocation: 'https://www.google.com/maps?q=12,77', warehouseData: { landType: 'Warehouse CLU' },
    totalSpaceSqft: [10000], land_parcel_size: '2 acres',
    handoverType: 'VARIABLE', handoverDate: null, handoverLeadValue: 9, handoverLeadUnit: 'MONTHS',
});
module.exports = { btsForm, btsOptionalPaths, btsRequiredPaths };

const { reviewFilterAccess } = require('../../src/middleware/reviewFilterAccess');
const { authMiddleware } = require('../../src/middleware/authMiddleware');
test('ordinary warehouse filters do not require admin permission', () => {
  const next = jest.fn();
  reviewFilterAccess({ query: { city: 'Mumbai', search: 'owner' } }, {}, next);
  expect(next).toHaveBeenCalledTimes(1);
});
test.each(['enteredBy', 'sentBy', 'reviewStage', 'reviewedStatus', 'enteredFrom', 'enteredTo'])('%s requires fresh admin authorization even when a cached role says admin', key => {
  const gate = jest.fn();
  const access = jest.spyOn(authMiddleware, 'requireAccess').mockReturnValue(gate);
  const req = { user: { isAdmin: true }, query: { [key]: 'value' } }, res = {}, next = jest.fn();
  try {
    reviewFilterAccess(req, res, next);
    expect(access).toHaveBeenCalledWith('ADMIN', { fresh: true });
    expect(gate).toHaveBeenCalledWith(req, res, next);
    expect(next).not.toHaveBeenCalled();
  } finally { access.mockRestore(); }
});

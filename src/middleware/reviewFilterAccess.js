const reviewFilterKeys = ['enteredBy', 'sentBy', 'reviewStage', 'reviewedStatus', 'enteredFrom', 'enteredTo'];
// Filtering is a read surface too: employees must not infer pending AI work by
// comparing warehouse-list or map counts.
function reviewFilterAccess(req, res, next) {
  if (reviewFilterKeys.some(key => req.query[key] !== undefined))
    return require('./authMiddleware').authMiddleware.requireAccess(require('../utils/access').CAPS.REVIEW, { fresh: true })(req, res, next);
  next();
}
module.exports = { reviewFilterAccess, reviewFilterKeys };

import {
  publicCheckout,
  refreshSubscription,
  startSubscription,
  verifySubscriptionOrder,
} from '../services/accountSubscriptionService.js';
import { listSubscriptions, saveSubscriptionPlan } from '../services/subscriptionAdminService.js';
import { verifyCashfreeWebhookSignature } from '../services/cashfreeService.js';
import { sendError, sendSuccess } from '../utils/responseUtil.js';

function handle(action) {
  return async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      return sendSuccess(res, undefined, await action(req));
    } catch (error) {
      return sendError(
        res,
        error.statusCode ? error.message : 'Subscription service unavailable. Please try again.',
        error.statusCode || 503
      );
    }
  };
}

export const createOrder = handle((req) => startSubscription(req.schoolAccess, req.user, req.body));
export const checkSubscription = handle((req) => refreshSubscription(req.schoolAccess, req.user));
export const getCheckout = handle((req) => publicCheckout(req.body?.orderId));
export const verifyCheckout = handle((req) => verifySubscriptionOrder(req.body?.orderId));
export const getSubscriptions = handle((req) => listSubscriptions(req.params.id));
export const updatePlan = handle((req) => saveSubscriptionPlan(req.params.id, req.body, req.user));

export function subscriptionWebhook(req, res) {
  if (
    !verifyCashfreeWebhookSignature({
      rawBody: req.rawBody,
      timestamp: req.get('x-webhook-timestamp'),
      signature: req.get('x-webhook-signature'),
    })
  ) {
    return sendError(res, 'Invalid signature.', 401);
  }
  return handle((request) => verifySubscriptionOrder(request.body?.data?.order?.order_id))(
    req,
    res
  );
}

import * as paymentConfig from '../services/paymentConfigService.js';
import { sendError, sendSuccess } from '../utils/responseUtil.js';

const handle = (work) => async (req, res) => {
  try {
    const data = await work(req);
    return sendSuccess(res, data?.message, data);
  } catch (error) {
    if (error.code === 11000) {
      return sendError(res, 'A matching payment configuration record already exists.', 409, error);
    }
    if (error.name === 'ValidationError' || error.name === 'CastError') {
      return sendError(res, error.message || 'Check the payment configuration fields and try again.', 400, error);
    }
    if (!error.statusCode) console.error('Payment config operation failed:', error);
    return sendError(
      res,
      error.statusCode ? error.message : 'Unable to process payment configuration.',
      error.statusCode || 500,
      error
    );
  }
};

export const getWorkspace = handle((req) => paymentConfig.getPaymentConfigWorkspace(req));

export const saveGlobalPolicies = handle(async (req) => ({
  message: 'Global payment policies saved.',
  ...(await paymentConfig.saveGlobalPaymentPolicies(req, req.body)),
}));

export const saveClassStructure = handle(async (req) => ({
  message: `Fee structure saved for ${req.body?.className || 'class'}.`,
  ...(await paymentConfig.saveClassFeeStructure(req, req.body)),
}));

export const bulkApplyClassStructure = handle(async (req) => ({
  message: 'Class fee structure applied to selected classes.',
  ...(await paymentConfig.bulkApplyClassFeeStructure(req, req.body)),
}));

export const saveTransportConfig = handle(async (req) => ({
  message: 'Transport payment configuration saved.',
  ...(await paymentConfig.saveTransportFeeConfig(req, req.body)),
}));

export const simulateTransportFare = handle(async (req) => ({
  simulation: await paymentConfig.simulateTransportFare(req, req.body),
}));

export const saveHostelConfig = handle(async (req) => ({
  message: 'Hostel fee configuration saved.',
  ...(await paymentConfig.saveHostelFeeConfig(req, req.body)),
}));

export const createFeeHead = handle(async (req) => ({
  message: 'Fee head created.',
  ...(await paymentConfig.saveFeeHead(req, null, req.body)),
}));

export const updateFeeHead = handle(async (req) => ({
  message: 'Fee head updated.',
  ...(await paymentConfig.saveFeeHead(req, req.params.id, req.body)),
}));

export const deleteFeeHead = handle(async (req) => ({
  message: 'Custom fee head deleted.',
  ...(await paymentConfig.deleteFeeHead(req, req.params.id)),
}));

export const cloneFromSession = handle(async (req) => ({
  message: 'Payment configuration copied to the active academic session.',
  ...(await paymentConfig.clonePaymentConfiguration(req, req.body)),
}));

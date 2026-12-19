import tenantContext from './tenantContext.js';

// File: responseUtil.js
// Standardized API response utilities for consistent HTTP JSON responses.
// Automatically injects active tenant schoolId into all success envelopes.

// Sends a standardized JSON success response.
export const sendSuccess = (res, message = 'Success', data = null, statusCode = 200, extra = {}) => {
  const activeSchoolId =
    tenantContext.getSchoolId() ||
    res?.req?.user?.schoolId ||
    res?.req?.schoolId ||
    res?.req?.headers?.['x-school-id'] ||
    extra?.schoolId ||
    (data && typeof data === 'object' && !Array.isArray(data) ? data.schoolId : null) ||
    null;

  const response = {
    success: true,
    ...(activeSchoolId ? { schoolId: activeSchoolId } : {}),
    ...(message ? { message } : {}),
    ...(data !== null && data !== undefined ? { data } : {}),
    ...extra,
  };

  if (activeSchoolId && !response.schoolId) {
    response.schoolId = activeSchoolId;
  }

  return res.status(statusCode).json(response);
};

// Sends a standardized 201 Created JSON response.
export const sendCreated = (res, message = 'Resource created successfully', data = null, extra = {}) => {
  return sendSuccess(res, message, data, 201, extra);
};

// Sends a standardized JSON error response.
export const sendError = (res, message = 'Internal Server Error', statusCode = 500, errors = null) => {
  const errorMessage = typeof message === 'string' ? message : message?.message || 'Internal Server Error';
  const response = {
    success: false,
    message: errorMessage,
    ...(errors ? { errors } : {}),
  };
  return res.status(statusCode).json(response);
};

// Sends a 400 Bad Request error response.
export const sendBadRequest = (res, message = 'Bad Request', errors = null) => {
  return sendError(res, message, 400, errors);
};

// Sends a 401 Unauthorized error response.
export const sendUnauthorized = (res, message = 'Unauthorized access') => {
  return sendError(res, message, 401);
};

// Sends a 403 Forbidden error response.
export const sendForbidden = (res, message = 'Access forbidden') => {
  return sendError(res, message, 403);
};

// Sends a 404 Not Found error response.
export const sendNotFound = (res, message = 'Resource not found') => {
  return sendError(res, message, 404);
};


import * as noticeService from '../services/noticeService.js';
import {
  sendBadRequest,
  sendCreated,
  sendError,
  sendSuccess,
} from '../utils/responseUtil.js';

const handleServiceError = (res, err, fallbackMsg) => {
  const status = err?.statusCode || 500;
  return sendError(res, err?.message || fallbackMsg, status, status >= 500 ? err : undefined);
};

export const getNotices = async (req, res) => {
  try {
    const result = await noticeService.listNotices(req, req.query);
    return sendSuccess(res, undefined, result, 200, result);
  } catch (err) {
    return handleServiceError(res, err, 'Unable to load notices.');
  }
};

export const getNoticeRoles = async (req, res) => {
  try {
    const catalog = await noticeService.getNoticeRolesCatalog(req);
    return sendSuccess(res, undefined, catalog, 200, catalog);
  } catch (err) {
    return handleServiceError(res, err, 'Unable to load role catalog.');
  }
};

export const getNoticeTimeline = async (req, res) => {
  try {
    const timeline = await noticeService.getNoticeTimeline(req, req.query);
    return sendSuccess(res, undefined, timeline, 200, timeline);
  } catch (err) {
    return handleServiceError(res, err, 'Unable to load notice timeline.');
  }
};

export const getNoticeDetail = async (req, res) => {
  try {
    const notice = await noticeService.getNoticeById(req, req.params.id);
    return sendSuccess(res, undefined, { notice }, 200, { notice });
  } catch (err) {
    return handleServiceError(res, err, 'Unable to load notice details.');
  }
};

export const createNotice = async (req, res) => {
  try {
    if (!req.body?.title || !req.body?.content) {
      return sendBadRequest(res, 'Notice title and content are required.');
    }
    const notice = await noticeService.createNotice(req);
    const msg =
      notice.effectiveStatus === 'scheduled'
        ? 'Notice scheduled successfully.'
        : notice.effectiveStatus === 'draft'
          ? 'Notice saved as draft.'
          : 'Notice published successfully.';
    return sendCreated(res, msg, { notice }, { notice });
  } catch (err) {
    return handleServiceError(res, err, 'Unable to create notice.');
  }
};

export const updateNotice = async (req, res) => {
  try {
    const notice = await noticeService.updateNotice(req, req.params.id);
    return sendSuccess(res, 'Notice updated successfully.', { notice }, 200, { notice });
  } catch (err) {
    return handleServiceError(res, err, 'Unable to update notice.');
  }
};

export const togglePinNotice = async (req, res) => {
  try {
    const notice = await noticeService.togglePinNotice(req, req.params.id);
    return sendSuccess(
      res,
      notice.pinned ? 'Notice pinned to top.' : 'Notice unpinned.',
      { notice },
      200,
      { notice }
    );
  } catch (err) {
    return handleServiceError(res, err, 'Unable to update pin state.');
  }
};

export const archiveNotice = async (req, res) => {
  try {
    const notice = await noticeService.archiveNotice(req, req.params.id);
    return sendSuccess(res, 'Notice archived to history.', { notice }, 200, { notice });
  } catch (err) {
    return handleServiceError(res, err, 'Unable to archive notice.');
  }
};

export const restoreNotice = async (req, res) => {
  try {
    const notice = await noticeService.restoreNotice(req, req.params.id);
    return sendSuccess(res, 'Notice restored and published.', { notice }, 200, { notice });
  } catch (err) {
    return handleServiceError(res, err, 'Unable to restore notice.');
  }
};

export const publishNoticeNow = async (req, res) => {
  try {
    const notice = await noticeService.publishNoticeNow(req, req.params.id);
    return sendSuccess(res, 'Notice published live.', { notice }, 200, { notice });
  } catch (err) {
    return handleServiceError(res, err, 'Unable to publish notice.');
  }
};

export const resendNoticeNotification = async (req, res) => {
  try {
    const result = await noticeService.resendNoticeNotification(req, req.params.id);
    return sendSuccess(res, 'Notice notification dispatched.', result, 200, result);
  } catch (err) {
    return handleServiceError(res, err, 'Unable to dispatch notice notification.');
  }
};

export const markNoticeRead = async (req, res) => {
  try {
    const notice = await noticeService.markNoticeRead(req, req.params.id);
    return sendSuccess(res, undefined, { notice }, 200, { notice });
  } catch (err) {
    return handleServiceError(res, err, 'Unable to mark notice as read.');
  }
};

export const acknowledgeNotice = async (req, res) => {
  try {
    const notice = await noticeService.acknowledgeNotice(req, req.params.id);
    return sendSuccess(res, 'Notice acknowledged.', { notice }, 200, { notice });
  } catch (err) {
    return handleServiceError(res, err, 'Unable to acknowledge notice.');
  }
};

export const deleteNotice = async (req, res) => {
  try {
    const result = await noticeService.deleteNotice(req, req.params.id);
    return sendSuccess(res, 'Notice removed successfully.', result, 200, result);
  } catch (err) {
    return handleServiceError(res, err, 'Unable to remove notice.');
  }
};

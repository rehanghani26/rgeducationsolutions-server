import {
  getEntityEmailOverviewAndTimeline,
  sendDirectEntityEmail,
  updateEntityEmailService,
} from '../services/entityEmailService.js';
import { sendError, sendSuccess } from '../utils/responseUtil.js';

function schoolIdFrom(req) {
  const schoolId = String(req.schoolId || req.user?.schoolId || '')
    .trim()
    .toUpperCase();
  if (!schoolId) {
    throw Object.assign(new Error('School context is required.'), { statusCode: 403 });
  }
  return schoolId;
}

function handleEntityEmailError(res, error, fallbackMessage) {
  const statusCode = Number(error?.statusCode) || 500;
  return sendError(res, statusCode < 500 ? error.message : error?.message || fallbackMessage, statusCode);
}

function createEntityEmailHandlers(kind) {
  const label = kind === 'student' ? 'student' : kind === 'teacher' ? 'teacher' : 'user';

  return {
    getEmails: async (req, res) => {
      try {
        const sid = schoolIdFrom(req);
        const data = await getEntityEmailOverviewAndTimeline(
          sid,
          kind,
          req.params.id,
          req.query
        );
        return sendSuccess(res, undefined, data);
      } catch (error) {
        return handleEntityEmailError(res, error, `Failed to load ${label} email history.`);
      }
    },

    sendDirectEmail: async (req, res) => {
      try {
        schoolIdFrom(req);
        const data = await sendDirectEntityEmail(req, kind, req.params.id, req.body);
        return sendSuccess(res, `Email sent to ${data.to}`, data);
      } catch (error) {
        return handleEntityEmailError(res, error, `Failed to send email to ${label}.`);
      }
    },

    toggleEmailService: async (req, res) => {
      try {
        schoolIdFrom(req);
        const data = await updateEntityEmailService(req, kind, req.params.id, req.body);
        const msg = data.serviceStatus?.emailServiceEnabled
          ? `Email service enabled for ${data.entity?.name || label}`
          : `Email service disabled for ${data.entity?.name || label}`;
        return sendSuccess(res, msg, data);
      } catch (error) {
        return handleEntityEmailError(
          res,
          error,
          `Failed to update ${label} email service settings.`
        );
      }
    },
  };
}

const studentHandlers = createEntityEmailHandlers('student');
const teacherHandlers = createEntityEmailHandlers('teacher');
const userHandlers = createEntityEmailHandlers('user');

export const getStudentEmails = studentHandlers.getEmails;
export const sendStudentDirectEmail = studentHandlers.sendDirectEmail;
export const toggleStudentEmailService = studentHandlers.toggleEmailService;

export const getTeacherEmails = teacherHandlers.getEmails;
export const sendTeacherDirectEmail = teacherHandlers.sendDirectEmail;
export const toggleTeacherEmailService = teacherHandlers.toggleEmailService;

export const getUserEmails = userHandlers.getEmails;
export const sendUserDirectEmail = userHandlers.sendDirectEmail;
export const toggleUserEmailService = userHandlers.toggleEmailService;

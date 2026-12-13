import { requireRoleAccess } from "../middleware/rbac.js";
import { registerRoleAction } from "../services/roleAccessService.js";
import express from 'express';
import { protect } from '../middleware/auth.js';
import { sendSuccess } from '../utils/responseUtil.js';
import { sendProcurementError } from '../utils/procurementValues.js';
import {
  changeSyllabusStatus, copyPublishedSyllabus, readPublishedSyllabuses, readSyllabusDraft, saveSyllabusDraft,
} from '../services/classSyllabusService.js';
import {
  readAcademicWorkspace, readClassroomAcademics, readPersonalAcademics, updateClassroomSubject,
} from '../services/academicWorkspaceService.js';

const router = express.Router();
registerRoleAction('syllabus', 'VIEW_SCHOOL_ACADEMICS', ['super-admin', 'school-admin', 'principal', 'director']);
const handle = (work) => async (req, res) => {
  try {
    return sendSuccess(res, undefined, await work(req));
  } catch (error) {
    return sendProcurementError(res, error);
  }
};

router.use(protect);
const requireSyllabusRead = requireRoleAccess('syllabus');

router.get('/workspace', requireSyllabusRead, handle(readAcademicWorkspace));
router.get('/mine', requireSyllabusRead, handle(readPersonalAcademics));
router.get('/classrooms/:roomId', requireSyllabusRead, handle((req) => readClassroomAcademics(req, req.params.roomId)));
router.put('/classrooms/:roomId/subjects/:subjectId/assignment', requireRoleAccess('syllabus', 'ASSIGN_CURRICULUM', 'super-admin', 'school-admin', 'principal', 'director'), handle((req) =>
  updateClassroomSubject(req, req.params.roomId, req.params.subjectId, 'assignment')));
router.put('/classrooms/:roomId/subjects/:subjectId/delivery', requireRoleAccess('syllabus', 'UPDATE_SUBJECT_DELIVERY', 'super-admin', 'school-admin', 'principal', 'director', 'teacher', 'head-teacher', 'hod', 'coordinator'), handle((req) =>
  updateClassroomSubject(req, req.params.roomId, req.params.subjectId, 'delivery')));
router.post('/classrooms/:roomId/subjects/:subjectId/request', requireRoleAccess('syllabus', 'REQUEST_CURRICULUM_CHANGE', 'super-admin', 'school-admin', 'principal', 'director', 'teacher', 'head-teacher', 'hod', 'coordinator'), handle((req) =>
  updateClassroomSubject(req, req.params.roomId, req.params.subjectId, 'request')));
router.post('/classrooms/:roomId/subjects/:subjectId/resolve', requireRoleAccess('syllabus', 'RESOLVE_CURRICULUM_REQUEST', 'super-admin', 'school-admin', 'principal', 'director'), handle((req) =>
  updateClassroomSubject(req, req.params.roomId, req.params.subjectId, 'resolve')));
router.get('/', requireSyllabusRead, handle((req) => readPublishedSyllabuses(req)));
router.get('/:className/draft', requireRoleAccess('syllabus', 'VIEW_SYLLABUS_DRAFT', 'super-admin', 'school-admin', 'principal', 'director'), handle((req) => readSyllabusDraft(req, req.params.className)));
router.get('/:className/copy', requireRoleAccess('syllabus', 'EDIT_CURRICULUM', 'super-admin', 'school-admin', 'principal', 'director'), handle((req) => copyPublishedSyllabus(req, req.params.className)));
router.put('/:className', requireRoleAccess('syllabus', 'EDIT_CURRICULUM', 'super-admin', 'school-admin', 'principal', 'director'), handle((req) => saveSyllabusDraft(req, req.params.className)));
router.post('/:className/status', requireRoleAccess('syllabus', 'PUBLISH_SYLLABUS', 'super-admin', 'school-admin', 'principal', 'director'), handle((req) => changeSyllabusStatus(req, req.params.className)));
router.get('/:className', requireSyllabusRead, handle((req) => readPublishedSyllabuses(req, req.params.className)));

export default router;

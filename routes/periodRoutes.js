// 2. External packages
import express from "express";

// 5. Middleware
import { protect } from "../middleware/auth.js";
import { requireRoleAccess } from "../middleware/rbac.js";

// 8. Controllers
import {
  copyClassTimetable,
  createMasterPeriod,
  createSectionTimetables,
  deleteClassTimetable,
  deleteMasterPeriod,
  getClassTimetable,
  getMasterPeriodById,
  getMasterPeriods,
  saveClassTimetable,
  setDefaultMasterSchedule,
  updateMasterPeriod,
} from "../controllers/masterPeriodController.js";

const router = express.Router();



// Timetable endpoints (Must be before /:id)
const requireAcademicsRead = requireRoleAccess('academics');

router.get('/timetable', protect, requireAcademicsRead, getClassTimetable);
router.post('/timetable', protect, requireRoleAccess('academics', 'SAVE_TIMETABLE', 'super-admin', 'school-admin', 'principal'), saveClassTimetable);
router.post('/timetable/sections', protect, requireRoleAccess('academics', 'CREATE_SECTION_TIMETABLES', 'super-admin', 'school-admin', 'principal'), createSectionTimetables);
router.post('/timetable/copy', protect, requireRoleAccess('academics', 'SAVE_TIMETABLE', 'super-admin', 'school-admin', 'principal'), copyClassTimetable);
router.delete('/timetable/:id', protect, requireRoleAccess('academics', 'DELETE_CLASS_TIMETABLE', 'super-admin', 'school-admin', 'principal'), deleteClassTimetable);

router.get('/', protect, requireAcademicsRead, getMasterPeriods);
router.get('/:id', protect, requireAcademicsRead, getMasterPeriodById);
router.post('/', protect, requireRoleAccess('academics', 'ADD_PERIOD_SLOT', 'super-admin', 'school-admin', 'principal'), createMasterPeriod);
router.patch('/:id/default', protect, requireRoleAccess('academics', 'SET_DEFAULT_MASTER_SCHEDULE', 'super-admin', 'school-admin', 'principal'), setDefaultMasterSchedule);
router.put('/:id', protect, requireRoleAccess('academics', 'UPDATE_MASTER_PERIOD', 'super-admin', 'school-admin', 'principal'), updateMasterPeriod);
router.delete('/:id', protect, requireRoleAccess('academics', 'DELETE_MASTER_PERIOD', 'super-admin', 'school-admin', 'principal'), deleteMasterPeriod);

export default router;

import { CLASS_ENUM, SECTION_ENUM } from '../constants/index.js';
import academicRecordPlugin from '../utils/academicRecordPlugin.js';
import mongoose from 'mongoose';
import { createDynamicModelProxy } from "../utils/tenantContext.js";

const AttendanceSchema = new mongoose.Schema({
  date: {
    type: Date,
    required: true,
    default: Date.now
  },
  // Calendar date key in YYYY-MM-DD (school calendar day) for timezone-safe duplicate checks
  attendanceDateKey: {
    type: String,
    index: true,
  },
  // Attendance Date: The specific calendar date for which the attendance applies (past date or today)
  attendanceDate: {
    type: Date,
    default: Date.now
  },
  // Attendance Taken Date: The exact timestamp when this attendance was recorded/submitted
  attendanceTakenDate: {
    type: Date,
    default: Date.now
  },
  type: {
    type: String,
    enum: ['student', 'teacher'],
    default: 'student'
  },
  className: {
    type: String,
    enum: [...CLASS_ENUM, '', null],
  },
  sectionName: {
    type: String,
    enum: [...SECTION_ENUM, '', null],
  },
  classSection: {
    type: String,
  },
  takenBy: {
    userId: String,
    name: String,
  },
  total: Number,
  present: Number,
  absent: Number,
  late: Number,
  leave: Number,
  halfDay: Number,
  students: [{
    studentId: String,
    name: String,
    rollNo: mongoose.Schema.Types.Mixed,
    status: String,
    remarks: String,
  }],
}, {
  timestamps: true,
  strict: false
});

// Non-unique index for fast filtering (allows multiple sections and updates)
AttendanceSchema.index({ date: 1, className: 1, sectionName: 1 }, { sparse: true });
AttendanceSchema.index({ attendanceDate: 1, className: 1 }, { sparse: true });
AttendanceSchema.index({ attendanceDateKey: 1, type: 1, className: 1, sectionName: 1 }, { sparse: true });
AttendanceSchema.index({ attendanceTakenDate: 1 });

AttendanceSchema.plugin(academicRecordPlugin, { collection: 'attendance' });

const Attendance = mongoose.models.Attendance || mongoose.model('Attendance', AttendanceSchema);
export default createDynamicModelProxy('Attendance', Attendance);

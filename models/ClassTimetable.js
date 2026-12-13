import academicRecordPlugin from '../utils/academicRecordPlugin.js';
import mongoose from 'mongoose';
import { CLASS_ENUM, SECTION_ENUM } from '../constants/index.js';
import { createDynamicModelProxy } from "../utils/tenantContext.js";

const SlotAllocationSchema = new mongoose.Schema({
  day: { type: String, required: true }, // e.g. 'monday', 'tuesday', etc.
  periodOrder: { type: Number, default: 1 },
  periodId: { type: String },
  periodType: { type: String, default: 'class' }, // 'class', 'prayer', 'lunch', 'recess', etc.
  customLabel: { type: String, default: '' },
  startTime: { type: String, default: '' },
  endTime: { type: String, default: '' },
  subject: { type: String, default: '' },
  teacherId: { type: String, default: '' },
  teacherName: { type: String, default: '' },
  roomNo: { type: String, default: '' },
  bookName: { type: String, default: '' },
  subjectCode: { type: String, default: '' },
});

const ClassTimetableSchema = new mongoose.Schema(
  {
    classSectionKey: {
      type: String,
      required: true,
      index: true,
    }, // e.g., "Class 10 - Section A"
    className: { type: String, enum: [...CLASS_ENUM, ''], default: '', index: true },
    sectionName: { type: String, enum: [...SECTION_ENUM, 'ALL_SECTIONS', 'All Sections', ''], default: '', index: true },
    scheduleType: {
      type: String,
      enum: ['regular', 'exam'],
      default: 'regular',
    },
    masterPeriodId: { type: String, default: '' },
    allocations: [SlotAllocationSchema],

    // ── Session scoping (added for ClassRoom-based timetable management) ──────
    sessionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'AcademicSession',
      default: null,
      index: true,
    },
    sessionName: {
      type: String,
      default: '',
      trim: true,
    }, // e.g. "2025-26" — denormalized
    classRoomId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'ClassRoom',
      default: null,
      index: true,
    },

    createdBy: { type: String, default: 'admin' },
  },
  { timestamps: true }
);

ClassTimetableSchema.plugin(academicRecordPlugin, { collection: 'classTimetables' });

const ClassTimetable = mongoose.models.ClassTimetable || mongoose.model('ClassTimetable', ClassTimetableSchema);
export default createDynamicModelProxy('ClassTimetable', ClassTimetable);

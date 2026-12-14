import mongoose from 'mongoose';
import { CLASS_ENUM, SECTION_ENUM } from '../constants/index.js';
import { createDynamicModelProxy } from "../utils/tenantContext.js";

/**
 * ClassTeacherHistory — one record every time a teacher is assigned to or
 * removed from a ClassRoom as the class teacher.
 *
 * isCurrent: true  → teacher is actively serving as class teacher right now.
 * isCurrent: false → historical record; removedAt is set.
 */
const ClassTeacherHistorySchema = new mongoose.Schema(
  {
    // ── Who ───────────────────────────────────────────────────────────────────
    teacherId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Teacher',
      required: true,
      index: true,
    },
    teacherName: {
      type: String,
      trim: true,
      default: '',
    }, // denormalized
    teacherEmployeeId: {
      type: String,
      trim: true,
      default: '',
    }, // denormalized — e.g. "EMP-001"

    // ── Which classroom ───────────────────────────────────────────────────────
    classRoomId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'ClassRoom',
      required: true,
      index: true,
    },
    sessionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'AcademicSession',
      required: true,
      index: true,
    },
    sessionName: {
      type: String,
      trim: true,
      default: '',
    },
    className: {
      type: String,
      enum: [...CLASS_ENUM, ''],
      trim: true,
      default: '',
    },
    sectionName: {
      type: String,
      enum: [...SECTION_ENUM, ''],
      trim: true,
      default: '',
    },

    // ── Timeline ──────────────────────────────────────────────────────────────
    assignedAt: {
      type: Date,
      default: Date.now,
    },
    removedAt: {
      type: Date,
      default: null,
    },
    isCurrent: {
      type: Boolean,
      default: true,
      index: true,
    },

    assignedBy: {
      type: String,
      default: 'admin',
      trim: true,
    },
    removedBy: {
      type: String,
      default: null,
      trim: true,
    },
    notes: {
      type: String,
      default: '',
      trim: true,
    },
  },
  { timestamps: true }
);

const ClassTeacherHistory = mongoose.models.ClassTeacherHistory || mongoose.model('ClassTeacherHistory', ClassTeacherHistorySchema);
export default createDynamicModelProxy('ClassTeacherHistory', ClassTeacherHistory);

import mongoose from 'mongoose';
import tenantPlugin from '../utils/tenantPlugin.js';
import { createDynamicModelProxy } from '../utils/tenantContext.js';

const LibrarySchema = new mongoose.Schema(
  {
    schoolId: {
      type: String,
      required: true,
      index: true,
      uppercase: true,
      trim: true,
    },
    sessionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'AcademicSession',
      index: true,
    },
    sessionName: {
      type: String,
      trim: true,
      default: '',
    },
    classId: {
      type: String,
      trim: true,
    },
    className: {
      type: String,
      trim: true,
      default: '',
    },
    sectionId: {
      type: String,
      trim: true,
      default: '',
    },
    sectionName: {
      type: String,
      trim: true,
      default: '',
    },
    borrowerType: {
      type: String,
      enum: ['student', 'staff'],
      default: 'student',
    },
    bookId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Book',
      required: true,
    },
    bookTitle: {
      type: String,
      trim: true,
      default: '',
    },
    bookIsbn: {
      type: String,
      trim: true,
      default: '',
    },
    bookAuthor: {
      type: String,
      trim: true,
      default: '',
    },
    accessionNumber: {
      type: String,
      trim: true,
      default: '',
    },
    studentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Student',
    },
    staffId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
    },
    borrowerName: {
      type: String,
      trim: true,
      default: '',
    },
    borrowerCode: {
      type: String,
      trim: true,
      default: '',
    },
    borrowerRole: {
      type: String,
      trim: true,
      default: '',
    },
    status: {
      type: String,
      enum: ['issued', 'returned', 'lost'],
      default: 'issued',
    },
    issueDate: {
      type: Date,
      required: true,
      default: Date.now,
    },
    dueDate: {
      type: Date,
      required: true,
    },
    returnDate: {
      type: Date,
      default: null,
    },
    renewCount: {
      type: Number,
      default: 0,
      min: 0,
    },
    lastRenewedAt: {
      type: Date,
      default: null,
    },
    fine: {
      type: Number,
      default: 0,
      min: 0,
    },
    finePaid: {
      type: Number,
      default: 0,
      min: 0,
    },
    fineWaived: {
      type: Number,
      default: 0,
      min: 0,
    },
    fineStatus: {
      type: String,
      enum: ['none', 'unpaid', 'partial', 'paid', 'waived'],
      default: 'none',
    },
    finePaidAt: {
      type: Date,
      default: null,
    },
    fineReference: {
      type: String,
      trim: true,
      default: '',
    },
    conditionOnReturn: {
      type: String,
      enum: ['good', 'damaged', 'lost', ''],
      default: '',
    },
    notes: {
      type: String,
      trim: true,
      default: '',
    },
    issuedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
    },
    issuedByName: {
      type: String,
      trim: true,
      default: '',
    },
    returnedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
    },
    returnedByName: {
      type: String,
      trim: true,
      default: '',
    },
  },
  {
    timestamps: true,
  }
);

LibrarySchema.plugin(tenantPlugin);
LibrarySchema.index({ schoolId: 1, sessionId: 1, classId: 1 });
LibrarySchema.index({ schoolId: 1, status: 1, dueDate: 1 });
LibrarySchema.index({ schoolId: 1, studentId: 1, status: 1 });
LibrarySchema.index({ schoolId: 1, staffId: 1, status: 1 });
LibrarySchema.index({ schoolId: 1, bookId: 1, status: 1 });

const Library = mongoose.models.Library || mongoose.model('Library', LibrarySchema);
export default createDynamicModelProxy('Library', Library);

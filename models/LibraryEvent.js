import mongoose from 'mongoose';
import tenantPlugin from '../utils/tenantPlugin.js';
import { createDynamicModelProxy } from '../utils/tenantContext.js';

const LibraryEventSchema = new mongoose.Schema(
  {
    schoolId: {
      type: String,
      required: true,
      index: true,
      uppercase: true,
      trim: true,
    },
    bookId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Book',
    },
    bookTitle: {
      type: String,
      trim: true,
      default: '',
    },
    loanId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Library',
    },
    borrowerName: {
      type: String,
      trim: true,
      default: '',
    },
    borrowerType: {
      type: String,
      enum: ['student', 'staff', ''],
      default: '',
    },
    event: {
      type: String,
      required: true,
      enum: [
        'bookCreated',
        'bookUpdated',
        'bookArchived',
        'bookRestored',
        'bookDeleted',
        'bookIssued',
        'bookReturned',
        'bookRenewed',
        'bookMarkedLost',
        'fineCollected',
        'fineWaived',
        'settingsUpdated',
      ],
    },
    details: {
      type: String,
      trim: true,
      default: '',
    },
    amount: {
      type: Number,
      default: 0,
    },
    actorId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
    },
    actorName: {
      type: String,
      trim: true,
      default: '',
    },
  },
  {
    timestamps: true,
  }
);

LibraryEventSchema.plugin(tenantPlugin);
LibraryEventSchema.index({ schoolId: 1, createdAt: -1 });
LibraryEventSchema.index({ schoolId: 1, bookId: 1, createdAt: -1 });

const LibraryEvent =
  mongoose.models.LibraryEvent || mongoose.model('LibraryEvent', LibraryEventSchema);
export default createDynamicModelProxy('LibraryEvent', LibraryEvent);

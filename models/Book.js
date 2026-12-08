import mongoose from 'mongoose';
import tenantPlugin from '../utils/tenantPlugin.js';
import { createDynamicModelProxy } from '../utils/tenantContext.js';

const BookSchema = new mongoose.Schema(
  {
    schoolId: {
      type: String,
      required: true,
      index: true,
      uppercase: true,
      trim: true,
    },
    title: {
      type: String,
      required: true,
      trim: true,
    },
    isbn: {
      type: String,
      required: true,
      trim: true,
    },
    author: {
      type: String,
      required: true,
      trim: true,
    },
    category: {
      type: String,
      required: true,
      trim: true,
    },
    publisher: {
      type: String,
      trim: true,
      default: '',
    },
    edition: {
      type: String,
      trim: true,
      default: '',
    },
    publishedYear: {
      type: Number,
      default: null,
    },
    rackLocation: {
      type: String,
      trim: true,
      default: '',
    },
    language: {
      type: String,
      trim: true,
      default: 'English',
    },
    accessionPrefix: {
      type: String,
      trim: true,
      uppercase: true,
      default: 'BK',
    },
    price: {
      type: Number,
      min: 0,
      default: 0,
    },
    description: {
      type: String,
      trim: true,
      default: '',
    },
    totalQty: {
      type: Number,
      required: true,
      min: 0,
      default: 1,
    },
    issuedQty: {
      type: Number,
      required: true,
      min: 0,
      default: 0,
    },
    status: {
      type: String,
      enum: ['active', 'archived'],
      default: 'active',
    },
  },
  {
    timestamps: true,
  }
);

BookSchema.plugin(tenantPlugin);
BookSchema.index({ schoolId: 1, isbn: 1 }, { unique: true });
BookSchema.index({ schoolId: 1, status: 1, title: 1 });
BookSchema.index({ schoolId: 1, category: 1 });

const Book = mongoose.models.Book || mongoose.model('Book', BookSchema);
export default createDynamicModelProxy('Book', Book);

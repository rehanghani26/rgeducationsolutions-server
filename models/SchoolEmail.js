import mongoose from 'mongoose';

export const emailStatuses = ['pending', 'accepted', 'partial', 'failed', 'blocked', 'unknown'];

const schema = new mongoose.Schema({
  schoolId: { type: String, required: true },
  createdAt: { type: Date, required: true },
  completedAt: Date,
  status: { type: String, enum: emailStatuses, required: true },
  event: String,
  sender: String,
  recipients: [String],
  subject: String,
  count: Number,
  acceptedCount: { type: Number, default: 0 },
  rejected: [String],
  reason: String,
  messageId: String,
}, { collection: 'schoolemails', versionKey: false });

schema.index({ schoolId: 1, createdAt: -1, _id: -1 });
export default mongoose.model('SchoolEmail', schema);

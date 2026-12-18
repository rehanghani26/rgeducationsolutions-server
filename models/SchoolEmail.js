import mongoose from 'mongoose';

export const emailStatuses = ['pending', 'accepted', 'partial', 'failed', 'blocked', 'unknown'];

const actorSchema = new mongoose.Schema(
  {
    userId: String,
    name: String,
    email: String,
    role: String,
  },
  { _id: false }
);

const schema = new mongoose.Schema(
  {
    schoolId: { type: String, required: true },
    createdAt: { type: Date, required: true },
    completedAt: Date,
    durationMs: Number,
    status: { type: String, enum: emailStatuses, required: true },
    event: String,
    module: String,
    source: String,
    templateType: String,
    templatePreset: String,
    templateName: String,
    layout: String,
    sender: String,
    replyTo: String,
    recipients: [String],
    subject: String,
    previewText: String,
    count: Number,
    acceptedCount: { type: Number, default: 0 },
    rejected: [String],
    reason: String,
    messageId: String,
    actor: actorSchema,
    entityType: String,
    entityId: String,
    entityLabel: String,
  },
  { collection: 'schoolemails', versionKey: false }
);

schema.index({ schoolId: 1, createdAt: -1, _id: -1 });
schema.index({ schoolId: 1, module: 1, createdAt: -1 });
schema.index({ schoolId: 1, status: 1, createdAt: -1 });
export default mongoose.model('SchoolEmail', schema);

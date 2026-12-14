import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  timestamp: { type: Date, required: true, expires: '30d' },
  schoolId: { type: String, default: null },
  kind: { type: String, enum: ['api', 'ai', 'location'], required: true },
  operation: { type: String, required: true },
  method: { type: String },
  module: { type: String },
  userRole: { type: String, default: null },
  provider: String,
  source: { type: String, enum: ['server', 'browser'] },
  status: Number,
  durationMs: Number,
  inputTokens: Number,
  outputTokens: Number,
  blocked: { type: Boolean, default: false },
  blockedReason: { type: String },
  count: { type: Number, default: 1 },
}, { collection: 'platformusage', versionKey: false, bufferCommands: false });

schema.index({ schoolId: 1, timestamp: -1 });
schema.index({ kind: 1, timestamp: -1 });
schema.index({ schoolId: 1, kind: 1, timestamp: -1 });

export default mongoose.model('PlatformUsage', schema);

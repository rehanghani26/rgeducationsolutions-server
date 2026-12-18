import mongoose from 'mongoose';

// Frozen, confirmed audience. Claim an offset before SMTP so a repeated HTTP
// request cannot deliver the same batch twice.
const schema = new mongoose.Schema(
  {
    schoolId: { type: String, required: true, index: true },
    ownerId: { type: String, required: true },
    schoolName: String,
    schoolLogo: String,
    schoolMotto: String,
    branding: mongoose.Schema.Types.Mixed,
    actor: {
      _id: false,
      userId: String,
      name: String,
      email: String,
      role: String,
    },
    type: String,
    title: String,
    message: String,
    template: mongoose.Schema.Types.Mixed,
    audience: [{ _id: false, name: String, email: String }],
    offset: { type: Number, default: 0 },
    accepted: { type: Number, default: 0 },
    failed: { type: Number, default: 0 },
    unknown: { type: Number, default: 0 },
    expiresAt: { type: Date, expires: 0 },
  },
  { collection: 'schoolmailings', versionKey: false }
);
export default mongoose.model('SchoolMailing', schema);

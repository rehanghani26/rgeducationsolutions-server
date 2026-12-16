import mongoose from 'mongoose';

const orderSchema = new mongoose.Schema(
  {
    orderId: { type: String, required: true },
    amount: { type: Number, required: true },
    termDays: { type: Number, required: true },
    status: { type: String, enum: ['pending', 'paid', 'expired', 'failed'], required: true },
    createdAt: Date,
    paidAt: Date,
    startsAt: Date,
    expiresAt: Date,
    paymentId: String,
    paymentSessionId: String,
  },
  { _id: false }
);

const schema = new mongoose.Schema(
  {
    _id: String,
    schoolId: { type: String, required: true },
    accountId: { type: String, required: true },
    kind: { type: String, enum: ['student', 'user'], required: true },
    mode: { type: String, enum: ['sandbox', 'production'], required: true },
    version: { type: Number, required: true },
    expiresAt: Date,
    orders: [orderSchema],
  },
  { versionKey: false, timestamps: true }
);

schema.index({ schoolId: 1, mode: 1, kind: 1 });
schema.index({ 'orders.orderId': 1 }, { unique: true, sparse: true });

export default mongoose.models.AccountSubscription || mongoose.model('AccountSubscription', schema);

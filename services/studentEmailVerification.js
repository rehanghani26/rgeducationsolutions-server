import { createHash, randomInt } from 'node:crypto';
import { checkFallback } from '../config/db.js';
import Otp from '../models/Otp.js';
import { FallbackDb } from './dbFallback.js';
import { sendStudentOtpEmail } from './emailService.js';

const purpose = 'student-email-verification';
const lifetime = 10 * 60 * 1000;

export async function issueStudentEmailCode({ schoolId, email, name }) {
  const otp = String(randomInt(100000, 1000000));
  // One replaceable challenge per school and address, including concurrent resends.
  const _id = createHash('sha256').update(JSON.stringify([purpose, schoolId, email])).digest('hex').slice(0, 24);
  const record = { schoolId, email, purpose, otp, createdAt: new Date() };
  if (checkFallback()) {
    await FallbackDb.transaction(['otps'], ({ otps }) => {
      const index = otps.findIndex(item => item._id === _id);
      if (index >= 0) otps[index] = { _id, ...record };
      else otps.push({ _id, ...record });
    });
  } else {
    await Otp.updateOne({ _id, schoolId }, { $set: record }, { upsert: true });
  }
  await sendStudentOtpEmail({ schoolId, to: email, name, otp });
}

export async function consumeStudentEmailCode({ schoolId, email, otp }) {
  const cutoff = new Date(Date.now() - lifetime);
  if (checkFallback()) {
    return FallbackDb.transaction(['otps'], ({ otps }) => {
      const index = otps.findIndex(item => item.schoolId === schoolId && item.email === email &&
        item.purpose === purpose && item.otp === otp && +new Date(item.createdAt) > +cutoff);
      if (index < 0) return false;
      otps.splice(index, 1);
      return true;
    });
  }
  return Boolean(await Otp.findOneAndDelete({ schoolId, email, purpose, otp, createdAt: { $gt: cutoff } }));
}

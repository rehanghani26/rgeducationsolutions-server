import mongoose from 'mongoose';
import { CLASS_ENUM } from '../constants/index.js';

const schema = new mongoose.Schema({
  schoolId: { type: String, required: true, unique: true, trim: true, uppercase: true, immutable: true },
  startClassName: { type: String, enum: CLASS_ENUM, required: true, immutable: true },
  endClassName: { type: String, enum: CLASS_ENUM, required: true, immutable: true },
  classNames: {
    type: [String], enum: CLASS_ENUM, required: true, immutable: true,
    validate: (names) => names.length > 0,
  },
}, { timestamps: true });

export default mongoose.models.SchoolCurriculum || mongoose.model('SchoolCurriculum', schema);

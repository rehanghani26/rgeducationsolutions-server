import mongoose from 'mongoose';
import { postalAddressFields } from '../utils/address.js';

export const addressLocationSchema = new mongoose.Schema({
  lng: { type: Number, required: true, min: -180, max: 180 },
  lat: { type: Number, required: true, min: -90, max: 90 },
}, { _id: false });

export const addressDetailsSchema = new mongoose.Schema({
  label: { type: String, trim: true, required: true },
  ...Object.fromEntries(postalAddressFields.map((key) => [key, { type: String, trim: true, default: '' }])),
  location: { type: addressLocationSchema, default: null },
}, { _id: false });

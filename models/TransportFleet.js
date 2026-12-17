import { addressDetailsSchema } from './addressSchema.js';
import mongoose from 'mongoose';

const { Schema } = mongoose;
const schoolId = { type: String, required: true };
const sessionId = { type: String, required: true };
const status = { type: String, enum: ['active', 'inactive'], default: 'active' };
const point = new Schema({
  id: { type: String, required: true },
  label: { type: String, required: true },
  placeId: { type: String, required: true },
  address: String, streetAddress: String, addressDetails: addressDetailsSchema, plannedTime: String,
  expectedPickupTime: String, expectedDropoffTime: String,
  travelMinutes: Number,
  waitMinutes: Number,
  zoneName: String,
  distanceKm: Number,
}, { _id: false });

const vehicle = new Schema({
  schoolId, name: String, plate: String, registration: String, plateKey: String, photo: String, photoName: String, capacity: Number,
  vehicleType: { type: String, default: 'Non-AC Bus' },
  driverName: String, driverPhone: String, helperName: String, helperPhone: String,
  status, routeIds: [String],
}, { timestamps: true });
vehicle.index({ schoolId: 1, plateKey: 1 }, { unique: true });

const route = new Schema({
  schoolId, name: String, nameKey: String, legacyRouteId: String, fare: Number, points: [point], sameEndpoint: Boolean, status,
  studentRefs: [new Schema({
    studentId: String, studentName: String, className: String, admissionNumber: String,
    pickupStopId: String, dropStopId: String,
  }, { _id: false })],
}, { timestamps: true });
route.index({ schoolId: 1, legacyRouteId: 1 }, {
  unique: true, partialFilterExpression: { legacyRouteId: { $type: 'string' } },
});

const run = new Schema({
  schoolId, sessionId, routeId: String, routeName: String, vehicleId: String,
  direction: String, startTime: String, endTime: String, startDate: String, endDate: String,
  days: [Number], points: [point], status, explicitStopTimes: Boolean, sharedStops: Boolean,
}, { timestamps: true });
run.index({ schoolId: 1, sessionId: 1, routeId: 1 });
run.index({ schoolId: 1, vehicleId: 1, endDate: 1 });

const allocation = new Schema({
  schoolId, sessionId, runId: String, studentId: String, studentName: String, className: String, admissionNumber: String,
  stopId: String, legacyAssignmentId: String,
}, { timestamps: true });
allocation.index({ schoolId: 1, sessionId: 1, runId: 1, studentId: 1 }, { unique: true });
allocation.index({ schoolId: 1, sessionId: 1, studentId: 1 });

const event = new Schema({
  schoolId, sessionId: String, action: String, summary: String, actorName: String,
  legacyAssignmentId: String,
  studentId: String, runId: String, stopId: String,
}, { timestamps: true });
event.index({ schoolId: 1, sessionId: 1, createdAt: -1 });
event.index({ schoolId: 1, legacyAssignmentId: 1 });

export const TransportVehicle = mongoose.model('TransportVehicle', vehicle);
export const TransportRoute = mongoose.model('TransportRoute', route);
export const TransportRun = mongoose.model('TransportRun', run);
export const TransportAllocation = mongoose.model('TransportAllocation', allocation);
export const TransportEvent = mongoose.model('TransportEvent', event);

import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import { checkFallback } from '../config/db.js';
import { CLASS_ENUM } from '../constants/index.js';
import { formatClassName, normalizeClassName } from '../utils/academicClass.js';
import Hostel from '../models/Hostel.js';
import HostelRoom from '../models/HostelRoom.js';
import Setting from '../models/Setting.js';
import {
  CROSS_MODULE_SOURCES,
  FEE_ACCOUNTING_TYPES,
  FEE_ASSIGNMENT_MODES,
  FEE_FREQUENCIES,
  FEE_HEAD_CATEGORIES,
} from '../models/FeeHead.js';
import { BILLING_CYCLES } from '../models/ClassFeeStructure.js';
import { PRORATION_POLICIES, VEHICLE_TYPES } from '../models/TransportFeeConfig.js';
import { activeAcademicSession, schoolClassOptions } from './academicSessionService.js';
import { FallbackDb } from './dbFallback.js';
import { getSchool, readProcurement, writeProcurement } from './procurementStore.js';
import { saveSchoolSettings, schoolAddress } from './schoolSettingsService.js';
import { academicError } from '../utils/academicScope.js';
import { logActivity } from '../utils/activityLogger.js';
import { roundMoney } from '../utils/procurementValues.js';

const configCollections = [
  'academicSessions',
  'classes',
  'schoolCurricula',
  'feeHeads',
  'classFeeStructures',
  'transportFeeConfigs',
  'hostelFeeConfigs',
];

const idOf = (row) => String(row?._id || row?.id || '');
const cleanText = (val, max = 500) => (typeof val === 'string' ? val.trim().slice(0, max) : '');
const keyOf = (val) => cleanText(val, 200).toLowerCase();

const SYSTEM_FEE_HEADS = [
  {
    code: 'TUITION',
    name: 'Tuition Fee',
    category: 'academic',
    accountingType: 'revenue',
    defaultFrequency: 'quarterly',
    defaultAmount: 0,
    isDiscountable: true,
    allowPartialPayment: true,
    assignmentMode: 'class_structure',
    allocationPriority: 10,
    description: 'Core academic tuition fee configured class-wise.',
  },
  {
    code: 'ADMISSION',
    name: 'Admission & Registration Fee',
    category: 'admission',
    accountingType: 'revenue',
    defaultFrequency: 'one_time',
    defaultAmount: 0,
    isDiscountable: true,
    allowPartialPayment: false,
    assignmentMode: 'class_structure',
    allocationPriority: 5,
    description: 'One-time enrollment charge for newly admitted students.',
  },
  {
    code: 'ANNUAL_DEV',
    name: 'Annual & Development Fund',
    category: 'academic',
    accountingType: 'revenue',
    defaultFrequency: 'annual',
    defaultAmount: 0,
    isDiscountable: true,
    allowPartialPayment: true,
    assignmentMode: 'class_structure',
    allocationPriority: 15,
    description: 'Annual infrastructure, digital classroom, and development charge.',
  },
  {
    code: 'EXAM',
    name: 'Examination & Assessment Fee',
    category: 'exam',
    accountingType: 'revenue',
    defaultFrequency: 'half_yearly',
    defaultAmount: 0,
    isDiscountable: false,
    allowPartialPayment: false,
    assignmentMode: 'class_structure',
    allocationPriority: 20,
    description: 'Term exam, board registration, and practical evaluation fee.',
  },
  {
    code: 'LAB_ACTIVITY',
    name: 'Laboratory & Activity Fee',
    category: 'lab_activity',
    accountingType: 'revenue',
    defaultFrequency: 'annual',
    defaultAmount: 0,
    isDiscountable: true,
    allowPartialPayment: true,
    assignmentMode: 'class_structure',
    allocationPriority: 25,
    description: 'Science/Computer laboratory, sports, and co-curricular activity charge.',
  },
  {
    code: 'CAUTION_DEPOSIT',
    name: 'Academic Caution Deposit',
    category: 'deposit',
    accountingType: 'liability_deposit',
    defaultFrequency: 'one_time',
    defaultAmount: 0,
    isRefundable: true,
    isDiscountable: false,
    allowPartialPayment: false,
    assignmentMode: 'class_structure',
    allocationPriority: 80,
    description: 'Refundable academic security deposit settled upon TC or passout.',
  },
  {
    code: 'TRANSPORT_FEE',
    name: 'Transport & Bus Fee',
    category: 'transport',
    accountingType: 'revenue',
    defaultFrequency: 'monthly',
    defaultAmount: 0,
    isDiscountable: true,
    allowPartialPayment: true,
    assignmentMode: 'facility_linked',
    crossModuleSource: 'transport',
    autoPostFromSource: true,
    allocationPriority: 30,
    description: 'Route, zone, distance, and vehicle-based transport fare.',
  },
  {
    code: 'TRANSPORT_DEPOSIT',
    name: 'Transport Caution Deposit',
    category: 'deposit',
    accountingType: 'liability_deposit',
    defaultFrequency: 'one_time',
    defaultAmount: 0,
    isRefundable: true,
    isDiscountable: false,
    allowPartialPayment: false,
    assignmentMode: 'facility_linked',
    crossModuleSource: 'transport',
    autoPostFromSource: true,
    allocationPriority: 82,
    description: 'Refundable transport security deposit.',
  },
  {
    code: 'HOSTEL_RENT',
    name: 'Hostel Room & Boarding Rent',
    category: 'hostel',
    accountingType: 'revenue',
    defaultFrequency: 'monthly',
    defaultAmount: 0,
    isDiscountable: true,
    allowPartialPayment: true,
    assignmentMode: 'facility_linked',
    crossModuleSource: 'hostel',
    autoPostFromSource: true,
    allocationPriority: 35,
    description: 'Hostel-wise and room-type accommodation rent.',
  },
  {
    code: 'HOSTEL_MESS',
    name: 'Hostel Mess & Dining Fee',
    category: 'hostel',
    accountingType: 'revenue',
    defaultFrequency: 'monthly',
    defaultAmount: 0,
    isDiscountable: false,
    allowPartialPayment: true,
    assignmentMode: 'facility_linked',
    crossModuleSource: 'hostel',
    autoPostFromSource: true,
    allocationPriority: 36,
    description: 'Boarding mess and dining charge (eligible for approved leave rebate).',
  },
  {
    code: 'HOSTEL_DEPOSIT',
    name: 'Hostel Security Deposit',
    category: 'deposit',
    accountingType: 'liability_deposit',
    defaultFrequency: 'one_time',
    defaultAmount: 0,
    isRefundable: true,
    isDiscountable: false,
    allowPartialPayment: false,
    assignmentMode: 'facility_linked',
    crossModuleSource: 'hostel',
    autoPostFromSource: true,
    allocationPriority: 85,
    description: 'Refundable hostel caution money settled at checkout/TC.',
  },
  {
    code: 'LIBRARY_FINE',
    name: 'Library Overdue / Lost Book Fine',
    category: 'library',
    accountingType: 'fine',
    defaultFrequency: 'on_demand',
    defaultAmount: 0,
    isDiscountable: false,
    allowPartialPayment: false,
    assignmentMode: 'facility_linked',
    crossModuleSource: 'library',
    autoPostFromSource: false,
    allocationPriority: 6,
    description: 'Fines transferred from Central Library overdue or damaged book loans.',
  },
  {
    code: 'INVENTORY_BILL',
    name: 'Uniform, Books & Store Billables',
    category: 'inventory',
    accountingType: 'revenue',
    defaultFrequency: 'on_demand',
    defaultAmount: 0,
    isDiscountable: false,
    allowPartialPayment: true,
    assignmentMode: 'facility_linked',
    crossModuleSource: 'inventory',
    autoPostFromSource: true,
    allocationPriority: 40,
    description: 'Billable student issuances from Inventory (uniforms, books, kits).',
  },
  {
    code: 'CERTIFICATE_FEE',
    name: 'Certificates & Duplicate ID Card Fee',
    category: 'certificate',
    accountingType: 'revenue',
    defaultFrequency: 'on_demand',
    defaultAmount: 0,
    isDiscountable: false,
    allowPartialPayment: false,
    assignmentMode: 'facility_linked',
    crossModuleSource: 'certificate',
    autoPostFromSource: false,
    allocationPriority: 45,
    description: 'Processing charge for duplicate ID cards, TC, or migration certificates.',
  },
  {
    code: 'LATE_FINE',
    name: 'Late Payment Fine',
    category: 'fine',
    accountingType: 'fine',
    defaultFrequency: 'on_demand',
    defaultAmount: 0,
    isDiscountable: false,
    allowPartialPayment: false,
    assignmentMode: 'manual',
    allocationPriority: 2,
    description: 'Overdue fine calculated after invoice grace period.',
  },
  {
    code: 'CHEQUE_BOUNCE',
    name: 'Cheque Bounce Penalty',
    category: 'fine',
    accountingType: 'fine',
    defaultFrequency: 'on_demand',
    defaultAmount: 500,
    isDiscountable: false,
    allowPartialPayment: false,
    assignmentMode: 'manual',
    allocationPriority: 3,
    description: 'Bank return charge levied automatically when a fee cheque bounces.',
  },
];

export const DEFAULT_GLOBAL_POLICIES = {
  currency: 'INR',
  currencySymbol: '₹',
  enableInstallmentPayment: true,
  feePaymentCycle: 'Quarterly',
  invoiceGraceDays: 7,
  lateFeePolicy: 'Flat Fee',
  lateFeeAmount: 50,
  lateFeesPercentage: 5,
  lateFeeMaxCap: 1000,
  lateFeeMaxPercentage: 25,
  lateFeeSlabs: [],
  invoiceConsolidationMode: 'consolidated_period',
  allowPartialPayment: true,
  paymentAllocationOrder: ['arrears', 'fine', 'school', 'hostel', 'transport', 'other'],
  hostelProrationPolicy: 'half_month_cutoff',
  transportProrationPolicy: 'half_month_cutoff',
  blockTcOnUnpaidFees: true,
  blockExamAdmitOnUnpaidFees: false,
  requireApprovalForWaiverAbove: 0,
  requireApprovalForRefund: false,
  receiptPrefix: 'RCPT',
  invoicePrefix: 'INV',
  chequeBouncePenalty: 500,
  enableAutoReminder: true,
  reminderDaysBefore: 5,
  reminderScheduleDaysBefore: [7, 3, 1],
  overdueEscalationDays: [1, 7, 15, 30],
  reminderChannels: { inApp: true, email: true, sms: false, push: true },
};

const VALID_LATE_POLICIES = ['None', 'Flat Fee', 'Percentage', 'Per Day', 'Slab Based'];
const VALID_ALLOCATION_BUCKETS = ['arrears', 'fine', 'school', 'hostel', 'transport', 'other'];
const VALID_CLASS_FREQUENCIES = ['one_time', 'monthly', 'bi_monthly', 'quarterly', 'half_yearly', 'annual', 'custom'];

function nonNegNumber(val, label, { fallback = 0, max = 100000000, allowNull = false } = {}) {
  if ((val === undefined || val === null || val === '') && allowNull) return null;
  if (val === undefined || val === null || val === '') return fallback;
  const n = Number(val);
  if (!Number.isFinite(n) || n < 0 || n > max) {
    throw academicError(`${label} must be a valid number between 0 and ${max}.`);
  }
  return roundMoney(n);
}

function boundedInt(val, label, min, max, fallback) {
  if (val === undefined || val === null || val === '') return fallback;
  const n = Number(val);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw academicError(`${label} must be a whole number between ${min} and ${max}.`);
  }
  return n;
}

export function normalizeGlobalPolicies(raw = {}) {
  const s = raw || {};
  return {
    currency: 'INR',
    currencySymbol: '₹',
    enableInstallmentPayment: s.enableInstallmentPayment ?? DEFAULT_GLOBAL_POLICIES.enableInstallmentPayment,
    feePaymentCycle: BILLING_CYCLES.includes(s.feePaymentCycle)
      ? s.feePaymentCycle
      : DEFAULT_GLOBAL_POLICIES.feePaymentCycle,
    invoiceGraceDays: boundedInt(s.invoiceGraceDays, 'Grace period', 0, 90, DEFAULT_GLOBAL_POLICIES.invoiceGraceDays),
    lateFeePolicy: VALID_LATE_POLICIES.includes(s.lateFeePolicy)
      ? s.lateFeePolicy
      : DEFAULT_GLOBAL_POLICIES.lateFeePolicy,
    lateFeeAmount: nonNegNumber(s.lateFeeAmount, 'Late fee amount', { fallback: DEFAULT_GLOBAL_POLICIES.lateFeeAmount }),
    lateFeesPercentage: nonNegNumber(s.lateFeesPercentage, 'Late fee percentage', {
      fallback: DEFAULT_GLOBAL_POLICIES.lateFeesPercentage,
      max: 100,
    }),
    lateFeeMaxCap: nonNegNumber(s.lateFeeMaxCap, 'Maximum late fine cap', {
      fallback: DEFAULT_GLOBAL_POLICIES.lateFeeMaxCap,
    }),
    lateFeeMaxPercentage: nonNegNumber(s.lateFeeMaxPercentage, 'Maximum fine percentage', {
      fallback: DEFAULT_GLOBAL_POLICIES.lateFeeMaxPercentage,
      max: 100,
    }),
    lateFeeSlabs: Array.isArray(s.lateFeeSlabs) ? s.lateFeeSlabs : [],
    invoiceConsolidationMode: ['consolidated_period', 'separate_by_service'].includes(s.invoiceConsolidationMode)
      ? s.invoiceConsolidationMode
      : DEFAULT_GLOBAL_POLICIES.invoiceConsolidationMode,
    feePaymentInstructions: String(s.feePaymentInstructions || '').trim().slice(0, 500),
    allowPartialPayment: s.allowPartialPayment ?? DEFAULT_GLOBAL_POLICIES.allowPartialPayment,
    paymentAllocationOrder: Array.isArray(s.paymentAllocationOrder) && s.paymentAllocationOrder.length
      ? s.paymentAllocationOrder
      : DEFAULT_GLOBAL_POLICIES.paymentAllocationOrder,
    hostelProrationPolicy: PRORATION_POLICIES.includes(s.hostelProrationPolicy)
      ? s.hostelProrationPolicy
      : DEFAULT_GLOBAL_POLICIES.hostelProrationPolicy,
    transportProrationPolicy: PRORATION_POLICIES.includes(s.transportProrationPolicy)
      ? s.transportProrationPolicy
      : DEFAULT_GLOBAL_POLICIES.transportProrationPolicy,
    blockTcOnUnpaidFees: s.blockTcOnUnpaidFees ?? DEFAULT_GLOBAL_POLICIES.blockTcOnUnpaidFees,
    blockExamAdmitOnUnpaidFees: s.blockExamAdmitOnUnpaidFees ?? DEFAULT_GLOBAL_POLICIES.blockExamAdmitOnUnpaidFees,
    requireApprovalForWaiverAbove: nonNegNumber(
      s.requireApprovalForWaiverAbove,
      'Waiver approval threshold',
      { fallback: 0 }
    ),
    requireApprovalForRefund: Boolean(s.requireApprovalForRefund),
    receiptPrefix: (cleanText(s.receiptPrefix, 12) || DEFAULT_GLOBAL_POLICIES.receiptPrefix).toUpperCase(),
    invoicePrefix: (cleanText(s.invoicePrefix, 12) || DEFAULT_GLOBAL_POLICIES.invoicePrefix).toUpperCase(),
    chequeBouncePenalty: nonNegNumber(s.chequeBouncePenalty, 'Cheque bounce penalty', {
      fallback: DEFAULT_GLOBAL_POLICIES.chequeBouncePenalty,
    }),
    enableAutoReminder: s.enableAutoReminder ?? DEFAULT_GLOBAL_POLICIES.enableAutoReminder,
    reminderDaysBefore: boundedInt(
      s.reminderDaysBefore,
      'Reminder days before due date',
      1,
      60,
      DEFAULT_GLOBAL_POLICIES.reminderDaysBefore
    ),
    reminderScheduleDaysBefore: Array.isArray(s.reminderScheduleDaysBefore) && s.reminderScheduleDaysBefore.length
      ? s.reminderScheduleDaysBefore
      : DEFAULT_GLOBAL_POLICIES.reminderScheduleDaysBefore,
    overdueEscalationDays: Array.isArray(s.overdueEscalationDays) && s.overdueEscalationDays.length
      ? s.overdueEscalationDays
      : DEFAULT_GLOBAL_POLICIES.overdueEscalationDays,
    reminderChannels: {
      inApp: s.reminderChannels?.inApp ?? true,
      email: s.reminderChannels?.email ?? true,
      sms: s.reminderChannels?.sms ?? false,
      push: s.reminderChannels?.push ?? true,
    },
  };
}

export async function readPaymentSettings(req) {
  const schoolId = getSchool(req);
  if (checkFallback()) {
    const saved = FallbackDb.findOne('schoolFeePolicies', { schoolId });
    return { ...FallbackDb.getSettings(), feePaymentInstructions: '', ...saved?.policies };
  }
  return (await Setting.findOne({ schoolId }).lean()) || {};
}

async function storePaymentSettings(req, policies) {
  if (!checkFallback()) {
    return saveSchoolSettings(req, { ...policies, 'setupWizard.financePolicies': true });
  }
  const schoolId = getSchool(req);
  return FallbackDb.transaction(['settings', 'schoolFeePolicies'], ({ settings, schoolFeePolicies }) => {
    const current = schoolFeePolicies.find(row => row.schoolId === schoolId);
    if (current) current.policies = policies;
    else schoolFeePolicies.push({ schoolId, policies });
    settings['setupWizard.financePolicies'] = true;
    return policies;
  });
}

async function resolveTargetSession(req, store, { sessionId, writable = false } = {}) {
  const requestedId = cleanText(sessionId || req.query?.sessionId || req.body?.sessionId, 80);
  const session = requestedId
    ? await store.get('academicSessions', requestedId)
    : await activeAcademicSession(store);
  if (!session) {
    throw academicError(
      requestedId ? 'Academic session not found.' : 'Configure and activate an academic session first.',
      requestedId ? 404 : 409
    );
  }
  if (writable && !session.isCurrent) {
    throw academicError('Select the active academic session to make changes.', 409);
  }
  return session;
}

export async function ensureSystemFeeHeads(req) {
  const store = readProcurement(req);
  const existing = await store.find('feeHeads');
  const existingCodes = new Set(existing.map((h) => String(h.code || '').toUpperCase()));
  const missing = SYSTEM_FEE_HEADS.filter((h) => !existingCodes.has(h.code));
  if (!missing.length) return existing;

  const created = await writeProcurement(req, ['feeHeads'], async (txStore) => {
    const current = await txStore.find('feeHeads');
    const currentCodes = new Set(current.map((h) => String(h.code || '').toUpperCase()));
    for (const def of SYSTEM_FEE_HEADS) {
      if (!currentCodes.has(def.code)) {
        await txStore.create('feeHeads', {
          isSystem: true,
          isActive: true,
          taxRate: 0,
          taxInclusive: false,
          isOptional: false,
          isAmountEditable: true,
          isRefundable: false,
          crossModuleSource: 'none',
          autoPostFromSource: false,
          defaultTargetRules: {
            classNames: [],
            studentTypes: [],
            admissionTypes: [],
            genders: [],
            studentCategories: [],
          },
          ...def,
        });
      }
    }
    return txStore.find('feeHeads');
  });
  return created;
}

function sortFeeHeads(heads = []) {
  return [...heads].sort(
    (a, b) =>
      Number(a.allocationPriority ?? 50) - Number(b.allocationPriority ?? 50) ||
      Number(Boolean(b.isSystem)) - Number(Boolean(a.isSystem)) ||
      String(a.name || '').localeCompare(String(b.name || ''))
  );
}

function computeAnnualizedTotal(items = []) {
  const multiplier = {
    one_time: 1,
    annual: 1,
    half_yearly: 2,
    quarterly: 4,
    bi_monthly: 6,
  };
  return roundMoney(
    items.reduce((sum, item) => {
      const amt = Number(item.amount || 0);
      if (item.frequency === 'monthly') {
        const count = Array.isArray(item.applicableMonths) && item.applicableMonths.length
          ? item.applicableMonths.length
          : 12;
        return sum + amt * count;
      }
      if (item.frequency === 'custom') {
        const count = Array.isArray(item.customDueDates) && item.customDueDates.length
          ? item.customDueDates.length
          : 1;
        return sum + amt * count;
      }
      return sum + amt * (multiplier[item.frequency] || 1);
    }, 0)
  );
}

async function readHostelsAndRooms(req, store) {
  const schoolId = getSchool(req);
  const [hostels, rooms] = checkFallback()
    ? await Promise.all([store.find('hostels'), store.find('hostelRooms')])
    : await Promise.all([
        Hostel.find({ schoolId }).sort({ name: 1 }).lean(),
        HostelRoom.find({ schoolId }).sort({ block: 1, number: 1 }).lean(),
      ]);

  return hostels.map((hostel) => {
    const hId = idOf(hostel);
    const hostelRooms = rooms.filter((r) => idOf(r.hostelId) === hId);
    const roomTypes = [...new Set(hostelRooms.map((r) => r.roomType).filter(Boolean))];
    if (!roomTypes.length) roomTypes.push('Normal', 'Premium');
    return {
      ...hostel,
      roomTypes,
      roomCount: hostelRooms.length,
      bedCount: hostelRooms.reduce((sum, r) => sum + (r.beds?.length || 0), 0),
      rooms: hostelRooms.map((r) => ({
        _id: r._id || r.id,
        block: r.block || '',
        number: r.number,
        roomType: r.roomType || 'Normal',
        bedCount: r.beds?.length || 0,
      })),
    };
  });
}

function normalizeRouteShape(route) {
  const name = cleanText(route.name) || cleanText(route.routeName) || 'Unnamed route';
  const points = Array.isArray(route.points) && route.points.length
    ? route.points
    : (Array.isArray(route.stops) ? route.stops : []).map((stop, idx) => ({
        id: idOf(stop) || `legacy-stop-${idx}`,
        label: cleanText(stop?.label || stop?.address || stop) || `Stop ${idx + 1}`,
        placeId: cleanText(stop?.placeId),
      }));
  return {
    _id: idOf(route),
    name,
    status: route.status === 'inactive' || route.available === false ? 'inactive' : 'active',
    fare: route.fare ?? null,
    points: points.map((p) => ({
      id: p.id,
      label: p.label || p.address || '',
      address: p.address || '',
      streetAddress: p.streetAddress || '',
      postalCode: p.addressDetails?.postalCode || '',
      city: p.addressDetails?.city || '',
      location: p.addressDetails?.location || null,
      zoneName: p.zoneName || '',
      distanceKm: p.distanceKm ?? null,
      travelMinutes: p.travelMinutes ?? 0,
    })),
  };
}

function normalizeVehicleShape(vehicle) {
  const plate = cleanText(vehicle.plate) || cleanText(vehicle.registration);
  const vehicleType = VEHICLE_TYPES.includes(vehicle.vehicleType) ? vehicle.vehicleType : 'Non-AC Bus';
  return {
    _id: idOf(vehicle),
    name: cleanText(vehicle.name) || plate || 'Unnamed vehicle',
    plate,
    vehicleType,
    capacity: vehicle.capacity || 0,
    driverName: vehicle.driverName || '',
    status: vehicle.status === 'inactive' || vehicle.available === false ? 'inactive' : 'active',
    routeIds: vehicle.routeIds || [],
  };
}

function haversineKm(a, b) {
  if (!a?.lat || !a?.lng || !b?.lat || !b?.lng) return null;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);
  const h =
    sinLat * sinLat +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * sinLng * sinLng;
  return roundMoney(2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h))));
}

/**
 * Deterministic 4-layer Transport Fare Resolution Engine.
 * Priority: Stop Override -> Area/Zone -> Distance Slab -> Route Default -> Global Fallback
 * Followed by: Vehicle Override / Vehicle Type Adjustment -> Trip Direction (Round-Trip vs One-Way).
 */
export function resolveTransportFare(
  config = {},
  { route = null, stopId = '', vehicle = null, direction = 'round_trip', campusLocation = null } = {}
) {
  const routeConfigs = config.routeConfigs || [];
  const zones = (config.zones || []).filter((z) => z.isActive !== false);
  const slabs = (config.distanceSlabs || []).filter((s) => s.isActive !== false);
  const vehicleOverrides = config.vehicleOverrides || [];
  const vehicleTypeRules = config.vehicleTypeRules || [];

  const routeId = idOf(route);
  const routeConfig = routeConfigs.find((rc) => String(rc.routeId) === routeId) || null;
  const stopOverride = routeConfig?.stopOverrides?.find((so) => String(so.stopId) === String(stopId)) || null;
  const routePoint = route?.points?.find((p) => String(p.id) === String(stopId)) || null;

  if (stopOverride?.isBlocked) {
    return {
      blocked: true,
      baseSource: 'blocked',
      baseSourceLabel: 'Stop excluded from transport billing',
      baseFare: 0,
      vehicleRuleApplied: null,
      vehicleAdjustment: 0,
      direction,
      oneWayPercent: config.oneWayPercent ?? 60,
      finalMonthlyFare: 0,
      chargeableMonthsCount: Math.max(0, 12 - (config.exemptMonths?.length || 0)),
      estimatedAnnualFare: 0,
      cautionDeposit: Number(config.cautionDeposit || 0),
    };
  }

  // 1. Base Geographic Fare Waterfall
  let baseFare = 0;
  let baseSource = 'global_default';
  let baseSourceLabel = 'Default route fare';
  let matchedExplicitOneWay = null;
  let matchedZone = null;
  let matchedSlab = null;

  const effectiveDistanceKm =
    stopOverride?.distanceKm ??
    routePoint?.distanceKm ??
    haversineKm(campusLocation, routePoint?.location);

  if (stopOverride?.monthlyFare != null) {
    baseFare = Number(stopOverride.monthlyFare);
    matchedExplicitOneWay = stopOverride.oneWayFare ?? null;
    baseSource = 'stop_override';
    baseSourceLabel = `Stop override (${stopOverride.stopLabel || routePoint?.label || stopId})`;
  } else {
    // Zone matching by explicit zoneId, stop zoneName, postalCode, or locality keyword
    const stopPostal = cleanText(routePoint?.postalCode, 20).toLowerCase();
    const stopZoneName = keyOf(routePoint?.zoneName);
    const stopText = keyOf(`${routePoint?.label || ''} ${routePoint?.address || ''} ${routePoint?.streetAddress || ''}`);

    matchedZone =
      (stopOverride?.zoneId && zones.find((z) => z.id === stopOverride.zoneId)) ||
      (stopZoneName && zones.find((z) => keyOf(z.name) === stopZoneName || keyOf(z.code) === stopZoneName)) ||
      (stopPostal && zones.find((z) => (z.postalCodes || []).some((pc) => keyOf(pc) === stopPostal))) ||
      zones.find((z) => (z.localities || []).some((loc) => loc && stopText.includes(keyOf(loc))));

    if (matchedZone) {
      baseFare = Number(matchedZone.monthlyFare || 0);
      matchedExplicitOneWay = matchedZone.oneWayFare ?? null;
      baseSource = 'zone';
      baseSourceLabel = `Area / Zone: ${matchedZone.name}`;
    } else if (effectiveDistanceKm != null && slabs.length) {
      matchedSlab = [...slabs]
        .sort((a, b) => Number(a.minKm) - Number(b.minKm))
        .find((slab) => {
          const minOk = effectiveDistanceKm >= Number(slab.minKm);
          const maxOk = slab.maxKm == null ? true : effectiveDistanceKm <= Number(slab.maxKm);
          return minOk && maxOk;
        });

      if (matchedSlab) {
        baseFare = Number(matchedSlab.monthlyFare || 0);
        matchedExplicitOneWay = matchedSlab.oneWayFare ?? null;
        baseSource = 'distance_slab';
        baseSourceLabel = `Distance slab: ${matchedSlab.label} (${effectiveDistanceKm} km)`;
      }
    }

    if (baseSource === 'global_default') {
      if (routeConfig?.defaultFare != null) {
        baseFare = Number(routeConfig.defaultFare);
        baseSource = 'route_default';
        baseSourceLabel = `Route default (${route?.name || routeConfig.routeName || 'Route'})`;
      } else if (route?.fare != null) {
        baseFare = Number(route.fare);
        baseSource = 'route_default';
        baseSourceLabel = `Route fare (${route.name})`;
      } else {
        baseFare = Number(config.defaultRouteFare || 0);
        baseSourceLabel = 'Session default transport fare';
      }
    }
  }

  // 2. Vehicle / Vehicle-Type Layer
  let afterVehicle = baseFare;
  let vehicleRuleApplied = null;
  let vehicleAdjustment = 0;
  let usedFlatVehicleOverride = false;

  if (vehicle) {
    const vId = idOf(vehicle);
    const specificOverride = vehicleOverrides.find((vo) => String(vo.vehicleId) === vId);
    const typeRule =
      !specificOverride && vehicle.vehicleType
        ? vehicleTypeRules.find((vt) => vt.vehicleType === vehicle.vehicleType && vt.adjustmentMode !== 'none')
        : null;
    const rule = specificOverride || typeRule;

    if (rule) {
      if (rule.adjustmentMode === 'flat_override' && rule.monthlyOverrideFare != null) {
        afterVehicle = Number(rule.monthlyOverrideFare);
        vehicleAdjustment = roundMoney(afterVehicle - baseFare);
        usedFlatVehicleOverride = true;
        vehicleRuleApplied = specificOverride
          ? `Vehicle flat rate (${vehicle.plate || vehicle.name})`
          : `${vehicle.vehicleType} flat rate`;
      } else if (rule.adjustmentMode === 'fixed_addon') {
        vehicleAdjustment = roundMoney(Number(rule.amount || 0));
        afterVehicle = Math.max(0, roundMoney(baseFare + vehicleAdjustment));
        vehicleRuleApplied = specificOverride
          ? `Vehicle add-on (${vehicle.plate || vehicle.name})`
          : `${vehicle.vehicleType} add-on`;
      } else if (rule.adjustmentMode === 'percent_surcharge') {
        vehicleAdjustment = roundMoney((baseFare * Number(rule.amount || 0)) / 100);
        afterVehicle = Math.max(0, roundMoney(baseFare + vehicleAdjustment));
        vehicleRuleApplied = specificOverride
          ? `Vehicle surcharge ${rule.amount}% (${vehicle.plate || vehicle.name})`
          : `${vehicle.vehicleType} (${rule.amount > 0 ? '+' : ''}${rule.amount}%)`;
      }
    }
  }

  // 3. Trip Direction (Round-Trip vs One-Way)
  const oneWayPercent = Number(config.oneWayPercent ?? 60);
  let finalMonthlyFare = afterVehicle;
  if (direction === 'one_way') {
    if (!usedFlatVehicleOverride && vehicleAdjustment === 0 && matchedExplicitOneWay != null) {
      finalMonthlyFare = roundMoney(Number(matchedExplicitOneWay));
    } else {
      finalMonthlyFare = roundMoney((afterVehicle * oneWayPercent) / 100);
    }
  }

  const exemptCount = Array.isArray(config.exemptMonths) ? config.exemptMonths.length : 0;
  const chargeableMonthsCount = Math.max(0, 12 - exemptCount);

  return {
    blocked: false,
    effectiveDistanceKm,
    baseSource,
    baseSourceLabel,
    baseFare: roundMoney(baseFare),
    vehicleRuleApplied,
    vehicleAdjustment,
    afterVehicleFare: roundMoney(afterVehicle),
    direction,
    oneWayPercent,
    finalMonthlyFare: roundMoney(finalMonthlyFare),
    chargeableMonthsCount,
    estimatedAnnualFare: roundMoney(finalMonthlyFare * chargeableMonthsCount),
    cautionDeposit: roundMoney(Number(config.cautionDeposit || 0)),
  };
}

export async function getPaymentConfigWorkspace(req) {
  const store = readProcurement(req);
  const [sessions, session, settingsRaw, classInfo, feeHeadsRaw, hostels, rawRoutes, rawVehicles, rawRuns] =
    await Promise.all([
      store.find('academicSessions'),
      resolveTargetSession(req, store),
      readPaymentSettings(req),
      schoolClassOptions(store),
      ensureSystemFeeHeads(req),
      readHostelsAndRooms(req, store),
      store.find('transportRoutes'),
      store.find('transportVehicles'),
      store.find('transportRuns'),
    ]);

  const sessionId = idOf(session);
  const [classStructures, transportConfigs, hostelConfigs] = await Promise.all([
    store.find('classFeeStructures', { sessionId }),
    store.find('transportFeeConfigs', { sessionId }),
    store.find('hostelFeeConfigs', { sessionId }),
  ]);

  const sortedSessions = [...sessions].sort(
    (a, b) => new Date(b.startDate || 0) - new Date(a.startDate || 0)
  );
  const classes = classInfo?.classes?.length
    ? classInfo.classes.map((c) => ({
        ...c,
        name: normalizeClassName(c.name) || c.name,
        label: c.label || formatClassName(c.name),
      }))
    : (classInfo?.classRange?.classNames || []).map((name, i) => ({
        name: normalizeClassName(name) || name,
        label: formatClassName(name),
        sortOrder: i * 10,
      }));

  const campus = schoolAddress(settingsRaw);

  return {
    session: {
      _id: sessionId,
      sessionName: session.sessionName,
      isCurrent: Boolean(session.isCurrent),
      status: session.status,
      startDate: session.startDate,
      endDate: session.endDate,
      readOnly: !session.isCurrent,
    },
    sessions: sortedSessions.map((s) => ({
      _id: idOf(s),
      sessionName: s.sessionName,
      isCurrent: Boolean(s.isCurrent),
      status: s.status,
    })),
    globalPolicies: normalizeGlobalPolicies(settingsRaw),
    classes,
    classStructures: classStructures.sort(
      (a, b) => CLASS_ENUM.indexOf(a.className) - CLASS_ENUM.indexOf(b.className)
    ),
    transportReference: {
      routes: rawRoutes.map(normalizeRouteShape).sort((a, b) => a.name.localeCompare(b.name)),
      vehicles: rawVehicles.map(normalizeVehicleShape).sort((a, b) => a.name.localeCompare(b.name)),
      runsCount: rawRuns.filter((r) => String(r.sessionId) === sessionId).length,
      vehicleTypes: VEHICLE_TYPES,
      campusAddress: campus,
    },
    transportConfig: transportConfigs[0] || {
      sessionId,
      sessionName: session.sessionName,
      billingCycle: 'Monthly',
      dueDayOfMonth: 10,
      prorationPolicy: settingsRaw?.transportProrationPolicy || 'half_month_cutoff',
      oneWayPercent: 60,
      exemptMonths: [],
      cautionDeposit: 0,
      defaultRouteFare: 0,
      zones: [],
      distanceSlabs: [],
      vehicleTypeRules: [],
      vehicleOverrides: [],
      routeConfigs: [],
    },
    hostels,
    hostelConfigs,
    feeHeads: sortFeeHeads(feeHeadsRaw),
    metadata: {
      feeHeadCategories: FEE_HEAD_CATEGORIES,
      accountingTypes: FEE_ACCOUNTING_TYPES,
      frequencies: FEE_FREQUENCIES,
      assignmentModes: FEE_ASSIGNMENT_MODES,
      crossModuleSources: CROSS_MODULE_SOURCES,
      billingCycles: BILLING_CYCLES,
      prorationPolicies: PRORATION_POLICIES,
      vehicleTypes: VEHICLE_TYPES,
      lateFeePolicies: VALID_LATE_POLICIES,
    },
  };
}

export async function saveGlobalPaymentPolicies(req, body = {}) {
  const current = await readPaymentSettings(req);
  const normalized = normalizeGlobalPolicies({ ...current, ...body, currency: 'INR', currencySymbol: '₹' });

  if (Array.isArray(normalized.lateFeeSlabs)) {
    const sorted = [...normalized.lateFeeSlabs].sort((a, b) => Number(a.fromDay) - Number(b.fromDay));
    for (let i = 0; i < sorted.length; i += 1) {
      const slab = sorted[i];
      if (!Number.isInteger(Number(slab.fromDay)) || Number(slab.fromDay) < 1) {
        throw academicError('Each late fee slab must start on day 1 or later.');
      }
      if (slab.toDay != null && Number(slab.toDay) < Number(slab.fromDay)) {
        throw academicError('Late fee slab end day must be on or after its start day.');
      }
      if (Number(slab.amount) < 0) {
        throw academicError('Late fee slab amount cannot be negative.');
      }
      const next = sorted[i + 1];
      if (next && (slab.toDay == null || Number(slab.toDay) >= Number(next.fromDay))) {
        throw academicError('Late fee day slabs cannot overlap.');
      }
    }
    normalized.lateFeeSlabs = sorted.map((slab) => ({
      fromDay: Number(slab.fromDay),
      toDay: slab.toDay == null || slab.toDay === '' ? null : Number(slab.toDay),
      amount: roundMoney(Number(slab.amount || 0)),
      type: slab.type === 'percentage' ? 'percentage' : 'flat',
    }));
  }

  normalized.paymentAllocationOrder = normalized.paymentAllocationOrder.filter((k) =>
    VALID_ALLOCATION_BUCKETS.includes(k)
  );
  if (!normalized.paymentAllocationOrder.length) {
    normalized.paymentAllocationOrder = [...DEFAULT_GLOBAL_POLICIES.paymentAllocationOrder];
  }

  // Keep legacy lateFeesPercentage synchronized when policy is percentage.
  if (normalized.lateFeePolicy === 'Percentage') {
    normalized.lateFeesPercentage = Math.min(100, normalized.lateFeeAmount);
  }

  const saved = await storePaymentSettings(req, normalized);

  await logActivity({
    userId: req.user?._id || req.user?.id,
    action: 'UPDATE',
    module: 'settings',
    recordId: saved?._id || 'payment-global-policies',
    details: `Updated global payment configuration (${normalized.currencySymbol}, ${normalized.feePaymentCycle}, ${normalized.lateFeePolicy})`,
    ipAddress: req.ip,
    userAgent: req.headers['user-agent'],
  });

  return { globalPolicies: normalizeGlobalPolicies(saved) };
}

function validateClassStructureItems(rawItems = [], headsById, headsByCode) {
  if (!Array.isArray(rawItems) || !rawItems.length) {
    throw academicError('Add at least one fee item for the class.');
  }
  const seenKeys = new Set();
  return rawItems.map((raw, idx) => {
    const linkedHead =
      (raw.feeHeadId && headsById.get(String(raw.feeHeadId))) ||
      (raw.feeHeadCode && headsByCode.get(String(raw.feeHeadCode).toUpperCase())) ||
      null;
    const feeHeadCode = cleanText(raw.feeHeadCode || linkedHead?.code, 40).toUpperCase();
    const feeHeadName = cleanText(raw.feeHeadName || linkedHead?.name, 100);
    if (!feeHeadCode || !feeHeadName) {
      throw academicError(`Select or enter a valid fee head for row ${idx + 1}.`);
    }
    const frequency = VALID_CLASS_FREQUENCIES.includes(raw.frequency)
      ? raw.frequency
      : linkedHead?.defaultFrequency && VALID_CLASS_FREQUENCIES.includes(linkedHead.defaultFrequency)
        ? linkedHead.defaultFrequency
        : 'quarterly';
    const admissionScope = ['all', 'new_only', 'existing_only'].includes(raw.admissionScope)
      ? raw.admissionScope
      : 'all';
    const scholarScope = ['all', 'day_scholar_only', 'hosteller_only'].includes(raw.scholarScope)
      ? raw.scholarScope
      : 'all';
    const streamOrCategory = cleanText(raw.streamOrCategory, 60);

    const dupKey = `${feeHeadCode}::${admissionScope}::${scholarScope}::${keyOf(streamOrCategory)}`;
    if (seenKeys.has(dupKey)) {
      throw academicError(`Duplicate fee rule for "${feeHeadName}" with the same student scope.`);
    }
    seenKeys.add(dupKey);

    const applicableMonths = Array.isArray(raw.applicableMonths)
      ? [...new Set(raw.applicableMonths.map(Number).filter((m) => Number.isInteger(m) && m >= 1 && m <= 12))].sort((a, b) => a - b)
      : [];

    const customDueDates = Array.isArray(raw.customDueDates)
      ? [...new Set(raw.customDueDates.map((d) => cleanText(String(d), 20)).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)))].sort()
      : [];
    if (frequency === 'custom' && !customDueDates.length) {
      throw academicError(`Enter at least one due date for custom schedule item "${feeHeadName}".`);
    }

    const isDeposit = linkedHead?.accountingType === 'liability_deposit';
    return {
      ...(raw._id && mongoose.isObjectIdOrHexString(raw._id) && { _id: raw._id }),
      feeHeadId: linkedHead ? idOf(linkedHead) : raw.feeHeadId || undefined,
      feeHeadCode,
      feeHeadName,
      category: cleanText(raw.category || linkedHead?.category || 'academic', 40),
      amount: nonNegNumber(raw.amount, `${feeHeadName} amount`, { fallback: 0 }),
      frequency,
      applicableMonths,
      dueDayOfMonth: boundedInt(raw.dueDayOfMonth, 'Due day', 1, 28, 10),
      customDueDates,
      admissionScope,
      scholarScope,
      streamOrCategory,
      isMandatory: raw.isMandatory !== false,
      isRefundable: isDeposit ? true : Boolean(raw.isRefundable ?? linkedHead?.isRefundable),
      taxRate: nonNegNumber(raw.taxRate ?? linkedHead?.taxRate ?? 0, 'Tax rate', { fallback: 0, max: 100 }),
      notes: cleanText(raw.notes, 250),
    };
  });
}

export async function saveClassFeeStructure(req, body = {}) {
  await ensureSystemFeeHeads(req);
  const rawClassName = cleanText(body.className, 60);
  const className = normalizeClassName(rawClassName);
  if (!className || !CLASS_ENUM.includes(className)) {
    throw academicError('Choose a valid school class.');
  }

  const saved = await writeProcurement(req, configCollections, async (store) => {
    const session = await resolveTargetSession(req, store, { writable: true });
    const classInfo = await schoolClassOptions(store);
    const allowedClasses = (classInfo?.classes || []).map((c) => normalizeClassName(c.name) || c.name);
    if (allowedClasses.length && !allowedClasses.includes(className)) {
      throw academicError(`${formatClassName(className)} is outside the configured school class range.`, 409);
    }

    const heads = await store.find('feeHeads');
    const headsById = new Map(heads.map((h) => [idOf(h), h]));
    const headsByCode = new Map(heads.map((h) => [String(h.code || '').toUpperCase(), h]));

    const items = validateClassStructureItems(body.items, headsById, headsByCode);
    const billingCycle = BILLING_CYCLES.includes(body.billingCycle) ? body.billingCycle : 'Quarterly';
    const dueDayOfMonth = boundedInt(body.dueDayOfMonth, 'Due day of month', 1, 28, 10);
    const graceDays = boundedInt(body.graceDays, 'Grace period', 0, 90, 7);

    const lateFineOverride = {
      enabled: Boolean(body.lateFineOverride?.enabled),
      policy: VALID_LATE_POLICIES.includes(body.lateFineOverride?.policy)
        ? body.lateFineOverride.policy
        : 'Flat Fee',
      amount: nonNegNumber(body.lateFineOverride?.amount, 'Override fine amount', { fallback: 0 }),
      maxCapAmount: nonNegNumber(body.lateFineOverride?.maxCapAmount, 'Override fine cap', { fallback: 1000 }),
    };

    const payload = {
      sessionId: idOf(session),
      sessionName: session.sessionName,
      className,
      displayName: cleanText(body.displayName, 120) || `${formatClassName(className)} Fee Structure`,
      billingCycle,
      dueDayOfMonth,
      graceDays,
      lateFineOverride,
      items,
      annualizedTotal: computeAnnualizedTotal(items),
      isActive: body.isActive !== false,
      notes: cleanText(body.notes, 500),
      updatedBy: req.user?._id || req.user?.id,
      updatedByName: req.user?.name || req.user?.username || 'Administrator',
    };

    const existing = await store.one('classFeeStructures', { sessionId: idOf(session), className });
    if (existing) {
      return store.update('classFeeStructures', idOf(existing), payload);
    }
    return store.create('classFeeStructures', payload);
  });

  await logActivity({
    userId: req.user?._id || req.user?.id,
    action: 'UPDATE',
    module: 'settings',
    recordId: idOf(saved),
    details: `Saved fee structure for ${className} (${saved.items?.length || 0} fee heads)`,
    ipAddress: req.ip,
    userAgent: req.headers['user-agent'],
  });

  return { structure: saved };
}

export async function bulkApplyClassFeeStructure(req, body = {}) {
  await ensureSystemFeeHeads(req);
  const { sourceClassName, targetClassNames = [] } = body;
  if (!Array.isArray(targetClassNames) || !targetClassNames.length) {
    throw academicError('Select at least one target class to apply the fee structure.');
  }

  const savedStructures = await writeProcurement(req, configCollections, async (store) => {
    const session = await resolveTargetSession(req, store, { writable: true });
    const sessionId = idOf(session);
    const classInfo = await schoolClassOptions(store);
    const allowedSet = new Set((classInfo?.classes || []).map((c) => normalizeClassName(c.name) || c.name));

    let template = null;
    const normalizedSource = normalizeClassName(sourceClassName);
    if (sourceClassName) {
      if (!normalizedSource) throw academicError('Choose a valid source class.');
      template = await store.one('classFeeStructures', { sessionId, className: normalizedSource });
      if (!template) throw academicError(`Configure ${formatClassName(normalizedSource)} before cloning it to other classes.`, 404);
    }

    const heads = await store.find('feeHeads');
    const headsById = new Map(heads.map((h) => [idOf(h), h]));
    const headsByCode = new Map(heads.map((h) => [String(h.code || '').toUpperCase(), h]));

    const sourceItems = body.items?.length ? body.items : template?.items || [];
    const validatedItems = validateClassStructureItems(
      sourceItems.map(({ _id, ...rest }) => rest),
      headsById,
      headsByCode
    );

    const uniqueTargets = [
      ...new Set(targetClassNames.map((c) => normalizeClassName(cleanText(c, 60))).filter(Boolean)),
    ];
    if (!uniqueTargets.length) {
      throw academicError('Select valid target classes to apply the fee structure.');
    }
    const results = [];

    for (const targetClass of uniqueTargets) {
      if (!CLASS_ENUM.includes(targetClass) || (allowedSet.size && !allowedSet.has(targetClass))) {
        throw academicError(`${formatClassName(targetClass)} is outside the configured school class range.`, 409);
      }
      const clonedItems = validatedItems.map(({ _id, ...rest }) => ({ ...rest }));
      const payload = {
        sessionId,
        sessionName: session.sessionName,
        className: targetClass,
        displayName: `${formatClassName(targetClass)} Fee Structure`,
        billingCycle: BILLING_CYCLES.includes(body.billingCycle || template?.billingCycle)
          ? body.billingCycle || template?.billingCycle
          : 'Quarterly',
        dueDayOfMonth: boundedInt(body.dueDayOfMonth ?? template?.dueDayOfMonth, 'Due day', 1, 28, 10),
        graceDays: boundedInt(body.graceDays ?? template?.graceDays, 'Grace period', 0, 90, 7),
        lateFineOverride: template?.lateFineOverride || { enabled: false, policy: 'Flat Fee', amount: 0, maxCapAmount: 1000 },
        items: clonedItems,
        annualizedTotal: computeAnnualizedTotal(clonedItems),
        isActive: true,
        notes: cleanText(body.notes ?? template?.notes, 500),
        updatedBy: req.user?._id || req.user?.id,
        updatedByName: req.user?.name || req.user?.username || 'Administrator',
      };

      const existing = await store.one('classFeeStructures', { sessionId, className: targetClass });
      results.push(
        existing
          ? await store.update('classFeeStructures', idOf(existing), payload)
          : await store.create('classFeeStructures', payload)
      );
    }

    return results;
  });

  await logActivity({
    userId: req.user?._id || req.user?.id,
    action: 'UPDATE',
    module: 'settings',
    recordId: 'bulk-class-fee-structure',
    details: `Applied fee structure to ${savedStructures.length} class(es)`,
    ipAddress: req.ip,
    userAgent: req.headers['user-agent'],
  });

  return { structures: savedStructures };
}

export async function saveTransportFeeConfig(req, body = {}) {
  const saved = await writeProcurement(
    req,
    [...configCollections, 'transportRoutes', 'transportVehicles'],
    async (store) => {
      const session = await resolveTargetSession(req, store, { writable: true });
      const sessionId = idOf(session);
      const [routes, vehicles] = await Promise.all([
        store.find('transportRoutes'),
        store.find('transportVehicles'),
      ]);
      const routesById = new Map(routes.map((r) => [idOf(r), r]));
      const vehiclesById = new Map(vehicles.map((v) => [idOf(v), v]));

      // 1. Zones
      const zoneNames = new Set();
      const zones = (Array.isArray(body.zones) ? body.zones : []).map((z, idx) => {
        const name = cleanText(z.name, 100);
        if (!name) throw academicError(`Enter a name for transport zone ${idx + 1}.`);
        if (zoneNames.has(keyOf(name))) throw academicError(`Duplicate transport zone "${name}".`);
        zoneNames.add(keyOf(name));
        return {
          id: cleanText(z.id, 60) || randomUUID(),
          name,
          code: cleanText(z.code, 30).toUpperCase(),
          description: cleanText(z.description, 250),
          monthlyFare: nonNegNumber(z.monthlyFare, `${name} monthly fare`, { fallback: 0 }),
          oneWayFare: nonNegNumber(z.oneWayFare, `${name} one-way fare`, { allowNull: true }),
          postalCodes: Array.isArray(z.postalCodes)
            ? z.postalCodes.map((p) => cleanText(String(p), 20)).filter(Boolean)
            : String(z.postalCodes || '').split(',').map((p) => p.trim()).filter(Boolean),
          localities: Array.isArray(z.localities)
            ? z.localities.map((l) => cleanText(String(l), 80)).filter(Boolean)
            : String(z.localities || '').split(',').map((l) => l.trim()).filter(Boolean),
          isActive: z.isActive !== false,
        };
      });

      // 2. Distance Slabs (overlap validation)
      const slabs = (Array.isArray(body.distanceSlabs) ? body.distanceSlabs : []).map((s, idx) => {
        const minKm = nonNegNumber(s.minKm, `Distance slab ${idx + 1} min km`, { fallback: 0, max: 1000 });
        const maxKm = nonNegNumber(s.maxKm, `Distance slab ${idx + 1} max km`, { allowNull: true, max: 1000 });
        if (maxKm != null && maxKm <= minKm) {
          throw academicError(`Distance slab "${s.label || idx + 1}" max km must exceed min km.`);
        }
        return {
          id: cleanText(s.id, 60) || randomUUID(),
          label: cleanText(s.label, 80) || (maxKm == null ? `${minKm}+ km` : `${minKm}–${maxKm} km`),
          minKm,
          maxKm,
          monthlyFare: nonNegNumber(s.monthlyFare, 'Distance slab monthly fare', { fallback: 0 }),
          oneWayFare: nonNegNumber(s.oneWayFare, 'Distance slab one-way fare', { allowNull: true }),
          isActive: s.isActive !== false,
        };
      });

      const activeSlabs = slabs.filter((s) => s.isActive !== false).sort((a, b) => a.minKm - b.minKm);
      for (let i = 0; i < activeSlabs.length - 1; i += 1) {
        const curr = activeSlabs[i];
        const next = activeSlabs[i + 1];
        if (curr.maxKm == null || curr.maxKm > next.minKm) {
          throw academicError(
            `Distance slabs "${curr.label}" and "${next.label}" overlap. Keep km ranges non-overlapping.`
          );
        }
      }

      // 3. Vehicle Type Rules
      const seenVehicleTypes = new Set();
      const vehicleTypeRules = (Array.isArray(body.vehicleTypeRules) ? body.vehicleTypeRules : [])
        .filter((r) => VEHICLE_TYPES.includes(r.vehicleType))
        .map((r) => {
          if (seenVehicleTypes.has(r.vehicleType)) {
            throw academicError(`Duplicate pricing rule for vehicle type "${r.vehicleType}".`);
          }
          seenVehicleTypes.add(r.vehicleType);
          const mode = ['none', 'fixed_addon', 'percent_surcharge', 'flat_override'].includes(r.adjustmentMode)
            ? r.adjustmentMode
            : 'none';
          return {
            vehicleType: r.vehicleType,
            adjustmentMode: mode,
            amount: Number.isFinite(Number(r.amount)) ? roundMoney(Number(r.amount)) : 0,
            monthlyOverrideFare:
              mode === 'flat_override'
                ? nonNegNumber(r.monthlyOverrideFare, `${r.vehicleType} override fare`, { fallback: 0 })
                : null,
            notes: cleanText(r.notes, 200),
          };
        });

      // 4. Vehicle-Specific Overrides
      const seenVehicleIds = new Set();
      const vehicleOverrides = (Array.isArray(body.vehicleOverrides) ? body.vehicleOverrides : []).map((vo) => {
        const vehicle = vehiclesById.get(String(vo.vehicleId));
        if (!vehicle) throw academicError('Selected vehicle was not found in Transport Fleet.', 404);
        if (seenVehicleIds.has(String(vo.vehicleId))) {
          throw academicError(`Duplicate override for vehicle "${vehicle.plate || vehicle.name}".`);
        }
        seenVehicleIds.add(String(vo.vehicleId));
        const mode = ['fixed_addon', 'percent_surcharge', 'flat_override'].includes(vo.adjustmentMode)
          ? vo.adjustmentMode
          : 'fixed_addon';
        return {
          vehicleId: String(vo.vehicleId),
          vehicleName: vehicle.name || '',
          plate: vehicle.plate || vehicle.registration || '',
          adjustmentMode: mode,
          amount: Number.isFinite(Number(vo.amount)) ? roundMoney(Number(vo.amount)) : 0,
          monthlyOverrideFare:
            mode === 'flat_override'
              ? nonNegNumber(vo.monthlyOverrideFare, 'Vehicle flat override fare', { fallback: 0 })
              : null,
          notes: cleanText(vo.notes, 200),
        };
      });

      // 5. Route & Stop Overrides
      const seenRouteIds = new Set();
      const routeConfigs = (Array.isArray(body.routeConfigs) ? body.routeConfigs : []).map((rc) => {
        const route = routesById.get(String(rc.routeId));
        if (!route) throw academicError('Selected route was not found in Transport module.', 404);
        if (seenRouteIds.has(String(rc.routeId))) {
          throw academicError(`Duplicate transport route configuration for "${route.name}".`);
        }
        seenRouteIds.add(String(rc.routeId));
        const pointIds = new Set((route.points || []).map((p) => String(p.id)));

        const stopOverrides = (Array.isArray(rc.stopOverrides) ? rc.stopOverrides : []).map((so) => {
          if (pointIds.size && !pointIds.has(String(so.stopId))) {
            throw academicError(`Stop "${so.stopLabel || so.stopId}" does not belong to route "${route.name}".`);
          }
          const point = (route.points || []).find((p) => String(p.id) === String(so.stopId));
          return {
            stopId: String(so.stopId),
            stopLabel: cleanText(so.stopLabel || point?.label, 200),
            zoneId: cleanText(so.zoneId, 60),
            distanceKm: nonNegNumber(so.distanceKm, 'Stop distance (km)', { allowNull: true, max: 1000 }),
            monthlyFare: nonNegNumber(so.monthlyFare, 'Stop monthly fare', { allowNull: true }),
            oneWayFare: nonNegNumber(so.oneWayFare, 'Stop one-way fare', { allowNull: true }),
            isBlocked: Boolean(so.isBlocked),
          };
        });

        return {
          routeId: String(rc.routeId),
          routeName: route.name || route.routeName || '',
          defaultFare: nonNegNumber(rc.defaultFare, 'Route default fare', { allowNull: true }),
          stopOverrides,
        };
      });

      const payload = {
        sessionId,
        sessionName: session.sessionName,
        billingCycle: BILLING_CYCLES.includes(body.billingCycle) ? body.billingCycle : 'Monthly',
        dueDayOfMonth: boundedInt(body.dueDayOfMonth, 'Due day of month', 1, 28, 10),
        prorationPolicy: PRORATION_POLICIES.includes(body.prorationPolicy)
          ? body.prorationPolicy
          : 'half_month_cutoff',
        oneWayPercent: nonNegNumber(body.oneWayPercent, 'One-way fare percentage', { fallback: 60, max: 100 }),
        exemptMonths: Array.isArray(body.exemptMonths)
          ? [...new Set(body.exemptMonths.map(Number).filter((m) => Number.isInteger(m) && m >= 1 && m <= 12))].sort((a, b) => a - b)
          : [],
        cautionDeposit: nonNegNumber(body.cautionDeposit, 'Transport caution deposit', { fallback: 0 }),
        defaultRouteFare: nonNegNumber(body.defaultRouteFare, 'Default transport fare', { fallback: 0 }),
        zones,
        distanceSlabs: slabs,
        vehicleTypeRules,
        vehicleOverrides,
        routeConfigs,
        notes: cleanText(body.notes, 500),
        updatedBy: req.user?._id || req.user?.id,
        updatedByName: req.user?.name || req.user?.username || 'Administrator',
      };

      const existing = await store.one('transportFeeConfigs', { sessionId });
      return existing
        ? store.update('transportFeeConfigs', idOf(existing), payload)
        : store.create('transportFeeConfigs', payload);
    }
  );

  await logActivity({
    userId: req.user?._id || req.user?.id,
    action: 'UPDATE',
    module: 'settings',
    recordId: idOf(saved),
    details: `Updated transport payment configuration (${saved.zones?.length || 0} zones, ${saved.distanceSlabs?.length || 0} distance slabs)`,
    ipAddress: req.ip,
    userAgent: req.headers['user-agent'],
  });

  return { transportConfig: saved };
}

export async function simulateTransportFare(req, input = {}) {
  const store = readProcurement(req);
  const [session, settingsRaw, rawRoutes, rawVehicles] = await Promise.all([
    resolveTargetSession(req, store, { sessionId: input.sessionId }),
    readPaymentSettings(req),
    store.find('transportRoutes'),
    store.find('transportVehicles'),
  ]);
  const sessionId = idOf(session);
  const storedConfig = (await store.one('transportFeeConfigs', { sessionId })) || {};
  const config = input.draftConfig ? { ...storedConfig, ...input.draftConfig } : storedConfig;

  const routeRaw = input.routeId ? rawRoutes.find((r) => idOf(r) === String(input.routeId)) : null;
  const route = routeRaw ? normalizeRouteShape(routeRaw) : null;
  const vehicleRaw = input.vehicleId ? rawVehicles.find((v) => idOf(v) === String(input.vehicleId)) : null;
  const vehicle = vehicleRaw
    ? normalizeVehicleShape(vehicleRaw)
    : input.vehicleType
      ? { vehicleType: input.vehicleType }
      : null;

  const campusLocation = schoolAddress(settingsRaw)?.location || null;
  return resolveTransportFare(config, {
    route,
    stopId: cleanText(input.stopId, 80),
    vehicle,
    direction: input.direction === 'one_way' ? 'one_way' : 'round_trip',
    campusLocation,
  });
}

export async function saveHostelFeeConfig(req, body = {}) {
  const hostelId = cleanText(body.hostelId, 80);
  if (!hostelId) throw academicError('Choose a hostel to configure.');

  const saved = await writeProcurement(req, [...configCollections, 'hostels', 'hostelRooms'], async (store) => {
    const session = await resolveTargetSession(req, store, { writable: true });
    const sessionId = idOf(session);
    const schoolId = getSchool(req);

    const [hostel, rooms] = checkFallback()
      ? await Promise.all([
          store.get('hostels', hostelId),
          store.find('hostelRooms', { hostelId }),
        ])
      : await Promise.all([
          mongoose.isObjectIdOrHexString(hostelId)
            ? Hostel.findOne({ _id: hostelId, schoolId }).lean()
            : null,
          mongoose.isObjectIdOrHexString(hostelId)
            ? HostelRoom.find({ hostelId, schoolId }).lean()
            : [],
        ]);

    if (!hostel) throw academicError('Hostel not found in this school.', 404);
    const roomsById = new Map(rooms.map((r) => [idOf(r), r]));

    const seenRoomTypes = new Set();
    const roomTypeTariffs = (Array.isArray(body.roomTypeTariffs) ? body.roomTypeTariffs : []).map((rt, idx) => {
      const roomType = cleanText(rt.roomType, 50);
      if (!roomType) throw academicError(`Enter a room type for tariff row ${idx + 1}.`);
      if (seenRoomTypes.has(keyOf(roomType))) {
        throw academicError(`Duplicate tariff for room type "${roomType}".`);
      }
      seenRoomTypes.add(keyOf(roomType));
      return {
        roomType,
        monthlyRoomRent: nonNegNumber(rt.monthlyRoomRent, `${roomType} room rent`, { fallback: 0 }),
        monthlyMessFee: nonNegNumber(rt.monthlyMessFee, `${roomType} mess fee`, { fallback: 0 }),
        monthlyLaundryFee: nonNegNumber(rt.monthlyLaundryFee, `${roomType} laundry fee`, { fallback: 0 }),
        monthlyUtilityFee: nonNegNumber(rt.monthlyUtilityFee, `${roomType} utility fee`, { fallback: 0 }),
        cautionDepositOverride: nonNegNumber(rt.cautionDepositOverride, `${roomType} deposit override`, {
          allowNull: true,
        }),
        isActive: rt.isActive !== false,
      };
    });

    if (!roomTypeTariffs.length) {
      throw academicError('Configure at least one room-type tariff for this hostel.');
    }

    const seenRoomIds = new Set();
    const roomOverrides = (Array.isArray(body.roomOverrides) ? body.roomOverrides : []).map((ro) => {
      const room = roomsById.get(String(ro.roomId));
      if (!room) throw academicError('Selected room does not belong to this hostel.', 404);
      if (seenRoomIds.has(String(ro.roomId))) {
        throw academicError(`Duplicate room override for room "${room.number}".`);
      }
      seenRoomIds.add(String(ro.roomId));
      return {
        roomId: String(ro.roomId),
        block: room.block || '',
        roomNumber: room.number || '',
        roomType: room.roomType || 'Normal',
        monthlyRoomRent: nonNegNumber(ro.monthlyRoomRent, `Room ${room.number} rent`, { fallback: 0 }),
        monthlyMessFee: nonNegNumber(ro.monthlyMessFee, `Room ${room.number} mess fee`, { fallback: 0 }),
        notes: cleanText(ro.notes, 200),
      };
    });

    const customAddons = (Array.isArray(body.customAddons) ? body.customAddons : []).map((addon, idx) => {
      const name = cleanText(addon.name, 80);
      if (!name) throw academicError(`Enter a name for hostel add-on ${idx + 1}.`);
      return {
        id: cleanText(addon.id, 60) || randomUUID(),
        feeHeadId: mongoose.isObjectIdOrHexString(addon.feeHeadId) ? addon.feeHeadId : null,
        name,
        amount: nonNegNumber(addon.amount, `${name} amount`, { fallback: 0 }),
        frequency: ['one_time', 'monthly', 'quarterly', 'annual'].includes(addon.frequency)
          ? addon.frequency
          : 'monthly',
        isOptional: addon.isOptional !== false,
      };
    });

    const payload = {
      sessionId,
      sessionName: session.sessionName,
      hostelId: idOf(hostel),
      hostelName: hostel.name,
      billingCycle: BILLING_CYCLES.includes(body.billingCycle) ? body.billingCycle : 'Monthly',
      dueDayOfMonth: boundedInt(body.dueDayOfMonth, 'Due day of month', 1, 28, 10),
      prorationPolicy: PRORATION_POLICIES.includes(body.prorationPolicy)
        ? body.prorationPolicy
        : 'half_month_cutoff',
      transferAdjustmentPolicy: ['immediate_prorate', 'next_cycle'].includes(body.transferAdjustmentPolicy)
        ? body.transferAdjustmentPolicy
        : 'immediate_prorate',
      cautionDeposit: nonNegNumber(body.cautionDeposit, 'Hostel caution deposit', { fallback: 0 }),
      admissionKitFee: nonNegNumber(body.admissionKitFee, 'Hostel admission kit fee', { fallback: 0 }),
      messRebateEnabled: body.messRebateEnabled !== false,
      messRebateMinDays: boundedInt(body.messRebateMinDays, 'Mess rebate min days', 1, 60, 7),
      messRebatePerDay: nonNegNumber(body.messRebatePerDay, 'Mess rebate per day', { fallback: 0 }),
      roomTypeTariffs,
      roomOverrides,
      customAddons,
      isActive: body.isActive !== false,
      notes: cleanText(body.notes, 500),
      updatedBy: req.user?._id || req.user?.id,
      updatedByName: req.user?.name || req.user?.username || 'Administrator',
    };

    const existing = await store.one('hostelFeeConfigs', { sessionId, hostelId: idOf(hostel) });
    return existing
      ? store.update('hostelFeeConfigs', idOf(existing), payload)
      : store.create('hostelFeeConfigs', payload);
  });

  await logActivity({
    userId: req.user?._id || req.user?.id,
    action: 'UPDATE',
    module: 'settings',
    recordId: idOf(saved),
    details: `Updated hostel fee configuration for ${saved.hostelName}`,
    ipAddress: req.ip,
    userAgent: req.headers['user-agent'],
  });

  return { hostelConfig: saved };
}

function buildFeeCode(name) {
  const base = String(name || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 28);
  return base || `CUSTOM_${randomUUID().slice(0, 6).toUpperCase()}`;
}

export async function saveFeeHead(req, id, body = {}) {
  await ensureSystemFeeHeads(req);

  const saved = await writeProcurement(req, ['feeHeads'], async (store) => {
    const existing = id ? await store.get('feeHeads', id) : null;
    if (id && !existing) throw academicError('Fee head not found.', 404);

    const name = cleanText(body.name, 100);
    if (!name) throw academicError('Enter a fee head name.');

    const rawCode = cleanText(body.code || existing?.code || buildFeeCode(name), 40)
      .toUpperCase()
      .replace(/[^A-Z0-9_-]/g, '_');
    if (!/^[A-Z0-9][A-Z0-9_-]{0,39}$/.test(rawCode)) {
      throw academicError('Enter a valid uppercase code using letters, numbers, or underscores.');
    }

    const code = existing?.isSystem ? existing.code : rawCode;
    const allHeads = await store.find('feeHeads');
    if (allHeads.some((h) => idOf(h) !== id && String(h.code).toUpperCase() === code)) {
      throw academicError(`A fee head with code "${code}" already exists.`, 409);
    }

    const accountingType = FEE_ACCOUNTING_TYPES.includes(body.accountingType)
      ? body.accountingType
      : existing?.accountingType || 'revenue';
    const category = FEE_HEAD_CATEGORIES.includes(body.category)
      ? body.category
      : existing?.category || 'custom';
    const isDeposit = accountingType === 'liability_deposit';
    const isFine = accountingType === 'fine';

    const defaultFrequency = FEE_FREQUENCIES.includes(body.defaultFrequency)
      ? body.defaultFrequency
      : existing?.defaultFrequency || 'one_time';
    const assignmentMode = FEE_ASSIGNMENT_MODES.includes(body.assignmentMode)
      ? body.assignmentMode
      : existing?.assignmentMode || 'manual';
    const crossModuleSource = CROSS_MODULE_SOURCES.includes(body.crossModuleSource)
      ? body.crossModuleSource
      : existing?.crossModuleSource || 'none';

    const targetRules = body.defaultTargetRules || existing?.defaultTargetRules || {};
    const payload = {
      name,
      code,
      category,
      accountingType,
      defaultFrequency,
      defaultAmount: nonNegNumber(body.defaultAmount, 'Default amount', { fallback: 0 }),
      isAmountEditable: body.isAmountEditable ?? existing?.isAmountEditable ?? true,
      taxRate: nonNegNumber(body.taxRate, 'Tax / GST rate (%)', { fallback: 0, max: 100 }),
      taxInclusive: Boolean(body.taxInclusive),
      isRefundable: isDeposit ? true : Boolean(body.isRefundable),
      isDiscountable: isDeposit || isFine ? false : body.isDiscountable ?? true,
      allowPartialPayment: isDeposit || isFine ? false : body.allowPartialPayment ?? true,
      isOptional: Boolean(body.isOptional),
      assignmentMode,
      defaultTargetRules: {
        classNames: Array.isArray(targetRules.classNames) ? targetRules.classNames.filter(Boolean) : [],
        studentTypes: Array.isArray(targetRules.studentTypes) ? targetRules.studentTypes.filter(Boolean) : [],
        admissionTypes: Array.isArray(targetRules.admissionTypes) ? targetRules.admissionTypes.filter(Boolean) : [],
        genders: Array.isArray(targetRules.genders) ? targetRules.genders.filter(Boolean) : [],
        studentCategories: Array.isArray(targetRules.studentCategories) ? targetRules.studentCategories.filter(Boolean) : [],
      },
      crossModuleSource,
      autoPostFromSource: Boolean(body.autoPostFromSource),
      allocationPriority: boundedInt(
        body.allocationPriority,
        'Allocation priority',
        1,
        999,
        existing?.allocationPriority ?? 50
      ),
      description: cleanText(body.description, 300),
      isSystem: Boolean(existing?.isSystem),
      isActive: body.isActive ?? existing?.isActive ?? true,
    };

    return existing
      ? store.update('feeHeads', idOf(existing), payload)
      : store.create('feeHeads', payload);
  });

  await logActivity({
    userId: req.user?._id || req.user?.id,
    action: id ? 'UPDATE' : 'CREATE',
    module: 'settings',
    recordId: idOf(saved),
    details: `${id ? 'Updated' : 'Created'} fee head ${saved.name} (${saved.code})`,
    ipAddress: req.ip,
    userAgent: req.headers['user-agent'],
  });

  return { feeHead: saved };
}

export async function deleteFeeHead(req, id) {
  const removed = await writeProcurement(req, configCollections, async (store) => {
    const existing = await store.get('feeHeads', id);
    if (!existing) throw academicError('Fee head not found.', 404);
    if (existing.isSystem) {
      throw academicError('System fee heads cannot be deleted. You can deactivate or customize them instead.', 409);
    }

    const session = await activeAcademicSession(store).catch(() => null);
    if (session) {
      const structures = await store.find('classFeeStructures', { sessionId: idOf(session) });
      const inUse = structures.some((s) =>
        (s.items || []).some((item) => String(item.feeHeadId) === idOf(existing) || item.feeHeadCode === existing.code)
      );
      if (inUse) {
        throw academicError('This custom fee head is active in a class fee structure. Remove it from classes or deactivate it first.', 409);
      }
    }

    await store.remove('feeHeads', idOf(existing));
    return existing;
  });

  await logActivity({
    userId: req.user?._id || req.user?.id,
    action: 'DELETE',
    module: 'settings',
    recordId: idOf(removed),
    details: `Deleted custom fee head ${removed.name} (${removed.code})`,
    ipAddress: req.ip,
    userAgent: req.headers['user-agent'],
  });

  return { deleted: true, id: idOf(removed) };
}

export async function clonePaymentConfiguration(req, body = {}) {
  const sourceSessionId = cleanText(body.sourceSessionId, 80);
  const scopes = Array.isArray(body.scopes) && body.scopes.length
    ? body.scopes
    : ['school', 'transport', 'hostel'];
  if (!sourceSessionId) throw academicError('Choose a source academic session to copy from.');

  const summary = await writeProcurement(req, configCollections, async (store) => {
    const targetSession = await resolveTargetSession(req, store, { writable: true });
    const targetSessionId = idOf(targetSession);
    if (sourceSessionId === targetSessionId) {
      throw academicError('Choose a different source session to copy rules from.');
    }
    const sourceSession = await store.get('academicSessions', sourceSessionId);
    if (!sourceSession) throw academicError('Source academic session not found.', 404);

    const counts = { classStructures: 0, transportCopied: false, hostelConfigs: 0 };

    if (scopes.includes('school')) {
      const sourceClasses = await store.find('classFeeStructures', { sessionId: sourceSessionId });
      for (const src of sourceClasses) {
        const payload = {
          sessionId: targetSessionId,
          sessionName: targetSession.sessionName,
          className: src.className,
          displayName: src.displayName,
          billingCycle: src.billingCycle,
          dueDayOfMonth: src.dueDayOfMonth,
          graceDays: src.graceDays,
          lateFineOverride: src.lateFineOverride,
          items: (src.items || []).map(({ _id, ...item }) => ({ ...item })),
          annualizedTotal: src.annualizedTotal,
          isActive: src.isActive,
          notes: src.notes,
          updatedBy: req.user?._id || req.user?.id,
          updatedByName: req.user?.name || req.user?.username || 'Administrator',
        };
        const existing = await store.one('classFeeStructures', {
          sessionId: targetSessionId,
          className: src.className,
        });
        if (existing) await store.update('classFeeStructures', idOf(existing), payload);
        else await store.create('classFeeStructures', payload);
        counts.classStructures += 1;
      }
    }

    if (scopes.includes('transport')) {
      const srcTransport = await store.one('transportFeeConfigs', { sessionId: sourceSessionId });
      if (srcTransport) {
        const { _id, id: _idAlias, createdAt: _createdAt, updatedAt: _updatedAt, ...rest } = srcTransport;
        const payload = {
          ...rest,
          sessionId: targetSessionId,
          sessionName: targetSession.sessionName,
          updatedBy: req.user?._id || req.user?.id,
          updatedByName: req.user?.name || req.user?.username || 'Administrator',
        };
        const existing = await store.one('transportFeeConfigs', { sessionId: targetSessionId });
        if (existing) await store.update('transportFeeConfigs', idOf(existing), payload);
        else await store.create('transportFeeConfigs', payload);
        counts.transportCopied = true;
      }
    }

    if (scopes.includes('hostel')) {
      const srcHostels = await store.find('hostelFeeConfigs', { sessionId: sourceSessionId });
      for (const src of srcHostels) {
        const { _id, id: _idAlias, createdAt: _createdAt, updatedAt: _updatedAt, ...rest } = src;
        const payload = {
          ...rest,
          sessionId: targetSessionId,
          sessionName: targetSession.sessionName,
          updatedBy: req.user?._id || req.user?.id,
          updatedByName: req.user?.name || req.user?.username || 'Administrator',
        };
        const existing = await store.one('hostelFeeConfigs', {
          sessionId: targetSessionId,
          hostelId: src.hostelId,
        });
        if (existing) await store.update('hostelFeeConfigs', idOf(existing), payload);
        else await store.create('hostelFeeConfigs', payload);
        counts.hostelConfigs += 1;
      }
    }

    return { sourceSessionName: sourceSession.sessionName, targetSessionName: targetSession.sessionName, counts };
  });

  await logActivity({
    userId: req.user?._id || req.user?.id,
    action: 'CREATE',
    module: 'settings',
    recordId: 'clone-payment-config',
    details: `Cloned payment configuration from ${summary.sourceSessionName} to ${summary.targetSessionName}`,
    ipAddress: req.ip,
    userAgent: req.headers['user-agent'],
  });

  return summary;
}

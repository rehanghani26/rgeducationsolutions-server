// 1. Node.js built-in modules
import crypto from 'crypto';

// 2. External packages
import mongoose from 'mongoose';

// File: commonUtil.js
// Centralized common helpers and validation routines.

// Trims and lowercases an email address.
export const normalizeEmail = (email = '') => String(email || '').trim().toLowerCase();

// Returns a real parent email address, omitting internal placeholder addresses.
export const realParentEmail = (email = '') => {
  const normalized = normalizeEmail(email);
  return normalized && !normalized.endsWith('@parent.school.local') ? normalized : '';
};

// Formats a value as a CSV cell, prefixing formula-like characters for spreadsheet safety.
export const spreadsheetCell = (value) => {
  const text = String(value ?? '');
  const safe = /^[\s\u0000-\u001f]*[=+\-@]/u.test(text) || /^[\t\r\n]/.test(text) ? `'${text}` : text;
  return `"${safe.replaceAll('"', '""')}"`;
};

// Serializes column definitions and row objects into a UTF-8 BOM CSV string.
export const recordsToCsv = (columns, records) => {
  const header = columns.map(([label]) => spreadsheetCell(label)).join(',');
  const rows = records.map((record) => columns
    .map(([, readValue]) => spreadsheetCell(readValue(record)))
    .join(','));
  return `\uFEFF${[header, ...rows].join('\r\n')}`;
};

// Validates whether a string matches a standard email format.
export const isValidEmail = (email) => {
  if (!email || typeof email !== 'string') return false;
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  return emailRegex.test(email.trim());
};

// Validates a standard contact/phone number (10 to 15 digits).
export const isValidPhone = (phone) => {
  if (!phone) return false;
  const digits = String(phone).replace(/\D/g, '');
  return digits.length >= 7 && digits.length <= 15;
};

// Constructs a full name from an object containing `name`, `firstName`, and `lastName`.
export const formatFullName = (data = {}) => {
  if (!data) return '';
  if (data.name && String(data.name).trim()) return String(data.name).trim();
  const first = data.firstName || '';
  const last = data.lastName || '';
  return `${first} ${last}`.trim();
};

// Generates a collision-resistant temporary password with prefix and random entropy.
export const generateSecurePassword = (prefix = 'Pass@') => {
  const randomChars = crypto.randomBytes(4).toString('hex');
  const randomNum = Math.floor(100 + Math.random() * 900);
  return `${prefix}${randomChars}${randomNum}`;
};

// Formats a date into YYYY-MM-DD string representation safely.
export const dateOnly = (value) => {
  if (!value) return '';
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return String(value).slice(0, 10);
  return parsed.toISOString().slice(0, 10);
};

// Checks whether an input is a valid date.
export const isValidDate = (value) => {
  if (!value) return false;
  const d = new Date(value);
  return !Number.isNaN(d.getTime());
};

// Escapes regex special characters to prevent ReDoS and regex injection.
export const escapeRegex = (str = '') => {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
};

// Checks whether a given string or value is a valid MongoDB ObjectId.
export const isValidObjectId = (value) => {
  return Boolean(value && mongoose.Types.ObjectId.isValid(String(value)));
};

// Safely parses a JSON string, returning a fallback value upon error.
export const safeParseJson = (jsonString, fallback = null) => {
  try {
    return JSON.parse(jsonString);
  } catch {
    return fallback;
  }
};

// Normalizes an array of attachments ensuring titles and URLs are populated.
export const cleanAttachments = (attachments = []) => {
  if (!Array.isArray(attachments)) return [];
  return attachments
    .filter((item) => item?.title || item?.url)
    .map((item) => ({
      title: item.title || item.url || 'Attachment',
      url: item.url || '',
      type: item.type || 'link',
    }));
};

// Formats a number into Indian Rupee Currency string.
export const formatCurrency = (val = 0, currency = '₹') => {
  const n = Number(val);
  if (Number.isNaN(n)) return `${currency}0`;
  return `${currency}${n.toLocaleString('en-IN')}`;
};

// Formats a date into a localized string representation.
export const formatDate = (
  date,
  options = { day: 'numeric', month: 'short', year: 'numeric' },
  fallback = '—'
) => {
  if (!date) return fallback;
  const d = new Date(date);
  if (Number.isNaN(d.getTime())) return String(date || fallback);
  return d.toLocaleDateString('en-IN', options);
};

// Formats date and time into a readable timestamp.
export const formatDateTime = (date, fallback = '—') => {
  if (!date) return fallback;
  const d = new Date(date);
  if (Number.isNaN(d.getTime())) return String(date || fallback);
  return d.toLocaleString('en-IN', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });
};

// Month names list for server-side lookup.
export const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

// Converts a month name into a 1-based index (e.g., "January" -> 1).
export const getMonthNumber = (monthName) => {
  if (!monthName) return new Date().getMonth() + 1;
  const target = String(monthName).toLowerCase().trim();
  const idx = MONTH_NAMES.findIndex((m) => m.toLowerCase() === target);
  return idx > -1 ? idx + 1 : new Date().getMonth() + 1;
};

// Converts a month number (1-12 or 0-11) into a month name.
export const getMonthName = (monthNum, isZeroBased = false) => {
  const num = Number(monthNum);
  if (Number.isNaN(num)) return '';
  const idx = isZeroBased ? num : num - 1;
  return MONTH_NAMES[idx] || '';
};

// Parses and resolves month string and year number.
export const parseMonthYear = (monthStr, yearVal) => {
  const now = new Date();
  const year = yearVal ? Number(yearVal) : now.getFullYear();
  let month = monthStr;
  if (!month) {
    month = new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric' }).format(now);
  }
  const monthName = String(month).split(' ')[0];
  const monthNumber = getMonthNumber(monthName);
  return { month, monthName, monthNumber, year };
};



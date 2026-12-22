import { CLASS_ENUM, CLASS_LABELS, SECTION_ENUM, SECTION_LABELS } from '../constants/index.js';

export { CLASS_ENUM, CLASS_LABELS, SECTION_ENUM, SECTION_LABELS };

export const standardNames = [...CLASS_ENUM];

export const standardGrades = CLASS_ENUM.map((name, index) => ({
  name,
  label: CLASS_LABELS[name] || name,
  sortOrder: index * 10,
}));

export const classKey = (value) =>
  String(value ?? '').trim().toLowerCase().replace(/\s+/g, ' ');

// Resolves any class input (e.g. "CLASS_5", "Class 5", "5", "cls-5", "Nursery", "nursary", { className, name })
// to a canonical enum value from CLASS_ENUM, or null if not recognized.
export function normalizeClassName(value) {
  const raw =
    value && typeof value === 'object'
      ? value.className || value.name || value.class || ''
      : value;
  const key = classKey(raw);
  if (!key) return null;
  const stripped = key.replace(/^cls[-_\s]*/i, '').trim();
  if (stripped === 'nursery' || stripped === 'nursary' || stripped === 'nur') return 'NURSERY';
  if (stripped === 'lkg' || stripped === 'jr kg' || stripped === 'jr.kg') return 'LKG';
  if (stripped === 'ukg' || stripped === 'sr kg' || stripped === 'sr.kg' || stripped === 'kg') return 'UKG';
  const gradeNumber = /^(?:cls[-_\s]*|class[\s_]*|grade[\s_]*|std[\s_]*)(\d+)$/.exec(key) || /^(\d+)$/.exec(key);
  if (gradeNumber) {
    const candidate = `CLASS_${Number(gradeNumber[1])}`;
    if (CLASS_ENUM.includes(candidate)) return candidate;
  }
  return CLASS_ENUM.find((name) => classKey(name) === key || classKey(CLASS_LABELS[name]) === key) || null;
}

// Formats a class enum value (e.g. "CLASS_5") for display (e.g. "Class 5").
export function formatClassName(value) {
  const canonical = normalizeClassName(value);
  if (canonical) return CLASS_LABELS[canonical] || canonical;
  return String(value ?? '').trim();
}

const RESERVED_SECTION_KEYS = /^(?:all(?:[\s_]+sections?)?|section_id|n\/a|null|undefined)$/i;
const CUSTOM_SECTION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._\-/&()]{0,39}$/;

// Resolves any section input (e.g. "SECTION_A", "Section A", "A", "1", "Section 1", "Rose", { sectionName, name })
// to a canonical value ("SECTION_A".."SECTION_Z", "SECTION_1".."SECTION_99", or trimmed custom name),
// or null if empty/reserved/invalid.
export function normalizeSectionName(value) {
  const raw =
    value && typeof value === 'object'
      ? value.sectionName || value.name || value.section || ''
      : value;
  const cleaned = String(raw ?? '').trim().replace(/\s+/g, ' ');
  const key = classKey(cleaned);
  if (!key || RESERVED_SECTION_KEYS.test(key)) {
    return null;
  }
  const letterMatch = /^(?:sec[-_\s]*|section[\s_]*)?([a-z])$/.exec(key);
  if (letterMatch) {
    const candidate = `SECTION_${letterMatch[1].toUpperCase()}`;
    if (SECTION_ENUM.includes(candidate)) return candidate;
  }
  const numberMatch = /^(?:sec[-_\s]*|section[\s_]*)?(\d{1,2})$/.exec(key);
  if (numberMatch) {
    const num = Number(numberMatch[1]);
    if (num >= 1 && num <= 99) return `SECTION_${num}`;
  }
  const knownEnum = SECTION_ENUM.find((name) => classKey(name) === key || classKey(SECTION_LABELS[name]) === key);
  if (knownEnum) return knownEnum;
  if (CUSTOM_SECTION_PATTERN.test(cleaned)) return cleaned;
  return null;
}

// Formats a section value for display (e.g. "SECTION_A" -> "Section A", "SECTION_1" -> "Section 1", "Rose" -> "Rose").
export function formatSectionName(value) {
  if (!value) return '';
  const text = String(value).trim();
  if (/^all(?:[\s_]+sections?)?$/i.test(text)) return 'All Sections';
  const canonical = normalizeSectionName(text);
  if (canonical) {
    if (SECTION_LABELS[canonical]) return SECTION_LABELS[canonical];
    const numMatch = /^SECTION_(\d{1,2})$/.exec(canonical);
    if (numMatch) return `Section ${numMatch[1]}`;
    return canonical;
  }
  return text;
}

export function standardGrade(value) {
  const canonical = normalizeClassName(value);
  return canonical ? standardGrades.find((grade) => grade.name === canonical) || null : null;
}

export function gradeByValue(grades, value) {
  const raw =
    value && typeof value === 'object'
      ? value.className || value.name || value.class || ''
      : value;
  const key = classKey(raw);
  if (!key) return null;
  const canonical = normalizeClassName(raw);
  return (
    grades.find((grade) => classKey(grade.name) === key || classKey(grade.label) === key) ||
    (canonical && grades.find((grade) => classKey(grade.name) === classKey(canonical))) ||
    grades.find((grade) => (grade.aliases || []).some((alias) => classKey(alias) === key)) ||
    null
  );
}

// Resolves a section string or object to a canonical { name, label, letter, standard } descriptor.
export function sectionByValue(value) {
  const raw =
    value && typeof value === 'object'
      ? value.sectionName || value.name || value.section || ''
      : value;
  const text = String(raw ?? '').trim();
  const key = classKey(text);
  if (!key || RESERVED_SECTION_KEYS.test(key)) return null;
  const canonical = normalizeSectionName(text);
  if (!canonical) return null;
  const isLetterEnum = SECTION_ENUM.includes(canonical);
  const label = formatSectionName(canonical);
  return {
    name: canonical,
    label,
    letter: /^SECTION_/.test(canonical) ? canonical.replace(/^SECTION_/, '') : canonical,
    standard: isLetterEnum,
  };
}

// Checks whether an enrollment or record belongs to the requested section.
export function sectionMatches(target, enrollment) {
  const resolvedTarget = sectionByValue(target);
  if (!resolvedTarget) return true;
  const candidates = [enrollment?.sectionName, enrollment?.section]
    .map((item) => sectionByValue(item))
    .filter(Boolean);
  if (!candidates.length) return false;
  return candidates.some(
    (candidate) => classKey(candidate.name) === classKey(resolvedTarget.name)
  );
}

// Extracts and canonicalizes sectionName from request inputs.
export function canonicalSectionDescriptor(sectionName, classSection) {
  const splitSection = String(classSection || '').split(/\s+[–—-]\s+/);
  const classSectionPart =
    splitSection.length >= 2 ? splitSection.slice(1).join(' - ').trim() : '';
  const rawSection = sectionName || classSectionPart;
  const resolved = sectionByValue(rawSection);
  if (!resolved) {
    return {
      sectionName: sectionName ? String(sectionName).trim() : undefined,
      resolved: null,
    };
  }
  return { sectionName: resolved.name, resolved };
}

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

/**
 * Resolves any class input (e.g. "CLASS_5", "Class 5", "5", "cls-5", "Nursery", "nursary", { className, name })
 * to a canonical enum value from CLASS_ENUM, or null if not recognized.
 *
 * @param {string|Object} value
 * @returns {string|null}
 */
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

/**
 * Formats a class enum value (e.g. "CLASS_5") for display (e.g. "Class 5").
 *
 * @param {string} value
 * @returns {string}
 */
export function formatClassName(value) {
  const canonical = normalizeClassName(value);
  if (canonical) return CLASS_LABELS[canonical] || canonical;
  return String(value ?? '').trim();
}

/**
 * Resolves any section input (e.g. "SECTION_A", "Section A", "A", "sec-a", { sectionName, name })
 * to a canonical enum value from SECTION_ENUM, or null if not recognized.
 *
 * @param {string|Object} value
 * @returns {string|null}
 */
export function normalizeSectionName(value) {
  const raw =
    value && typeof value === 'object'
      ? value.sectionName || value.name || value.section || ''
      : value;
  const key = classKey(raw);
  if (!key || /^(?:all(?:[\s_]+sections?)?|section_id|n\/a|null|undefined)$/.test(key)) {
    return null;
  }
  const match = /^(?:sec-|section[\s_]*)?([a-z])$/.exec(key);
  if (match) {
    const candidate = `SECTION_${match[1].toUpperCase()}`;
    if (SECTION_ENUM.includes(candidate)) return candidate;
  }
  return SECTION_ENUM.find((name) => classKey(name) === key || classKey(SECTION_LABELS[name]) === key) || null;
}

/**
 * Formats a section enum value (e.g. "SECTION_A") for display (e.g. "Section A").
 *
 * @param {string} value
 * @returns {string}
 */
export function formatSectionName(value) {
  if (!value) return '';
  if (/^all(?:[\s_]+sections?)?$/i.test(String(value).trim())) return 'All Sections';
  const canonical = normalizeSectionName(value);
  if (canonical) return SECTION_LABELS[canonical] || canonical;
  return String(value).trim();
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

/**
 * Resolves a section string or object to a canonical { name, label, letter, standard } descriptor.
 *
 * @param {string|Object} value - Section enum name, display name, or letter (e.g., "SECTION_A", "Section A", "A").
 * @returns {{ name: string, label: string, letter: string, standard: boolean }|null}
 */
export function sectionByValue(value) {
  const raw =
    value && typeof value === 'object'
      ? value.sectionName || value.name || value.section || ''
      : value;
  const text = String(raw ?? '').trim();
  const key = classKey(text);
  if (!key || /^(?:all(?:[\s_]+sections?)?|section_id|n\/a|null|undefined)$/.test(key)) return null;
  const canonical = normalizeSectionName(text);
  if (canonical) {
    return {
      name: canonical,
      label: SECTION_LABELS[canonical] || canonical,
      letter: canonical.replace(/^SECTION_/, ''),
      standard: true,
    };
  }
  return null;
}

/**
 * Checks whether an enrollment or record belongs to the requested section.
 *
 * @param {string|Object|null} target - Requested section name or descriptor.
 * @param {Object|null} enrollment - Student enrollment or attendance record.
 * @returns {boolean}
 */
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

/**
 * Extracts and canonicalizes sectionName from request inputs.
 *
 * @param {string|Object} [sectionName]
 * @param {string} [classSection]
 * @returns {{ sectionName: string|undefined, resolved: Object|null }}
 */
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

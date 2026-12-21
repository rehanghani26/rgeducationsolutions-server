import { getRegisteredModules } from './moduleEvents.js';
import {
  EMAIL_LAYOUTS,
  defaultEmailBranding,
  defaultEmailTemplate,
  emailTypes,
} from './emailTypes.js';
import { isValidEmail } from '../../utils/commonUtil.js';

export const emailTokens = ['school', 'title', 'message', 'module', 'name'];
export const htmlTemplateTokens = [
  ...emailTokens,
  'heading',
  'button',
  'footer',
  'logo',
  'logoUrl',
  'actionUrl',
  'year',
  'schoolMotto',
];

const validLayoutIds = new Set(EMAIL_LAYOUTS.map((l) => l.id));
const validHtmlModes = new Set(['structured', 'body', 'full']);
const validTypeIds = new Set(emailTypes.map((t) => t.id));

// These modules publish email through dispatchNotification. Some catalog entries
// describe planned events and have no producer yet.
const sendingModules = ['attendance', 'leave', 'fees', 'notices', 'security', 'exams', 'birthday'];
const academicDefaults = ['exams.scheduled', 'exams.results_published'];
const plannedEvents = ['fees.custom_charge_added', 'fees.refund_processed'];
export const emailEvents = getRegisteredModules()
  .filter((module) => sendingModules.includes(module.key))
  .flatMap((module) =>
    Object.entries(module.events)
      .filter(([, key]) => !plannedEvents.includes(key))
      .map(([name, key]) => ({
        key,
        group: module.label,
        route: module.defaultRoute,
        label: name.charAt(0) + name.slice(1).toLowerCase().replaceAll('_', ' '),
      }))
  );

export function getEmailConfiguration(stored) {
  return {
    version: stored?.version ?? 0,
    template: { ...defaultEmailTemplate, ...stored?.template },
    disabledEvents: [
      ...new Set([
        ...(stored?.disabledEvents ?? []),
        ...(stored?.academicRulesConfigured ? [] : academicDefaults),
      ]),
    ],
    disabledModules: [
      ...new Set((stored?.disabledModules ?? []).filter((id) => validTypeIds.has(id))),
    ],
    academicRulesConfigured: true,
    byType: stored?.byType ?? {},
    branding: { ...defaultEmailBranding, ...stored?.branding },
  };
}

export function invalidEmailConfiguration(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

export function sanitizeEmailHtml(rawHtml = '') {
  return String(rawHtml || '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<script\b[^>]*\/?>/gi, '')
    .replace(/<(iframe|object|embed|applet|form|base)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<(iframe|object|embed|applet|form|base|meta\s+http-equiv|link\s+rel=["']?import)\b[^>]*\/?>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(\s(?:href|src|action|poster|background)\s*=\s*)(["'])\s*(?:javascript:|vbscript:|data:text\/html)[\s\S]*?\2/gi, '$1$2#$2')
    .replace(/(\s(?:href|src|action)\s*=\s*)(?:javascript:|vbscript:|data:text\/html)[^\s>]*/gi, '$1"#"')
    .replace(/expression\s*\([^)]*\)/gi, '');
}

function validateBranding(raw) {
  if (raw === undefined || raw === null) {
    return { ...defaultEmailBranding };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw invalidEmailConfiguration('Invalid email branding settings.');
  }
  const showLogo = raw.showLogo === undefined ? true : Boolean(raw.showLogo);
  const accentRaw = String(raw.accentColor ?? defaultEmailBranding.accentColor).trim();
  if (!/^#[0-9a-fA-F]{6}$/.test(accentRaw)) {
    throw invalidEmailConfiguration('Enter a valid 6-digit hex color for the email accent color (e.g. #ea580c).');
  }
  const senderName = String(raw.senderName ?? '')
    .replace(/[\r\n<>"]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (senderName.length > 80) {
    throw invalidEmailConfiguration('Sender display name must be 80 characters or fewer.');
  }
  const replyTo = String(raw.replyTo ?? '').trim();
  if (replyTo && (!isValidEmail(replyTo) || /[,;<>"\s]/.test(replyTo))) {
    throw invalidEmailConfiguration('Enter one valid Reply-To email address or leave it blank.');
  }
  const globalFooter = String(raw.globalFooter ?? '').trim();
  if (globalFooter.length > 500) {
    throw invalidEmailConfiguration('Global email footer must be 500 characters or fewer.');
  }
  return { showLogo, accentColor: accentRaw.toLowerCase(), senderName, replyTo, globalFooter };
}

export function validateEmailConfiguration(input) {
  if (!Number.isSafeInteger(input?.version) || input.version < 0) {
    throw invalidEmailConfiguration('Reload the email settings and try again.');
  }
  const template = validateTemplate(input.template);
  if (
    !Array.isArray(input.disabledEvents) ||
    input.disabledEvents.some((key) => !emailEvents.some((e) => e.key === key))
  ) {
    throw invalidEmailConfiguration('Select sending rules from the available school events.');
  }
  const byType = {};
  for (const [id, entry] of Object.entries(input.byType || {})) {
    const type = emailTypes.find((item) => item.id === id);
    if (!type?.presets.some((p) => p.id === entry?.active)) {
      throw invalidEmailConfiguration('Select a valid template preset.');
    }
    const edits = {};
    for (const [preset, fields] of Object.entries(entry.edits || {})) {
      if (!type.presets.some((p) => p.id === preset)) {
        throw invalidEmailConfiguration('Unknown template preset.');
      }
      edits[preset] = validateTemplate(fields, id === 'verification');
    }
    byType[id] = { active: entry.active, edits };
  }
  const branding = validateBranding(input.branding);
  const disabledEvents = [
    ...new Set([
      ...input.disabledEvents,
      ...(input.academicRulesConfigured ? [] : academicDefaults),
    ]),
  ];
  if (
    input.disabledModules !== undefined &&
    (!Array.isArray(input.disabledModules) || input.disabledModules.some((id) => !validTypeIds.has(id)))
  ) {
    throw invalidEmailConfiguration('Select valid email modules.');
  }
  const disabledModules = [...new Set(input.disabledModules || [])];
  return {
    version: input.version,
    template,
    byType,
    disabledEvents,
    disabledModules,
    academicRulesConfigured: true,
    branding,
  };
}

const copyFields = ['subject', 'heading', 'body', 'button', 'footer'];

function validateTemplate(fields, verification = false) {
  const template = {};
  const rawMode = fields?.htmlMode ?? 'structured';
  if (!validHtmlModes.has(rawMode)) {
    throw invalidEmailConfiguration('Choose a valid template editor mode.');
  }
  const htmlMode = rawMode;

  const rawLayout = String(fields?.layout ?? fields?.style ?? '1');
  if (!validLayoutIds.has(rawLayout)) {
    throw invalidEmailConfiguration('Select a valid email layout.');
  }

  const rawHtmlContent = typeof fields?.htmlContent === 'string' ? fields.htmlContent : '';
  if (rawHtmlContent.length > 60_000) {
    throw invalidEmailConfiguration('Custom HTML template must be under 60,000 characters.');
  }
  const htmlContent = sanitizeEmailHtml(rawHtmlContent).trim();
  const usesCustomHtml = htmlMode !== 'structured';

  if (usesCustomHtml && !htmlContent) {
    throw invalidEmailConfiguration('Enter HTML content or switch back to the structured template editor.');
  }

  const tokens = verification ? [...emailTokens, 'otp', 'minutes'] : emailTokens;
  const htmlAllowedTokens = verification
    ? [...htmlTemplateTokens, 'otp', 'minutes']
    : htmlTemplateTokens;

  for (const field of copyFields) {
    const value = fields?.[field];
    const allowEmpty =
      ['footer', 'button'].includes(field) ||
      (usesCustomHtml && ['heading', 'body'].includes(field));
    if (typeof value !== 'string' || (!value.trim() && !allowEmpty)) {
      throw invalidEmailConfiguration(`Enter a valid ${field} for the email template.`);
    }
    if (field === 'subject' && /[\r\n]/.test(value)) {
      throw invalidEmailConfiguration('Enter the subject on one line.');
    }
    const literal = value.replace(/\{\{(\w+)\}\}/g, (token, key) =>
      tokens.includes(key) ? '' : token
    );
    if (literal.includes('{{') || literal.includes('}}')) {
      throw invalidEmailConfiguration(`Check the template fields in the ${field}.`);
    }
    template[field] = value.trim();
  }

  if (htmlContent) {
    const htmlLiteral = htmlContent.replace(/\{\{(\w+)\}\}/g, (token, key) =>
      htmlAllowedTokens.includes(key) ? '' : token
    );
    if (htmlLiteral.includes('{{') || htmlLiteral.includes('}}')) {
      throw invalidEmailConfiguration('Check the template placeholder tags ({{...}}) in your HTML content.');
    }
  }

  if (verification) {
    if (template.subject.includes('{{otp}}')) {
      throw invalidEmailConfiguration(
        'Place {{otp}} in the verification message body and keep it out of the subject.'
      );
    }
    const hasOtpInContent = usesCustomHtml
      ? htmlContent.includes('{{otp}}')
      : template.body.includes('{{otp}}');
    if (!hasOtpInContent) {
      throw invalidEmailConfiguration(
        'Place {{otp}} in the verification message body (or HTML content) and keep it out of the subject.'
      );
    }
  }

  template.layout = rawLayout;
  template.htmlMode = htmlMode;
  template.htmlContent = htmlContent;
  return template;
}

export function fillEmailTemplate(template, values) {
  const merged = { ...defaultEmailTemplate, ...template };
  const result = {};
  for (const field of copyFields) {
    const value = String(merged[field] ?? '');
    result[field] = value.replace(/\{\{(\w+)\}\}/g, (_, token) => values[token] ?? '');
  }
  result.layout = merged.layout || merged.style || '1';
  result.htmlMode = merged.htmlMode || 'structured';
  result.htmlContent = merged.htmlContent || '';
  return result;
}

export { defaultEmailBranding, defaultEmailTemplate };

import { getRegisteredModules } from './moduleEvents.js';
import { emailTypes, defaultEmailTemplate } from './emailTypes.js';

export const emailTokens = ['school', 'title', 'message', 'module', 'name'];

// These modules publish email through dispatchNotification. Some catalog entries
// describe planned events and have no producer yet.
const sendingModules = ['attendance', 'leave', 'fees', 'notices', 'security', 'exams'];
const academicDefaults = ['exams.scheduled', 'exams.results_published'];
const plannedEvents = ['fees.custom_charge_added', 'fees.refund_processed'];
export const emailEvents = getRegisteredModules()
  .filter(module => sendingModules.includes(module.key))
  .flatMap(module => Object.entries(module.events)
    .filter(([, key]) => !plannedEvents.includes(key))
    .map(([name, key]) => ({
      key, group: module.label, route: module.defaultRoute,
      label: name.charAt(0) + name.slice(1).toLowerCase().replaceAll('_', ' '),
    })));

export function getEmailConfiguration(stored) {
  return {
    version: stored?.version ?? 0,
    template: { ...defaultEmailTemplate, ...stored?.template },
    disabledEvents: [...new Set([...(stored?.disabledEvents ?? []), ...(stored?.academicRulesConfigured ? [] : academicDefaults)])],
    academicRulesConfigured: true,
    byType: stored?.byType ?? {},
  };
}

export function invalidEmailConfiguration(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

export function validateEmailConfiguration(input) {
  if (!Number.isSafeInteger(input?.version) || input.version < 0) {
    throw invalidEmailConfiguration('Reload the email settings and try again.');
  }
  const template = validateTemplate(input.template);
  if (!Array.isArray(input.disabledEvents) || input.disabledEvents.some(key => !emailEvents.some(e => e.key === key))) {
    throw invalidEmailConfiguration('Select sending rules from the available school events.');
  }
  const byType = {};
  for (const [id, entry] of Object.entries(input.byType || {})) {
    const type = emailTypes.find(item => item.id === id);
    if (!type?.presets.some(p => p.id === entry?.active)) throw invalidEmailConfiguration('Select a valid template preset.');
    const edits = {};
    for (const [preset, fields] of Object.entries(entry.edits || {})) {
      if (!type.presets.some(p => p.id === preset)) throw invalidEmailConfiguration('Unknown template preset.');
      edits[preset] = validateTemplate(fields, id === 'verification');
    }
    byType[id] = { active: entry.active, edits };
  }
  const disabledEvents = [...new Set([...input.disabledEvents, ...(input.academicRulesConfigured ? [] : academicDefaults)])];
  return { version: input.version, template, byType, disabledEvents, academicRulesConfigured: true };
}

function validateTemplate(fields, verification = false) {
  const template = {};
  const tokens = verification ? [...emailTokens, 'otp', 'minutes'] : emailTokens;
  for (const field of Object.keys(defaultEmailTemplate)) {
    const value = fields?.[field];
    if (typeof value !== 'string' || (!value.trim() && !['footer', 'button'].includes(field))) {
      throw invalidEmailConfiguration(`Enter a valid ${field} for the email template.`);
    }
    if (field === 'subject' && /[\r\n]/.test(value)) {
      throw invalidEmailConfiguration('Enter the subject on one line.');
    }
    const literal = value.replace(/\{\{(\w+)\}\}/g, (token, key) => tokens.includes(key) ? '' : token);
    if (literal.includes('{{') || literal.includes('}}')) {
      throw invalidEmailConfiguration(`Check the template fields in the ${field}.`);
    }
    template[field] = value.trim();
  }
  if (verification && (!template.body.includes('{{otp}}') || template.subject.includes('{{otp}}'))) {
    throw invalidEmailConfiguration('Place {{otp}} in the verification message body and keep it out of the subject.');
  }
  return template;
}

export function fillEmailTemplate(template, values) {
  return Object.fromEntries(Object.entries({ ...defaultEmailTemplate, ...template }).map(([key, value]) =>
    [key, value.replace(/\{\{(\w+)\}\}/g, (_, token) => values[token] ?? '')]
  ));
}

export { defaultEmailTemplate };

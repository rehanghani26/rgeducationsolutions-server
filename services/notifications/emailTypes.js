export const defaultEmailTemplate = {
  subject: '[{{school}}] {{title}}',
  heading: '{{title}}',
  body: '{{message}}',
  button: 'Open in Portal',
  footer: 'This automated alert was delivered through RGES by rgeducationSolutions. You can manage notification channels in System Settings.',
};

// Copy and presentation are independent of delivery. Every caller resolves the
// active preset from the authenticated school's configuration before rendering.
const definitions = [
  ['verification', 'Student verification', 'student.verification_otp', '', [
    ['Verify your email', 'Hello {{name}}, enter {{otp}} in the student portal to verify your email.'],
    ['Your verification code', 'Your code is {{otp}}. Enter it in the verification field for {{name}}.'],
    ['Confirm student details', '{{name}}, use {{otp}} to confirm the email on your student profile.'],
    ['Complete registration', 'To finish verifying your address with {{school}}, enter {{otp}} on your registration screen.'],
    ['Student portal verification', 'A verification request was made for {{name}}. Use {{otp}} to complete it.'],
  ]],
  ['feeReminder', 'Fee reminder', 'fees.due_reminder', '/fees', [
    ['Fee reminder', '{{message}}'], ['Account statement', 'Please review the following fee information.\n\n{{message}}'],
    ['Payment follow-up', '{{message}}\n\nIf you have already paid, check your receipt in the portal.'],
    ['Family reminder', 'Dear family,\n\n{{message}}'], ['Accounts office notice', '{{message}}\n\nContact the school accounts office for assistance.'],
  ]],
  ['fees', 'Fee transactions', 'fees.receipt_issued', '/fees', [
    ['Transaction update', '{{message}}'], ['Accounts desk', 'An update from school accounts:\n\n{{message}}'],
    ['Fee record', '{{message}}\n\nYou can review the record in your portal.'], ['Payment summary', 'Payment details\n\n{{message}}'],
    ['Family copy', 'Dear family,\n\n{{message}}\n\nPlease keep this for your records.'],
  ]],
  ['notices', 'Notice Board', 'notices.published', '/notices', [
    ['School circular', '{{message}}'], ['Community bulletin', 'Dear school community,\n\n{{message}}'],
    ['Principal’s note', '{{message}}\n\nOffice of the Principal'], ['Notice digest', 'From the Notice Board\n\n{{message}}'],
    ['Action requested', '{{message}}\n\nPlease review the complete notice in the portal.'],
  ]],
  ['exams', 'Exam announcement', 'exams.scheduled', '/exams', [
    ['Exam timetable', '{{message}}'], ['Preparation guide', 'Please prepare for the upcoming examination.\n\n{{message}}'],
    ['Schedule update', 'Review the latest examination arrangements.\n\n{{message}}'], ['Exam day reminder', '{{message}}\n\nPlease check your reporting time.'],
    ['Examination office', 'A notice from the examination office:\n\n{{message}}'],
  ]],
  ['results', 'Results', 'exams.results_published', '/results', [
    ['Results available', '{{message}}'], ['Report card', '{{message}}\n\nSign in to view your individual report.'],
    ['Term review', 'Your school has shared a term update.\n\n{{message}}'], ['Family update', 'Dear family,\n\n{{message}}'],
    ['Academic office', '{{message}}\n\nPlease contact your class teacher with any questions.'],
  ]],
  ['teachers', 'Teacher communication', 'teachers.message', '', [
    ['Staff memo', '{{message}}'], ['Faculty meeting', 'Meeting details\n\n{{message}}'], ['Classroom update', 'Dear colleagues,\n\n{{message}}'],
    ['Staff action request', '{{message}}\n\nPlease review the requested action.'], ['Teaching resources', 'Resources from {{school}}\n\n{{message}}'],
  ]],
  ['custom', 'Custom message', 'custom.message', '', [
    ['School letter', '{{message}}'], ['Personal note', 'Hello {{name}},\n\n{{message}}'], ['Community update', 'Dear school community,\n\n{{message}}'],
    ['Invitation', '{{message}}\n\nWe look forward to seeing you.'], ['Follow-up', 'Following up from {{school}}:\n\n{{message}}'],
  ]],
  ['attendance', 'Attendance', 'attendance.student.absent', '/attendance', [
    ['Attendance alert', '{{message}}'], ['Daily record', 'Today’s attendance update\n\n{{message}}'], ['Family note', 'Dear family,\n\n{{message}}'],
    ['Register update', '{{message}}\n\nPlease check the attendance register.'], ['Office reminder', '{{message}}\n\nContact the attendance office for corrections.'],
  ]],
  ['leave', 'Leave management', 'leave.applied', '/leave', [
    ['Leave update', '{{message}}'], ['Application record', 'Leave application details\n\n{{message}}'], ['Office response', 'From the school office:\n\n{{message}}'],
    ['Portal update', '{{message}}\n\nReview the leave record in your portal.'], ['Personal copy', 'Hello {{name}},\n\n{{message}}'],
  ]],
  ['security', 'Account security', 'security.password_changed', '/settings/password-security', [
    ['Security alert', '{{message}}'], ['Account activity', 'Account activity at {{school}}\n\n{{message}}'], ['Security desk', 'A security update from the school office:\n\n{{message}}'],
    ['Account notice', '{{message}}\n\nReview your account settings.'], ['Verification notice', '{{message}}\n\nContact the school if this was unexpected.'],
  ]],
];

export const emailTypes = definitions.map(([id, label, event, route, choices]) => ({
  id, label, event, route, presets: choices.map(([name, body], index) => ({
    id: String(index + 1), name, subject: id === 'verification' ? name + ' · {{school}}' : '[{{school}}] {{title}}',
    heading: index === 0 && id !== 'verification' ? '{{title}}' : name, body,
    footer: id === 'verification' ? 'This code expires in {{minutes}} minutes. Keep it private.' : '{{school}}',
    button: route ? 'Open in portal' : '',
  })),
}));

export function typeForEvent(event = '') {
  if (event === 'student.verification_otp') return 'verification';
  if (['fees.due_reminder', 'fees.overdue_alert'].includes(event)) return 'feeReminder';
  if (event === 'exams.results_published') return 'results';
  return emailTypes.find(item => item.id === event.split('.')[0])?.id || 'custom';
}

export function activeEmailTemplate(config, typeId) {
  const type = emailTypes.find(item => item.id === typeId);
  const selection = config?.byType?.[typeId];
  const preset = type.presets.find(item => item.id === selection?.active) || type.presets[0];
  const customized = config?.template && Object.keys(defaultEmailTemplate).some(key => config.template[key] !== defaultEmailTemplate[key]);
  const legacy = !selection && customized && ['fees', 'feeReminder', 'attendance', 'leave', 'notices', 'security'].includes(typeId) ? config.template : null;
  return { ...preset, ...legacy, ...selection?.edits?.[preset.id], style: preset.id };
}

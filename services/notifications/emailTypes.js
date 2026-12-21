export const defaultEmailTemplate = {
  subject: '[{{school}}] {{title}}',
  heading: '{{title}}',
  body: '{{message}}',
  button: 'Open in Portal',
  footer:
    'This automated alert was delivered through RGES by rgeducationSolutions. You can manage notification channels in System Settings.',
  layout: '1',
  htmlMode: 'structured',
  htmlContent: '',
};

export const defaultEmailBranding = {
  showLogo: true,
  accentColor: '#ea580c',
  senderName: '',
  replyTo: '',
  globalFooter: '',
};

export const EMAIL_LAYOUTS = [
  {
    id: '1',
    key: 'classic-banner',
    name: 'Executive Banner',
    summary: 'Top accent bar with school logo, pill badge, clean card, and structured table.',
  },
  {
    id: '2',
    key: 'editorial-letter',
    name: 'Formal Letterhead',
    summary: 'Left accent rail, ivory stationery tint, serif title, and official sign-off.',
  },
  {
    id: '3',
    key: 'centered-hero',
    name: 'Spotlight Hero',
    summary: 'Centered school emblem, symmetric hero header, shaded highlight well, and pill CTA.',
  },
  {
    id: '4',
    key: 'dark-executive',
    name: 'Midnight Executive',
    summary: 'High-contrast charcoal slate card with glowing accent trim and recessed rows.',
  },
  {
    id: '5',
    key: 'ruled-bulletin',
    name: 'Academic Bulletin',
    summary: 'Newspaper-style masthead with split brand/tag row, double rules, and quote stripe.',
  },
  {
    id: '6',
    key: 'split-masthead',
    name: 'Split Masthead',
    summary: 'Full-width solid dark/brand top header paired with a crisp white message body.',
  },
  {
    id: '7',
    key: 'ticket-receipt',
    name: 'Official Slip',
    summary: 'Bordered ticket frame with dashed perforation line and zebra-striped details slip.',
  },
  {
    id: '8',
    key: 'minimal-modern',
    name: 'Minimal Clean',
    summary: 'Airy whitespace card with subtle hairline borders and crisp modern typography.',
  },
  {
    id: '9',
    key: 'poster-card',
    name: 'Announcement Poster',
    summary: 'Bold colored hero banner with headline inside and elevated white content sheet.',
  },
  {
    id: '10',
    key: 'timeline-digest',
    name: 'Timeline Digest',
    summary: 'Compact top brand bar with vertical timeline track beside the update summary.',
  },
];

// Copy and presentation are independent of delivery. Every caller resolves the
// active preset from the authenticated school's configuration before rendering.
const definitions = [
  [
    'verification',
    'Student Verification',
    'student.verification_otp',
    '',
    [
      ['Verify your email', 'Hello {{name}}, enter {{otp}} in the student portal to verify your email.'],
      ['Your verification code', 'Your code is {{otp}}. Enter it in the verification field for {{name}}.'],
      ['Confirm student details', '{{name}}, use {{otp}} to confirm the email on your student profile.'],
      ['Complete registration', 'To finish verifying your address with {{school}}, enter {{otp}} on your registration screen.'],
      ['Student portal verification', 'A verification request was made for {{name}}. Use {{otp}} to complete it.'],
      ['Security pass', 'Welcome to {{school}}, {{name}}. Enter one-time security pass {{otp}} to activate your student email.'],
      ['Quick passcode', 'One-time passcode for {{name}}: {{otp}}\n\nEnter this code in the portal within {{minutes}} minutes.'],
      ['Minimal OTP', 'Hello {{name}},\n\nUse verification code {{otp}} to confirm your student email address at {{school}}.'],
      ['Portal activation', 'Finish setting up your student profile at {{school}}. Submit {{otp}} to verify your email now.'],
      ['Account confirmation', 'Verification initiated for {{name}} at {{school}}.\n\nStep 1: Copy {{otp}}\nStep 2: Paste in portal.'],
    ],
  ],
  [
    'feeReminder',
    'Fee Reminders',
    'fees.due_reminder',
    '/fees',
    [
      ['Fee reminder', '{{message}}'],
      ['Account statement', 'Please review the following fee information.\n\n{{message}}'],
      ['Payment follow-up', '{{message}}\n\nIf you have already paid, check your receipt in the portal.'],
      ['Family reminder', 'Dear family,\n\n{{message}}'],
      ['Accounts office notice', '{{message}}\n\nContact the school accounts office for assistance.'],
      ['Instalment notice', 'Scheduled fee reminder for {{name}} at {{school}}:\n\n{{message}}'],
      ['Fee slip reminder', 'Billing summary for your attention:\n\n{{message}}\n\nSettle online anytime from your portal.'],
      ['Minimal statement', 'Hello {{name}},\n\n{{message}}'],
      ['Due date alert', 'Action required for your {{school}} fee account.\n\n{{message}}'],
      ['Billing timeline', 'Account activity update from {{school}}:\n\n{{message}}\n\nView full ledger breakdown online.'],
    ],
  ],
  [
    'fees',
    'Fee Transactions',
    'fees.receipt_issued',
    '/fees',
    [
      ['Transaction update', '{{message}}'],
      ['Accounts desk', 'An update from school accounts:\n\n{{message}}'],
      ['Fee record', '{{message}}\n\nYou can review the record in your portal.'],
      ['Payment summary', 'Payment details\n\n{{message}}'],
      ['Family copy', 'Dear family,\n\n{{message}}\n\nPlease keep this for your records.'],
      ['Official receipt', 'Receipt confirmation from {{school}} Accounts:\n\n{{message}}'],
      ['Payment pass', 'Verified fee transaction recorded for {{name}}.\n\n{{message}}'],
      ['Clean ledger note', 'Hello {{name}},\n\n{{message}}\n\nDownload your digital PDF receipt in the portal.'],
      ['Fee confirmation', 'Thank you for your payment to {{school}}.\n\n{{message}}'],
      ['Transaction log', 'Financial ledger updated:\n\n{{message}}\n\nAll receipts remain archived in your portal.'],
    ],
  ],
  [
    'notices',
    'Notice Board',
    'notices.published',
    '/notices',
    [
      ['School circular', '{{message}}'],
      ['Community bulletin', 'Dear school community,\n\n{{message}}'],
      ['Principal’s note', '{{message}}\n\nOffice of the Principal'],
      ['Notice digest', 'From the Notice Board\n\n{{message}}'],
      ['Action requested', '{{message}}\n\nPlease review the complete notice in the portal.'],
      ['Campus headline', 'Official campus announcement from {{school}}:\n\n{{message}}'],
      ['Event pass', 'Important bulletin for {{name}}:\n\n{{message}}'],
      ['Briefing note', 'Hello {{name}},\n\n{{message}}'],
      ['Important poster', 'Attention families and staff at {{school}}:\n\n{{message}}'],
      ['Weekly digest', 'Latest update published on the {{school}} Notice Board:\n\n{{message}}'],
    ],
  ],
  [
    'exams',
    'Exam Schedule',
    'exams.scheduled',
    '/exams',
    [
      ['Exam timetable', '{{message}}'],
      ['Preparation guide', 'Please prepare for the upcoming examination.\n\n{{message}}'],
      ['Schedule update', 'Review the latest examination arrangements.\n\n{{message}}'],
      ['Exam day reminder', '{{message}}\n\nPlease check your reporting time.'],
      ['Examination office', 'A notice from the examination office:\n\n{{message}}'],
      ['Candidate briefing', 'Examination briefing for {{name}} at {{school}}:\n\n{{message}}'],
      ['Admit card slip', 'Examination details & hall instructions:\n\n{{message}}'],
      ['Minimal schedule', 'Hello {{name}},\n\n{{message}}'],
      ['Exam spotlight', 'Upcoming assessment announced by {{school}}:\n\n{{message}}'],
      ['Exam roadmap', 'Academic assessment timeline:\n\n{{message}}\n\nCheck syllabus and seating inside the portal.'],
    ],
  ],
  [
    'results',
    'Results',
    'exams.results_published',
    '/results',
    [
      ['Results available', '{{message}}'],
      ['Report card', '{{message}}\n\nSign in to view your individual report.'],
      ['Term review', 'Your school has shared a term update.\n\n{{message}}'],
      ['Family update', 'Dear family,\n\n{{message}}'],
      ['Academic office', '{{message}}\n\nPlease contact your class teacher with any questions.'],
      ['Performance brief', 'Assessment results published by {{school}}:\n\n{{message}}'],
      ['Scorecard slip', 'Official result notification for {{name}}:\n\n{{message}}'],
      ['Clean transcript', 'Hello {{name}},\n\n{{message}}\n\nDownload your marksheet from the portal.'],
      ['Result celebration', 'Term results are live at {{school}}!\n\n{{message}}'],
      ['Progress timeline', 'Academic milestone recorded:\n\n{{message}}\n\nCompare term progress in your portal.'],
    ],
  ],
  [
    'teachers',
    'Teacher Communication',
    'teachers.message',
    '',
    [
      ['Staff memo', '{{message}}'],
      ['Faculty meeting', 'Meeting details\n\n{{message}}'],
      ['Classroom update', 'Dear colleagues,\n\n{{message}}'],
      ['Staff action request', '{{message}}\n\nPlease review the requested action.'],
      ['Teaching resources', 'Resources from {{school}}\n\n{{message}}'],
      ['Department brief', 'Faculty briefing from {{school}}:\n\n{{message}}'],
      ['Duty roster slip', 'Staff schedule & assignment note for {{name}}:\n\n{{message}}'],
      ['Quick staff note', 'Hello {{name}},\n\n{{message}}'],
      ['Staff announcement', 'Important faculty notice at {{school}}:\n\n{{message}}'],
      ['Action checklist', 'Faculty workflow update:\n\n{{message}}'],
    ],
  ],
  [
    'custom',
    'Personal Message',
    'custom.message',
    '',
    [
      ['Personal letter', 'Dear {{name}},\n\n{{message}}\n\nWarm regards,\n{{school}}'],
      ['Personal note', 'Hello {{name}},\n\n{{message}}\n\nWarm regards,\n{{school}}'],
      ['Community update', 'Dear school community,\n\n{{message}}'],
      ['Invitation', 'Dear {{name}},\n\n{{message}}\n\nWe look forward to seeing you.'],
      ['Follow-up', 'Following up from {{school}}:\n\n{{message}}'],
      ['Campus spotlight', 'Message from {{school}}:\n\n{{message}}'],
      ['Pass & voucher', 'Reference note for {{name}}:\n\n{{message}}'],
      ['Clean announcement', 'Hi {{name}},\n\n{{message}}'],
      ['Event poster', 'Special invitation from {{school}}!\n\n{{message}}'],
      ['Update timeline', 'Recent update from {{school}}:\n\n{{message}}'],
    ],
  ],
  [
    'attendance',
    'Attendance Alerts',
    'attendance.student.absent',
    '/attendance',
    [
      ['Attendance alert', '{{message}}'],
      ['Daily record', 'Today’s attendance update\n\n{{message}}'],
      ['Family note', 'Dear family,\n\n{{message}}'],
      ['Register update', '{{message}}\n\nPlease check the attendance register.'],
      ['Office reminder', '{{message}}\n\nContact the attendance office for corrections.'],
      ['Campus check-in', 'Daily attendance desk at {{school}}:\n\n{{message}}'],
      ['Attendance slip', 'Attendance log entry for {{name}}:\n\n{{message}}'],
      ['Quick status', 'Hello {{name}},\n\n{{message}}'],
      ['Priority alert', 'Immediate attendance notification from {{school}}:\n\n{{message}}'],
      ['Daily timeline', 'Attendance timeline entry:\n\n{{message}}'],
    ],
  ],
  [
    'leave',
    'Leave Management',
    'leave.applied',
    '/leave',
    [
      ['Leave update', '{{message}}'],
      ['Application record', 'Leave application details\n\n{{message}}'],
      ['Office response', 'From the school office:\n\n{{message}}'],
      ['Portal update', '{{message}}\n\nReview the leave record in your portal.'],
      ['Personal copy', 'Hello {{name}},\n\n{{message}}'],
      ['HR & leave desk', 'Leave workflow notification from {{school}}:\n\n{{message}}'],
      ['Leave approval slip', 'Official leave status record:\n\n{{message}}'],
      ['Clean decision', 'Hi {{name}},\n\n{{message}}'],
      ['Status poster', 'Leave request update at {{school}}:\n\n{{message}}'],
      ['Approval trail', 'Leave status timeline:\n\n{{message}}'],
    ],
  ],
  [
    'security',
    'Account Security',
    'security.password_changed',
    '/settings/password-security',
    [
      ['Security alert', '{{message}}'],
      ['Account activity', 'Account activity at {{school}}\n\n{{message}}'],
      ['Security desk', 'A security update from the school office:\n\n{{message}}'],
      ['Account notice', '{{message}}\n\nReview your account settings.'],
      ['Verification notice', '{{message}}\n\nContact the school if this was unexpected.'],
      ['Access shield', 'Security notice for {{name}} at {{school}}:\n\n{{message}}'],
      ['Audit ticket', 'Account security log reference:\n\n{{message}}'],
      ['Minimal alert', 'Hello {{name}},\n\n{{message}}'],
      ['Critical notice', 'Important security notice from {{school}}:\n\n{{message}}'],
      ['Security timeline', 'Account security event recorded:\n\n{{message}}'],
    ],
  ],
  [
    'birthday',
    'Birthday Wishes',
    'birthday.wished',
    '/',
    [
      ['Warm birthday greeting', 'Dear {{name}},\n\n{{message}}'],
      ['Principal’s birthday note', 'Dear {{name}},\n\nOn behalf of everyone at {{school}}, we wish you a very Happy Birthday!\n\n{{message}}'],
      ['Campus celebration', 'Happy Birthday, {{name}}!\n\n{{message}}\n\nHave a joyful celebration today!'],
      ['Special day wishes', 'Warmest birthday wishes from {{school}}!\n\n{{message}}'],
      ['School community wish', 'Dear {{name}},\n\nThe entire {{school}} family celebrates your birthday today.\n\n{{message}}'],
      ['Festive keepsake', 'Happy Birthday to {{name}} from {{school}}!\n\n{{message}}'],
      ['Birthday pass', 'Birthday greeting for {{name}} at {{school}}:\n\n{{message}}'],
      ['Minimal birthday note', 'Happy Birthday, {{name}}!\n\n{{message}}'],
      ['Celebration poster', 'Celebrating {{name}} today at {{school}}!\n\n{{message}}'],
      ['Milestone wish', 'Another wonderful year begins for {{name}} at {{school}}!\n\n{{message}}'],
    ],
  ],
];

export const emailTypes = definitions.map(([id, label, event, route, choices]) => ({
  id,
  label,
  event,
  route,
  presets: choices.map(([name, body], index) => {
    const presetId = String(index + 1);
    return {
      id: presetId,
      name,
      layout: presetId,
      subject: id === 'verification' ? name + ' · {{school}}' : '[{{school}}] {{title}}',
      heading: index === 0 && id !== 'verification' ? '{{title}}' : name,
      body,
      footer:
        id === 'verification'
          ? 'This code expires in {{minutes}} minutes. Keep it private.'
          : '{{school}} · RG Education Solutions',
      button: route ? 'Open in portal' : '',
      htmlMode: 'structured',
      htmlContent: '',
    };
  }),
}));

export function typeForEvent(event = '') {
  const clean = String(event || '').trim();
  if (clean.endsWith('.verification_otp')) return 'verification';
  if (clean.startsWith('auth.') && clean.endsWith('_otp')) return 'security';
  if (clean.startsWith('mailing.')) return clean.split('.')[1] || 'custom';
  if (['fees.due_reminder', 'fees.overdue_alert'].includes(clean)) return 'feeReminder';
  if (clean === 'exams.results_published') return 'results';
  return emailTypes.find((item) => item.id === clean.split('.')[0])?.id || 'custom';
}

const legacyCopyKeys = ['subject', 'heading', 'body', 'button', 'footer'];

export function activeEmailTemplate(config, typeId) {
  const type = emailTypes.find((item) => item.id === typeId);
  if (!type) return { ...defaultEmailTemplate, style: '1' };
  const selection = config?.byType?.[typeId];
  const preset = type.presets.find((item) => item.id === selection?.active) || type.presets[0];
  const customized =
    config?.template &&
    legacyCopyKeys.some((key) => config.template[key] !== defaultEmailTemplate[key]);
  const legacy =
    !selection &&
    customized &&
    ['fees', 'feeReminder', 'attendance', 'leave', 'notices', 'security'].includes(typeId)
      ? config.template
      : null;
  const resolved = { ...preset, ...legacy, ...selection?.edits?.[preset.id] };
  return {
    ...resolved,
    layout: resolved.layout || preset.layout || preset.id,
    htmlMode: resolved.htmlMode || 'structured',
    htmlContent: resolved.htmlContent || '',
    style: resolved.layout || preset.id,
    presetId: preset.id,
    presetName: preset.name,
  };
}

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

// Isolate fallback persistence in memory so existing data and MongoDB are untouched.
const basename = fileURLToPath(new URL('../uploads/fallback_db.json', import.meta.url));
const original = {
  existsSync: fs.existsSync,
  readFileSync: fs.readFileSync,
  writeFileSync: fs.writeFileSync,
  renameSync: fs.renameSync,
};
const matches = (value) => typeof value === 'string' && value.startsWith(basename);
const files = new Map();
fs.existsSync = (file) => (matches(file) ? files.has(file) : original.existsSync(file));
fs.readFileSync = (file, ...args) => (matches(file) ? files.get(file) : original.readFileSync(file, ...args));
fs.writeFileSync = (file, value, ...args) => (matches(file) ? files.set(file, value) : original.writeFileSync(file, value, ...args));
fs.renameSync = (file, target) => {
  if (!matches(target)) return original.renameSync(file, target);
  files.set(target, files.get(file));
  files.delete(file);
};

try {
  // Import noticeRoutes so all route action buttons are registered in roleAccessService
  await import('../routes/noticeRoutes.js');
  const noticeService = await import('../services/noticeService.js');
  const { runNoticeSchedulerTick } = await import('../services/noticeSchedulerService.js');
  const { listUserNotifications } = await import('../services/notificationService.js');
  const { noticeToolExecutors } = await import('../ai/tools/notice.tools.js');
  const { FallbackDb } = await import('../services/dbFallback.js');
  const { default: tenantContext } = await import('../utils/tenantContext.js');
  const { resolveRoleConfig, saveRolePermission } = await import('../services/roleAccessService.js');

  const schoolA = 'NTC_SCHOOL_A';
  const schoolB = 'NTC_SCHOOL_B';

  const sessionA = FallbackDb.create('academicSessions', {
    schoolId: schoolA,
    sessionName: '2026-2027',
    isCurrent: true,
    status: 'active',
  });
  const sessionAId = String(sessionA._id || sessionA.id);

  // Seed custom role for schoolA
  await saveRolePermission(
    schoolA,
    'custom-warden',
    {
      name: 'Hostel Warden',
      modules: ['dashboard', 'profile', 'notifications'],
      buttons: ['MARK_AS_READ'],
      viewScope: 'school_wide',
      isCustomized: true,
    },
    { create: true, custom: true }
  );

  // Seed users across roles in schoolA
  const usersA = [
    { _id: 'usr-admin', id: 'usr-admin', schoolId: schoolA, name: 'School Admin', role: 'school-admin', email: 'admin@a.edu', isActive: true },
    { _id: 'usr-teacher', id: 'usr-teacher', schoolId: schoolA, name: 'Maya Teacher', role: 'teacher', email: 'maya@a.edu', isActive: true },
    { _id: 'usr-acct', id: 'usr-acct', schoolId: schoolA, name: 'Ravi Accountant', role: 'accountant', email: 'ravi@a.edu', isActive: true },
    { _id: 'usr-peon', id: 'usr-peon', schoolId: schoolA, name: 'Karan Peon', role: 'peon', email: 'karan@a.edu', isActive: true },
    { _id: 'usr-warden', id: 'usr-warden', schoolId: schoolA, name: 'Warden Ali', role: 'custom-warden', email: 'ali@a.edu', isActive: true },
  ];
  for (const u of usersA) FallbackDb.create('users', u);

  FallbackDb.create('students', {
    _id: 'stu-101',
    id: 'stu-101',
    schoolId: schoolA,
    name: 'Aarav Student',
    admissionNumber: 'ADM-901',
    email: 'aarav@a.edu',
    parentEmail: 'parent@a.edu',
    status: 'active',
  });

  const adminUser = usersA[0];
  const teacherUser = usersA[1];
  const acctUser = usersA[2];
  const peonUser = usersA[3];
  const wardenUser = usersA[4];
  const studentUser = { _id: 'stu-101', id: 'stu-101', schoolId: schoolA, name: 'Aarav Student', role: 'student' };
  const adminB = { _id: 'usr-b', id: 'usr-b', schoolId: schoolB, name: 'Admin B', role: 'school-admin' };

  const makeReq = async (user, body = {}, query = {}) => ({
    schoolId: user.schoolId,
    user,
    roleAccess: await (await import('../services/roleAccessService.js')).getActiveRoleConfig(user.schoolId, user.role),
    body,
    query,
    headers: {},
    ip: '127.0.0.1',
  });

  const scopeA = {
    schoolId: schoolA,
    sessionId: sessionAId,
    grades: [],
    readOnly: false,
    session: sessionA,
  };

  let allRoleNotice;
  let teacherNotice;
  let scheduledNotice;
  let wardenNotice;

  await tenantContext.run({ schoolId: schoolA, user: adminUser, academicScope: scopeA }, async () => {
    // 1. Role catalog includes built-in + custom roles + presets
    const rolesCatalog = await noticeService.getNoticeRolesCatalog(await makeReq(adminUser));
    assert.ok(rolesCatalog.roles.some((r) => r.role === 'accountant'));
    assert.ok(rolesCatalog.roles.some((r) => r.role === 'custom-warden' && r.isCustom));
    assert.ok(rolesCatalog.presets.some((p) => p.id === 'all'));

    // 2. Access control: student & peon cannot create notices
    await assert.rejects(
      () =>
        noticeService.createNotice(
          makeReqSync(studentUser, { title: 'Test', content: 'Blocked' }, resolveRoleConfig('student'))
        ),
      (err) => err.statusCode === 403
    );
    await assert.rejects(
      async () =>
        noticeService.createNotice(
          await makeReq(peonUser, { title: 'Test', content: 'Blocked' })
        ),
      (err) => err.statusCode === 403
    );

    // 3. Admin creates school-wide ('all') notice with acknowledgement & pin
    allRoleNotice = await noticeService.createNotice(
      await makeReq(adminUser, {
        title: 'Campus Safety Drill',
        content: 'Mandatory campus safety drill tomorrow at 10 AM.',
        category: 'Urgent',
        priority: 'urgent',
        targetRoles: ['all'],
        pinned: true,
        requiresAcknowledgement: true,
        sendNotification: true,
      })
    );
    assert.equal(allRoleNotice.effectiveStatus, 'published');
    assert.deepEqual(allRoleNotice.targetRoles, ['all']);
    assert.equal(allRoleNotice.pinned, true);
    assert.ok(allRoleNotice.timeline.some((e) => e.action === 'CREATED'));
    assert.ok(allRoleNotice.timeline.some((e) => e.action === 'PUBLISHED'));
    assert.ok(allRoleNotice.timeline.some((e) => e.action === 'NOTIFIED'));

    // 4. Teacher creates notice targeted ONLY to teacher & hod
    teacherNotice = await noticeService.createNotice(
      await makeReq(teacherUser, {
        title: 'Faculty Grading Sync',
        content: 'Submit Term 1 grades before Friday.',
        category: 'Academic',
        priority: 'high',
        targetRoles: ['teacher', 'hod'],
        sendNotification: true,
      })
    );
    assert.deepEqual(teacherNotice.targetRoles, ['teacher', 'hod']);

    // 5. Admin creates notice targeted specifically to custom-warden
    wardenNotice = await noticeService.createNotice(
      await makeReq(adminUser, {
        title: 'Dormitory Gate Check',
        content: 'Inspect hostel wing B curfew logs.',
        targetRoles: ['custom-warden'],
        sendNotification: false,
      })
    );

    // 6. Ownership access check: Teacher CANNOT edit or delete Admin's notice
    await assert.rejects(
      () => noticeService.updateNotice(makeReqSync(teacherUser, { title: 'Hacked' }, resolveRoleConfig('teacher')), allRoleNotice.id),
      (err) => err.statusCode === 403
    );
    await assert.rejects(
      () => noticeService.deleteNotice(makeReqSync(teacherUser, {}, resolveRoleConfig('teacher')), allRoleNotice.id),
      (err) => err.statusCode === 403
    );

    // Teacher CAN edit their own notice
    const editedTeacher = await noticeService.updateNotice(
      await makeReq(teacherUser, { title: 'Faculty Grading Sync (Updated)' }),
      teacherNotice.id
    );
    assert.equal(editedTeacher.title, 'Faculty Grading Sync (Updated)');
    assert.ok(editedTeacher.timeline.some((e) => e.action === 'UPDATED'));

    // 7. Admin schedules a future notice for accountant & student with expiry
    const futurePublish = new Date(Date.now() + 2 * 60 * 60 * 1000);
    const futureExpiry = new Date(Date.now() + 5 * 60 * 60 * 1000);
    scheduledNotice = await noticeService.createNotice(
      await makeReq(adminUser, {
        title: 'Fee Portal Window Notice',
        content: 'Online fee installment window opens soon.',
        category: 'Fee',
        priority: 'high',
        targetRoles: ['accountant', 'student'],
        scheduleMode: 'scheduled',
        publishAt: futurePublish.toISOString(),
        expiresAt: futureExpiry.toISOString(),
        sendNotification: true,
      })
    );
    assert.equal(scheduledNotice.effectiveStatus, 'scheduled');
    assert.equal(scheduledNotice.active, false);
    assert.ok(scheduledNotice.timeline.some((e) => e.action === 'SCHEDULED'));

    // 8. Role-wise board visibility BEFORE scheduled time
    const studentBoardBefore = await noticeService.listNotices(await makeReq(studentUser), { view: 'board' });
    assert.equal(studentBoardBefore.notices.length, 1);
    assert.equal(studentBoardBefore.notices[0].id, allRoleNotice.id);

    const teacherBoard = await noticeService.listNotices(await makeReq(teacherUser), { view: 'board' });
    assert.equal(teacherBoard.notices.length, 2); // allRole + teacherNotice

    const wardenBoard = await noticeService.listNotices(await makeReq(wardenUser), { view: 'board' });
    assert.equal(wardenBoard.notices.length, 2); // allRole + wardenNotice

    const peonBoard = await noticeService.listNotices(await makeReq(peonUser), { view: 'board' });
    assert.equal(peonBoard.notices.length, 1); // only allRole

    // Scheduled notice is hidden from accountant's board before publishAt
    const acctBoardBefore = await noticeService.listNotices(await makeReq(acctUser), { view: 'board' });
    assert.equal(acctBoardBefore.notices.length, 1);

    // 9. Read & Acknowledge receipts
    await noticeService.acknowledgeNotice(await makeReq(studentUser), allRoleNotice.id);
    const detailForAdmin = await noticeService.getNoticeById(await makeReq(adminUser), allRoleNotice.id);
    assert.equal(detailForAdmin.readCount, 1);
    assert.equal(detailForAdmin.acknowledgedCount, 1);
    assert.equal(detailForAdmin.readBy[0].userRole, 'student');

    // Non-analytics user (student) does NOT get full readBy list or internal admin activity
    const detailForStudent = await noticeService.getNoticeById(await makeReq(studentUser), allRoleNotice.id);
    assert.equal(detailForStudent.isAcknowledged, true);
    assert.equal(detailForStudent.readBy, undefined);
    assert.ok(detailForStudent.timeline.every((ev) => ev.action === 'PUBLISHED'));

    // Student timeline shows ONLY published notices for student & all (no NOTIFIED/CREATED/teacherNotice)
    const studentTimeline = await noticeService.getNoticeTimeline(await makeReq(studentUser), { view: 'board' });
    assert.equal(studentTimeline.fullActivityAccess, false);
    assert.equal(studentTimeline.events.length, 1);
    assert.equal(studentTimeline.events[0].noticeId, allRoleNotice.id);
    assert.equal(studentTimeline.events[0].action, 'PUBLISHED');

    // Verify In-App Notifications created for matching roles before scheduler
    const stuNotifsBefore = await listUserNotifications(await makeReq(studentUser));
    assert.ok(stuNotifsBefore.notifications.some((n) => n.entityId === allRoleNotice.id));
    assert.ok(!stuNotifsBefore.notifications.some((n) => n.entityId === teacherNotice.id));
    assert.ok(!stuNotifsBefore.notifications.some((n) => n.entityId === scheduledNotice.id));

    // AI tool getNotices respects role visibility
    const aiStudentNotices = await noticeToolExecutors.getNotices({}, { schoolId: schoolA, user: studentUser, roleAccess: resolveRoleConfig('student') });
    assert.equal(aiStudentNotices.notices.length, 1);
  });

  // 10. Advance clock past publishAt and run background scheduler tick
  const afterPublish = new Date(Date.now() + 3 * 60 * 60 * 1000);
  await runNoticeSchedulerTick({ now: afterPublish });

  await tenantContext.run({ schoolId: schoolA, user: acctUser, academicScope: scopeA }, async () => {
    const acctBoardAfter = await noticeService.listNotices(await makeReq(acctUser), { view: 'board' });
    assert.ok(acctBoardAfter.notices.some((n) => n.id === scheduledNotice.id));

    const stuNotifsAfter = await listUserNotifications(await makeReq(studentUser));
    assert.ok(stuNotifsAfter.notifications.some((n) => n.entityId === scheduledNotice.id));

    // Peon should NOT get notification for accountant+student scheduled notice
    const peonNotifsAfter = await listUserNotifications(await makeReq(peonUser));
    assert.ok(!peonNotifsAfter.notifications.some((n) => n.entityId === scheduledNotice.id));
  });

  // Running scheduler again should not duplicate notifications
  const notifCountBeforeSecondTick = (FallbackDb.find('notifications') || []).filter(
    (n) => n.entityId === scheduledNotice.id
  ).length;
  await runNoticeSchedulerTick({ now: afterPublish });
  const notifCountAfterSecondTick = (FallbackDb.find('notifications') || []).filter(
    (n) => n.entityId === scheduledNotice.id
  ).length;
  assert.equal(notifCountAfterSecondTick, notifCountBeforeSecondTick);

  // 11. Advance clock past expiresAt and verify auto-expiry -> History & Timeline
  const afterExpiry = new Date(Date.now() + 6 * 60 * 60 * 1000);
  await runNoticeSchedulerTick({ now: afterExpiry });

  await tenantContext.run({ schoolId: schoolA, user: adminUser, academicScope: scopeA }, async () => {
    const historyList = await noticeService.listNotices(await makeReq(adminUser), {
      view: 'manage',
      status: 'history',
    });
    assert.ok(historyList.notices.some((n) => n.id === scheduledNotice.id && n.effectiveStatus === 'expired'));

    const timeline = await noticeService.getNoticeTimeline(await makeReq(adminUser), { view: 'manage' });
    assert.equal(timeline.fullActivityAccess, true);
    assert.ok(timeline.events.some((e) => e.noticeId === scheduledNotice.id && e.action === 'EXPIRED'));
    assert.ok(timeline.events.some((e) => e.action === 'NOTIFIED'));

    // Student timeline after scheduled notice went live & expired: still excludes expired/teacher notices and internal activity
    const stuTimelineAfter = await noticeService.getNoticeTimeline(await makeReq(studentUser), { view: 'board' });
    assert.ok(stuTimelineAfter.events.every((e) => e.action === 'PUBLISHED'));
    assert.ok(!stuTimelineAfter.events.some((e) => e.noticeId === teacherNotice.id));
    assert.ok(!stuTimelineAfter.events.some((e) => e.noticeId === scheduledNotice.id));

    // Archive and restore flow
    const archived = await noticeService.archiveNotice(await makeReq(adminUser), wardenNotice.id);
    assert.equal(archived.effectiveStatus, 'archived');
    const restored = await noticeService.restoreNotice(await makeReq(adminUser), wardenNotice.id);
    assert.equal(restored.effectiveStatus, 'published');
  });

  // 12. Tenant isolation: School B sees zero notices from School A
  await tenantContext.run({ schoolId: schoolB, user: adminB }, async () => {
    const bList = await noticeService.listNotices(await makeReq(adminB), { view: 'manage' });
    assert.equal(bList.notices.length, 0);
  });

  console.log('✅ All Notice Board role-wise, scheduling, notification, timeline, and access tests passed!');
} finally {
  Object.assign(fs, original);
}

function makeReqSync(user, body = {}, roleAccess = null) {
  return {
    schoolId: user.schoolId,
    user,
    roleAccess,
    body,
    query: {},
    headers: {},
    ip: '127.0.0.1',
  };
}

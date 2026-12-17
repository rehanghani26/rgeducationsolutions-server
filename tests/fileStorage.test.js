import assert from 'node:assert/strict';
import fs from 'node:fs';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import express from 'express';
import { S3Client, PutObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';

test('file upload, save, retrieval, expired URL recovery and tenant isolation', async (t) => {
  const fallbackPath = fileURLToPath(new URL('../uploads/fallback_db.json', import.meta.url));
  const isFallbackFile = (file) => typeof file === 'string' && file.startsWith(fallbackPath);
  const files = new Map();
  const original = { ...fs };
  t.mock.method(fs, 'existsSync', (file) => isFallbackFile(file) ? files.has(file) : original.existsSync(file));
  t.mock.method(fs, 'readFileSync', (file, ...args) => isFallbackFile(file) ? files.get(file) : original.readFileSync(file, ...args));
  t.mock.method(fs, 'writeFileSync', (file, data, ...args) => isFallbackFile(file) ? files.set(file, data) : original.writeFileSync(file, data, ...args));
  t.mock.method(fs, 'renameSync', (file, target) => {
    if (!isFallbackFile(target)) return original.renameSync(file, target);
    files.set(target, files.get(file));
    files.delete(file);
  });

  Object.assign(process.env, {
    AWS_REGION: 'us-east-1', AWS_ACCESS_KEY_ID: 'test', AWS_SECRET_ACCESS_KEY: 'test',
    AWS_S3_BUCKET_NAME: 'rges-file-test',
  });
  const objects = new Map();
  t.mock.method(S3Client.prototype, 'send', async (command) => {
    if (command instanceof PutObjectCommand) {
      objects.set(command.input.Key, command.input);
      return {};
    }
    if (command instanceof GetObjectCommand) {
      const file = objects.get(command.input.Key);
      if (!file) throw Object.assign(new Error('Missing object'), { name: 'NoSuchKey' });
      return { Body: Readable.from(file.Body), ContentType: file.ContentType, ContentLength: file.Body.length };
    }
    throw new Error('Unexpected S3 command');
  });

  const { FallbackDb } = await import('../services/dbFallback.js');
  const { generateTokens } = await import('../middleware/auth.js');
  const { getStoredFileId, resolveFileUrl } = await import('../config/s3.js');
  const { default: fileRoutes } = await import('../routes/fileRoutes.js');
  const { default: profileRoutes } = await import('../routes/profileRoutes.js');
  const { default: studentRoutes } = await import('../routes/studentRoutes.js');
  const { default: teacherRoutes } = await import('../routes/teacherRoutes.js');
  const { default: portalRoutes } = await import('../routes/portalRoutes.js');
  const { default: inventoryRoutes } = await import('../routes/inventoryRoutes.js');
  const admin = { id: 'file-admin', schoolId: 'FILE_TEST_A', role: 'super-admin', name: 'Test administrator', isActive: true };
  const other = { ...admin, id: 'other-admin', schoolId: 'FILE_TEST_B' };
  FallbackDb.create('users', admin);
  FallbackDb.create('users', other);

  const app = express();
  app.use(express.json());
  app.use('/files', fileRoutes);
  app.use('/profile', profileRoutes);
  app.use('/students', studentRoutes);
  app.use('/teachers', teacherRoutes);
  app.use('/inventory', inventoryRoutes);
  app.use('/portal', (req, _res, next) => {
    if (req.query.schoolId) req.schoolAccess = { schoolId: req.query.schoolId, status: 'active' };
    next();
  }, portalRoutes);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = (path, account = admin, options = {}) => fetch(base + path, {
    ...options,
    headers: { ...(account ? { Authorization: `Bearer ${generateTokens(account).accessToken}` } : {}), ...options.headers },
  });

  const image = Buffer.from('89504e470d0a1a0a', 'hex');
  const form = new FormData();
  form.append('file', new Blob([image], { type: 'image/png' }), 'profile photo.png');
  const upload = await request('/profile/upload-avatar', admin, { method: 'POST', body: form });
  assert.equal(upload.status, 200);
  const { id, originalName, imagesRef } = await upload.json();
  assert.equal(originalName, 'profile photo.png');
  assert.ok(id.startsWith('school-erp/avatars/tenant/FILE_TEST_A/file-admin/'));
  assert.equal(objects.get(id).Metadata.originalname, encodeURIComponent(originalName));
  assert.equal(FallbackDb.findById('users', admin.id).avatar, undefined);

  const pending = await request('/files?id=' + encodeURIComponent(id));
  assert.equal(pending.status, 200);
  assert.deepEqual(Buffer.from(await pending.arrayBuffer()), image);
  assert.equal((await request('/files?id=' + encodeURIComponent(id), other)).status, 404);
  assert.equal((await request('/files?id=' + encodeURIComponent(id), null)).status, 401);

  const save = await request('/profile/avatar', admin, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ imagesRef }),
  });
  assert.equal(save.status, 200);
  const stored = FallbackDb.findById('users', admin.id);
  assert.equal(stored.imagesRef.id, id);
  assert.equal(stored.imagesRef.originalName, originalName);
  assert.equal(stored.avatar, id);
  const expired = `https://rges-file-test.s3.us-east-1.amazonaws.com/${id}?X-Amz-Signature=expired`;
  assert.equal(getStoredFileId(expired), id);
  assert.equal(await resolveFileUrl(expired), id);
  assert.equal((await request('/files?id=' + encodeURIComponent(id))).status, 200);
  const legacyId = 'school-erp/avatars/old-avatar.png';
  objects.set(legacyId, { Body: image, ContentType: 'image/png' });
  FallbackDb.update('users', admin.id, { avatar: `https://rges-file-test.s3.us-east-1.amazonaws.com/${legacyId}?X-Amz-Signature=expired`, imagesRef: { id: legacyId } });
  assert.equal((await request('/files?id=' + encodeURIComponent(legacyId))).status, 200);
  assert.equal((await request('/files?id=' + encodeURIComponent(legacyId), other)).status, 404);

  const legacyLogoId = 'school-erp/company-profile/logo/old-logo.png';
  objects.set(legacyLogoId, { Body: image, ContentType: 'image/png' });
  FallbackDb.updateSettings({
    schoolId: admin.schoolId,
    schoolLogoPublicId: legacyLogoId,
    schoolLogo: `https://rges-file-test.s3.us-east-1.amazonaws.com/${legacyLogoId}?X-Amz-Signature=expired`,
  });
  const legacyLogo = await request('/files?id=' + encodeURIComponent(legacyLogoId));
  assert.equal(legacyLogo.status, 200);
  assert.deepEqual(Buffer.from(await legacyLogo.arrayBuffer()), image);
  assert.equal((await request('/files?id=' + encodeURIComponent(legacyLogoId), other)).status, 404);

  const studentForm = new FormData();
  studentForm.append('file', new Blob([image], { type: 'image/png' }), 'student.png');
  studentForm.append('type', 'photo');
  const studentUpload = await request('/students/upload-file', admin, { method: 'POST', body: studentForm });
  assert.equal(studentUpload.status, 200);
  const studentFile = await studentUpload.json();
  assert.equal(studentFile.originalName, 'student.png');
  assert.equal((await request('/files?id=' + encodeURIComponent(studentFile.id))).status, 200);
  FallbackDb.create('students', { id: 'student-1', schoolId: admin.schoolId, name: 'Test Student', status: 'active', admissionNumber: 'FILE-1' });
  const studentSave = await request('/students/student-1', admin, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ imagesRef: studentFile.imagesRef }),
  });
  assert.equal(studentSave.status, 200);
  assert.equal(FallbackDb.findById('students', 'student-1').imagesRef.id, studentFile.id);

  const teacherForm = new FormData();
  teacherForm.append('file', new Blob([image], { type: 'image/png' }), 'teacher.png');
  teacherForm.append('kind', 'photo');
  const teacherUpload = await request('/teachers/upload-file', admin, { method: 'POST', body: teacherForm });
  assert.equal(teacherUpload.status, 201);
  const { data: teacherFile } = await teacherUpload.json();
  assert.equal(teacherFile.originalName, 'teacher.png');
  const teacherSave = await request('/teachers', admin, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ firstName: 'Test', lastName: 'Teacher', email: 'teacher@example.test', phone: '1234567890',
      designation: 'Teacher', password: 'test-password', photoFile: teacherFile }),
  });
  assert.equal(teacherSave.status, 201);
  const teacherRecord = (await teacherSave.json()).teacher;
  const teacherStored = FallbackDb.findById('teachers', teacherRecord.id || teacherRecord._id);
  assert.equal(teacherStored.photoFile.id, teacherFile.id);
  assert.equal(teacherStored.photoFile.data, undefined);
  assert.equal((await request('/teachers/' + (teacherRecord.id || teacherRecord._id) + '/files/photo')).status, 200);

  const inventoryForm = new FormData();
  inventoryForm.append('files', new Blob([Buffer.from('%PDF-1.5')], { type: 'application/pdf' }), 'invoice.pdf');
  const inventoryUpload = await request('/inventory/upload-attachment', admin, { method: 'POST', body: inventoryForm });
  assert.equal(inventoryUpload.status, 201);
  const { data: { files: [attachment] } } = await inventoryUpload.json();
  assert.equal(attachment.originalName, 'invoice.pdf');
  const inventorySave = await request('/inventory', admin, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Test item', quantity: 0, category: 'General', unitCost: 10, additionalAttachments: [attachment] }),
  });
  assert.equal(inventorySave.status, 201);
  const inventoryStored = FallbackDb.find('inventory').find((item) => item.name === 'Test item');
  assert.equal(inventoryStored.additionalAttachments[0].id, attachment.id);
  assert.equal(inventoryStored.additionalAttachments[0].url, '');
  assert.equal((await request('/files?id=' + encodeURIComponent(attachment.id))).status, 200);

  const portalForm = new FormData();
  portalForm.append('image', new Blob([image], { type: 'image/png' }), 'hero.png');
  const portalUpload = await request('/portal/upload-image', admin, { method: 'POST', body: portalForm });
  assert.equal(portalUpload.status, 201);
  const { data: portalFile } = await portalUpload.json();
  const portalSave = await request('/portal/settings', admin, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: true, heroImage: portalFile.id, heroImageOriginalName: portalFile.originalName }),
  });
  assert.equal(portalSave.status, 200);
  assert.equal(FallbackDb.getSettings().portalSettings.heroImage, portalFile.id);
  const publicFile = await request('/portal/media?schoolId=' + admin.schoolId + '&id=' + encodeURIComponent(portalFile.id), null);
  assert.equal(publicFile.status, 200);
  assert.equal((await request('/portal/media?schoolId=' + other.schoolId + '&id=' + encodeURIComponent(portalFile.id), null)).status, 404);
  assert.equal((await request('/portal/media?schoolId=' + admin.schoolId + '&id=' + encodeURIComponent(teacherFile.id), null)).status, 404);
  const foreign = await request('/profile/avatar', other, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ imagesRef }),
  });
  assert.equal(foreign.status, 400);
});

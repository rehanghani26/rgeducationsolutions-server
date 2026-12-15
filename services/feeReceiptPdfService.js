import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';
import { checkFallback } from '../config/db.js';
import Setting from '../models/Setting.js';
import { formatClassName } from '../utils/academicClass.js';
import { academicError } from '../utils/academicScope.js';
import { getSchool, readProcurement } from './procurementStore.js';
import { resolveAuthorizedStudentId } from './financeOperationsService.js';
import { roundMoney } from './financeHelpers.js';

function pdfMoney(amount, currencySymbol = '₹') {
  const prefix = currencySymbol === '₹' ? 'Rs. ' : `${currencySymbol || 'Rs.'} `;
  const n = Number(amount || 0);
  const formatted = Number.isFinite(n)
    ? n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    : '0.00';
  return `${prefix}${formatted}`;
}

async function readSchoolProfile(req) {
  const schoolId = getSchool(req);
  if (checkFallback()) {
    const { FallbackDb } = await import('./dbFallback.js');
    return FallbackDb.getSettings() || { schoolName: 'RGES School', schoolId };
  }
  return (await Setting.findOne({ schoolId }).lean()) || { schoolName: 'RGES School', schoolId };
}

export async function generateFeeReceiptPdf(req, paymentId, { origin = '' } = {}) {
  const store = readProcurement(req);
  const payment = await store.get('feePayments', paymentId);
  if (!payment) throw academicError('Fee receipt not found.', 404);

  // Enforce ownership for student/parent callers
  await resolveAuthorizedStudentId(req, String(payment.studentId));

  const [settings, openInvoices] = await Promise.all([
    readSchoolProfile(req),
    store.find('feeInvoices', {
      sessionId: String(payment.sessionId),
      studentId: String(payment.studentId),
    }),
  ]);

  const remainingDue = roundMoney(
    openInvoices
      .filter((i) => i.status !== 'voided')
      .reduce((s, i) => s + Number(i.balanceDue || 0), 0)
  );

  const verifyUrl = `${origin || 'https://api.rgeducationsolutions.in'}/api/v1/finance/verify-receipt/${payment.verificationToken}`;
  const qrDataUrl = await QRCode.toDataURL(verifyUrl, { width: 120, margin: 1 }).catch(() => null);

  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 40 });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve({ buffer: Buffer.concat(chunks), payment }));
    doc.on('error', reject);

    const schoolName = settings.schoolName || 'Enterprise School ERP';
    const cur = settings.currencySymbol || '₹';

    // Header Banner
    doc.rect(40, 40, 515, 76).fill('#0f172a');
    doc.fillColor('#f97316').fontSize(10).font('Helvetica-Bold').text('OFFICIAL FEE PAYMENT RECEIPT', 56, 52);
    doc.fillColor('#ffffff').fontSize(18).font('Helvetica-Bold').text(schoolName, 56, 68);
    doc
      .fillColor('#cbd5e1')
      .fontSize(9)
      .font('Helvetica')
      .text(
        [settings.schoolAddress, settings.phone, settings.email].filter(Boolean).join('  |  ') ||
          `School Code: ${getSchool(req)}`,
        56,
        92
      );

    doc.fillColor('#ffffff').fontSize(11).font('Helvetica-Bold').text(payment.receiptNumber, 400, 56, {
      width: 140,
      align: 'right',
    });
    doc
      .fillColor(
        payment.clearanceStatus === 'cleared'
          ? '#4ade80'
          : payment.clearanceStatus === 'pending_clearance'
            ? '#fbbf24'
            : '#f87171'
      )
      .fontSize(9)
      .font('Helvetica-Bold')
      .text(String(payment.clearanceStatus || 'cleared').replace(/_/g, ' ').toUpperCase(), 400, 74, {
        width: 140,
        align: 'right',
      });

    // Student & Receipt Info Box
    let y = 132;
    doc.roundedRect(40, y, 515, 72, 6).strokeColor('#cbd5e1').lineWidth(1).stroke();
    doc.fillColor('#64748b').fontSize(8).font('Helvetica-Bold');
    doc.text('STUDENT NAME', 54, y + 10);
    doc.text('ADMISSION NO.', 250, y + 10);
    doc.text('CLASS / SESSION', 400, y + 10);

    doc.fillColor('#0f172a').fontSize(10).font('Helvetica-Bold');
    doc.text(payment.studentName || 'Student', 54, y + 22);
    doc.text(payment.admissionNumber || '-', 250, y + 22);
    doc.text(
      `${formatClassName(payment.className) || payment.className || '-'} · ${payment.sessionName || ''}`,
      400,
      y + 22
    );

    doc.fillColor('#64748b').fontSize(8).font('Helvetica-Bold');
    doc.text('PAYMENT DATE', 54, y + 42);
    doc.text('COLLECTED BY', 250, y + 42);
    doc.text('GATEWAY / REF', 400, y + 42);

    doc.fillColor('#0f172a').fontSize(9).font('Helvetica');
    doc.text(new Date(payment.paymentDate || payment.createdAt).toLocaleString('en-IN'), 54, y + 54);
    doc.text(payment.collectedByName || 'Accounts Desk', 250, y + 54);
    doc.text(
      payment.gatewayOrderId || payment.tenders?.[0]?.reference || payment.tenders?.[0]?.method || '-',
      400,
      y + 54,
      { width: 145 }
    );

    // Allocations Table
    y += 90;
    doc.rect(40, y, 515, 24).fill('#f1f5f9');
    doc.fillColor('#334155').fontSize(8).font('Helvetica-Bold');
    doc.text('#', 50, y + 8);
    doc.text('FEE COMPONENT', 75, y + 8);
    doc.text('INVOICE NO.', 330, y + 8);
    doc.text('AMOUNT PAID', 450, y + 8, { width: 92, align: 'right' });
    y += 26;

    const allocs = payment.allocations || [];
    if (!allocs.length) {
      doc.fillColor('#334155').fontSize(9).font('Helvetica').text('Advance Wallet Deposit / Credit', 75, y + 6);
      doc.text('-', 330, y + 6);
      doc.text(pdfMoney(payment.totalAmount, cur), 450, y + 6, { width: 92, align: 'right' });
      y += 22;
    } else {
      allocs.forEach((al, idx) => {
        if (y > 680) {
          doc.addPage();
          y = 50;
        }
        doc.fillColor('#0f172a').fontSize(9).font('Helvetica');
        doc.text(String(idx + 1), 50, y + 4);
        doc.text(al.feeHeadName || al.feeHeadCode || 'Fee Item', 75, y + 4, { width: 245 });
        doc.text(al.invoiceNumber || '-', 330, y + 4);
        doc.font('Helvetica-Bold').text(pdfMoney(al.amountApplied, cur), 450, y + 4, {
          width: 92,
          align: 'right',
        });
        doc.moveTo(40, y + 20).lineTo(555, y + 20).strokeColor('#e2e8f0').lineWidth(0.5).stroke();
        y += 22;
      });
    }

    // Tenders & Summary Box
    y += 12;
    doc.roundedRect(40, y, 340, 88, 6).strokeColor('#cbd5e1').lineWidth(1).stroke();
    doc.fillColor('#64748b').fontSize(8).font('Helvetica-Bold').text('PAYMENT TENDERS & NOTES', 52, y + 10);
    let ty = y + 24;
    (payment.tenders || []).forEach((t) => {
      const refPart = [t.chequeNumber && `Chq #${t.chequeNumber}`, t.reference].filter(Boolean).join(' · ');
      doc
        .fillColor('#0f172a')
        .fontSize(9)
        .font('Helvetica')
        .text(`${t.method}: ${pdfMoney(t.amount, cur)}${refPart ? ` (${refPart})` : ''}`, 52, ty, {
          width: 315,
        });
      ty += 14;
    });
    if (payment.clearanceStatus === 'pending_clearance') {
      doc
        .fillColor('#b45309')
        .fontSize(8)
        .font('Helvetica-Bold')
        .text('Note: Cheque receipt is subject to bank realization.', 52, y + 72);
    }

    // Totals Right Card
    doc.roundedRect(392, y, 163, 88, 6).fill('#fff7ed').strokeColor('#fdba74').stroke();
    doc.fillColor('#9a3412').fontSize(8).font('Helvetica-Bold').text('TOTAL RECEIVED', 404, y + 12);
    doc.fillColor('#0f172a').fontSize(15).font('Helvetica-Bold').text(pdfMoney(payment.totalAmount, cur), 404, y + 26);
    doc
      .fillColor('#475569')
      .fontSize(8)
      .font('Helvetica')
      .text(`Wallet Credited: ${pdfMoney(payment.walletCredited || 0, cur)}`, 404, y + 50);
    doc
      .fillColor(remainingDue > 0 ? '#be123c' : '#15803d')
      .fontSize(9)
      .font('Helvetica-Bold')
      .text(`Balance Remaining: ${pdfMoney(remainingDue, cur)}`, 404, y + 66);

    // QR Code & Signature Footer
    y += 108;
    if (qrDataUrl) {
      doc.image(qrDataUrl, 40, y, { width: 72, height: 72 });
      doc
        .fillColor('#64748b')
        .fontSize(8)
        .font('Helvetica')
        .text('Scan QR to verify authenticity online.', 122, y + 20);
      doc.text(`Verification ID: ${payment.verificationToken.slice(0, 16)}...`, 122, y + 34);
    }
    doc
      .fillColor('#0f172a')
      .fontSize(9)
      .font('Helvetica-Bold')
      .text('Authorized Signatory / Accounts', 385, y + 48, { width: 170, align: 'right' });

    doc.end();
  });
}

export async function generateFeeInvoicePdf(req, invoiceId) {
  const store = readProcurement(req);
  const invoice = await store.get('feeInvoices', invoiceId);
  if (!invoice) throw academicError('Fee invoice not found.', 404);

  await resolveAuthorizedStudentId(req, String(invoice.studentId));
  const settings = await readSchoolProfile(req);
  const cur = settings.currencySymbol || '₹';

  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 40 });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve({ buffer: Buffer.concat(chunks), invoice }));
    doc.on('error', reject);

    doc.rect(40, 40, 515, 70).fill('#0f172a');
    doc.fillColor('#f97316').fontSize(10).font('Helvetica-Bold').text('STUDENT FEE DEMAND CHALLAN / INVOICE', 56, 52);
    doc.fillColor('#ffffff').fontSize(17).font('Helvetica-Bold').text(settings.schoolName || 'RGES School', 56, 68);
    doc.fillColor('#ffffff').fontSize(11).text(invoice.invoiceNumber, 400, 58, { width: 140, align: 'right' });
    doc.fillColor('#cbd5e1').fontSize(9).text(`Status: ${String(invoice.status).toUpperCase()}`, 400, 76, {
      width: 140,
      align: 'right',
    });

    let y = 128;
    doc.fillColor('#0f172a').fontSize(10).font('Helvetica-Bold').text(`${invoice.studentName} (${invoice.admissionNumber})`, 40, y);
    doc
      .fillColor('#475569')
      .fontSize(9)
      .font('Helvetica')
      .text(
        `Class: ${formatClassName(invoice.className) || invoice.className} · ${invoice.title} · Due: ${new Date(invoice.dueDate).toLocaleDateString('en-IN')}`,
        40,
        y + 15
      );

    y += 42;
    doc.rect(40, y, 515, 22).fill('#f1f5f9');
    doc.fillColor('#334155').fontSize(8).font('Helvetica-Bold');
    doc.text('FEE HEAD', 48, y + 7);
    doc.text('BASE', 290, y + 7, { width: 65, align: 'right' });
    doc.text('DISC/TAX', 360, y + 7, { width: 65, align: 'right' });
    doc.text('PAID', 430, y + 7, { width: 55, align: 'right' });
    doc.text('DUE', 490, y + 7, { width: 60, align: 'right' });
    y += 24;

    (invoice.items || [])
      .filter((it) => !it.isVoided)
      .forEach((it) => {
        doc.fillColor('#0f172a').fontSize(9).font('Helvetica').text(it.feeHeadName, 48, y + 4, { width: 235 });
        doc.text(pdfMoney(it.baseAmount, cur), 290, y + 4, { width: 65, align: 'right' });
        doc.text(
          `-${it.discountAmount || 0}/+${it.taxAmount || 0}`,
          360,
          y + 4,
          { width: 65, align: 'right' }
        );
        doc.text(pdfMoney(it.paidAmount, cur), 430, y + 4, { width: 55, align: 'right' });
        doc.font('Helvetica-Bold').text(pdfMoney(it.balanceDue, cur), 490, y + 4, { width: 60, align: 'right' });
        doc.moveTo(40, y + 20).lineTo(555, y + 20).strokeColor('#e2e8f0').lineWidth(0.5).stroke();
        y += 22;
      });

    y += 14;
    doc.fillColor('#0f172a').fontSize(11).font('Helvetica-Bold').text(
      `Grand Total: ${pdfMoney(invoice.grandTotal, cur)}   |   Paid: ${pdfMoney(invoice.paidAmount, cur)}   |   Balance Due: ${pdfMoney(invoice.balanceDue, cur)}`,
      40,
      y
    );

    doc.end();
  });
}

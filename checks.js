// review-desk: validation rules for extracted invoice data.
// Pure functions, no dependencies. Each check returns a list of issues:
// { field, level: 'error' | 'warn', message }
(function (root) {
  'use strict';
  const round2 = (n) => { n = Number(n); return Math.sign(n) * Math.round((Math.abs(n) + Number.EPSILON) * 100) / 100; };
  const near = (a, b, tol = 0.005) => Math.abs(round2(a) - round2(b)) <= tol + 1e-9;
  // Compare identifiers without case, spaces, dots or dashes.
  const norm = (s) => String(s ?? '').toUpperCase().replace(/[\s.-]/g, '');
  const normId = (s) => norm(s).replace(/^ES/, '');
  // Invoice numbers keep their separators as one dash, so 2024-1-11 and 2024-11-1 stay different.
  const normNumber = (s) => String(s ?? '').toUpperCase().replace(/[\s.\-\/]+/g, '-').replace(/^-+|-+$/g, '');
  // A number, or text that is plainly a decimal number (no 0x10, no true/false).
  const isNumber = (v) => (typeof v === 'number' ? Number.isFinite(v) : typeof v === 'string' && /^\s*-?\d+(\.\d+)?\s*$/.test(v));

  // Spanish tax IDs: NIF (DNI + letter), NIE (X/Y/Z + 7 digits + letter), CIF and K/L/M (letter + 7 digits + control).
  function validSpanishTaxId(raw) {
    const id = normId(raw);
    const letters = 'TRWAGMYFPDXBNJZSQVHLCKE';
    if (/^\d{8}[A-Z]$/.test(id)) return letters[parseInt(id.slice(0, 8), 10) % 23] === id[8];
    if (/^[XYZ]\d{7}[A-Z]$/.test(id)) {
      const n = parseInt('XYZ'.indexOf(id[0]) + id.slice(1, 8), 10);
      return letters[n % 23] === id[8];
    }
    if (/^[ABCDEFGHJKLMNPQRSUVW]\d{7}[0-9A-J]$/.test(id)) {
      const d = id.slice(1, 8).split('').map(Number);
      let sum = 0;
      d.forEach((x, i) => {
        if (i % 2 === 0) { const y = x * 2; sum += Math.floor(y / 10) + (y % 10); } else sum += x;
      });
      const c = (10 - (sum % 10)) % 10;
      const last = id[8], letter = 'JABCDEFGHI'[c];
      if ('KLMNPQRSW'.includes(id[0])) return last === letter;   // control must be a letter
      if ('ABEH'.includes(id[0])) return last === String(c);      // control must be a digit
      return last === String(c) || last === letter;
    }
    return false;
  }

  // IBAN length per country (SEPA area). A country that is not listed is rejected.
  const IBAN_LENGTH = { AD: 24, AT: 20, BE: 16, BG: 22, CH: 21, CY: 28, CZ: 24, DE: 22, DK: 18, EE: 20, ES: 24, FI: 18, FR: 27, GB: 22, GI: 23, GR: 27, HR: 21, HU: 28,
    IE: 22, IS: 26, IT: 27, LI: 21, LT: 20, LU: 20, LV: 21, MC: 27, MT: 31, NL: 18, NO: 15, PL: 28, PT: 25, RO: 24, SE: 24, SI: 19, SK: 24, SM: 27, VA: 22 };

  // IBAN, ISO 13616 mod-97.
  function validIban(raw) {
    const iban = String(raw ?? '').toUpperCase().replace(/[\u200B-\u200D\u2060\uFEFF]/g, '').replace(/^\s*IBAN\s*:?/, '').replace(/[\s.-]/g, '');
    if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(iban)) return false;
    if (IBAN_LENGTH[iban.slice(0, 2)] !== iban.length) return false; // unknown country or wrong length
    if (iban.startsWith('ES') && !/^ES\d{22}$/.test(iban)) return false;
    if (['00', '01', '99'].includes(iban.slice(2, 4))) return false; // check digits only run from 02 to 98
    const moved = iban.slice(4) + iban.slice(0, 4);
    let rem = 0;
    for (const ch of moved) {
      const v = /[A-Z]/.test(ch) ? String(ch.charCodeAt(0) - 55) : ch;
      for (const digit of v) rem = (rem * 10 + Number(digit)) % 97;
    }
    return rem === 1;
  }

  const parseDate = (s) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s ?? ''));
    if (!m) return null;
    const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
    d.setUTCFullYear(+m[1]);
    return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3] ? d : null;
  };
  const blank = (v) => v === undefined || v === null || String(v).trim() === '';

  // ctx: { today: 'YYYY-MM-DD', suppliers: [{taxId, name}], others: [invoice...], minConfidence }
  function checkInvoice(inv, ctx = {}) {
    inv = inv || {}; ctx = ctx || {};
    const issues = [];
    const add = (field, level, message) => issues.push({ field, level, message });
    const min = ctx.minConfidence ?? 0.85;

    for (const f of ['supplierName', 'supplierTaxId', 'invoiceNumber', 'issueDate', 'total']) {
      if (blank(inv[f])) add(f, 'error', 'Missing value');
    }
    for (const f of ['base', 'vatRate', 'vat', 'total']) {
      if (!blank(inv[f]) && !isNumber(inv[f])) add(f, 'error', 'Not a number');
    }
    const num = (f) => (!blank(inv[f]) && isNumber(inv[f]) ? Number(inv[f]) : null);
    const base = num('base'), vatRate = num('vatRate'), vat = num('vat'), total = num('total');

    if (!blank(inv.supplierTaxId) && !validSpanishTaxId(inv.supplierTaxId)) {
      add('supplierTaxId', 'error', 'Tax ID fails its check digit: one character was probably misread');
    } else if (!blank(inv.supplierTaxId)) {
      const known = (ctx.suppliers || []).find((s) => s && normId(s.taxId) === normId(inv.supplierTaxId));
      if (!known) add('supplierTaxId', 'warn', 'Supplier is not in your supplier list');
      else if (!blank(inv.supplierName) && known.name && String(known.name).trim().toLowerCase() !== String(inv.supplierName).trim().toLowerCase())
        add('supplierName', 'warn', 'Name differs from your supplier list: "' + known.name + '"');
    }
    if (!blank(inv.iban) && !validIban(inv.iban)) add('iban', 'error', 'IBAN fails its checksum');

    const issue = parseDate(inv.issueDate), due = parseDate(inv.dueDate), today = parseDate(ctx.today);
    if (!blank(inv.issueDate) && !issue) add('issueDate', 'error', 'Not a real date');
    if (issue && today && issue > today) add('issueDate', 'error', 'Issue date is in the future');
    if (!blank(inv.dueDate) && !due) add('dueDate', 'error', 'Not a real date');
    if (issue && due && due < issue) add('dueDate', 'error', 'Due date is before the issue date');

    const lines = Array.isArray(inv.lines) ? inv.lines : [];
    const lineOk = (l) => l && isNumber(l.qty) && isNumber(l.unitPrice) && isNumber(l.amount);
    lines.forEach((l, i) => {
      if (!lineOk(l)) add('lines.' + i, 'error', 'Line ' + (i + 1) + ': not a number');
      else if (!near(l.qty * l.unitPrice, l.amount)) add('lines.' + i, 'error',
        'Line ' + (i + 1) + ': ' + l.qty + ' x ' + l.unitPrice + ' is ' + round2(l.qty * l.unitPrice).toFixed(2) + ', not ' + Number(l.amount).toFixed(2));
    });
    if (lines.length && base !== null) {
      const sum = round2(lines.filter(lineOk).reduce((a, l) => a + Number(l.amount), 0));
      if (!near(sum, base)) add('base', 'error', 'Lines add up to ' + sum.toFixed(2) + ', not ' + base.toFixed(2));
    }
    if (base !== null && vatRate !== null && vat !== null) {
      const expected = round2(base * vatRate / 100);
      if (!near(expected, vat, 0.01)) add('vat', 'error', vatRate + '% of ' + base.toFixed(2) + ' is ' + expected.toFixed(2) + ', not ' + vat.toFixed(2));
    }
    if (vatRate !== null && ![0, 4, 10, 21].includes(vatRate)) add('vatRate', 'warn', 'Unusual VAT rate for Spain');
    // Without a VAT amount, the total is still checked against the VAT the rate implies.
    const vatFor = vat !== null ? vat : (base !== null && vatRate !== null ? round2(base * vatRate / 100) : null);
    if (base !== null && vatFor !== null && total !== null && !near(base + vatFor, total))
      add('total', 'error', 'Base + VAT is ' + round2(base + vatFor).toFixed(2) + ', not ' + total.toFixed(2));

    if (!blank(inv.invoiceNumber) && !blank(inv.supplierTaxId)) {
      const dup = (ctx.others || []).find((o) => o && o !== inv && (o.id == null || o.id !== inv.id) &&
        normId(o.supplierTaxId) === normId(inv.supplierTaxId) && normNumber(o.invoiceNumber) === normNumber(inv.invoiceNumber));
      if (dup) add('invoiceNumber', 'error', 'Duplicate: same supplier and number as ' + (dup.source || 'another document in this batch'));
    }

    for (const [field, raw] of Object.entries(inv.confidence || {})) {
      if (typeof raw !== 'number' || !Number.isFinite(raw)) continue;
      const c = raw > 1 ? raw / 100 : raw; // 72 means 72%
      if (c < min && !issues.some((x) => x.field === field && x.level === 'error')) add(field, 'warn', 'The reader was unsure about this value (' + Math.round(c * 100) + '%)');
    }
    return issues;
  }

  const api = { validSpanishTaxId, validIban, checkInvoice, round2, norm, normId };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.ReviewChecks = api;
})(typeof window !== 'undefined' ? window : globalThis);

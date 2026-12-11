// Field extraction from a read document. No network calls and no model: fixed rules only.
// Input:  { lines: [{ text, page, x0, y0, x1, y1, conf, tokens: [{ text, x0, y0, x1, y1, conf }] }] }
//         Coordinates are page units with the origin at the top left. conf is 0..1 (1 for a PDF text layer).
// Output: { invoice, sources, notes }
//         invoice uses the same shape as review-desk; sources maps a field to the box it was read from.
(function (root) {
  'use strict';

  const TAX_ID = /(?:\bES[-\s]?)?\b([A-HJ-NP-SUVW][-.\s]?\d{7}[-.\s]?[0-9A-J]|\d{8}[-\s]?[A-Z]|[XYZ][-\s]?\d{7}[-\s]?[A-Z])\b/g;
  const IBAN = /\b([A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]{4}){2,7}(?:[ ]?[A-Z0-9]{1,4})?)\b/;
  const AMOUNT = /-?(?:\d{1,3}(?:[.,]\d{3})+|\d+)(?:[.,]\d{1,2})?/g;
  const CUSTOMER_LABEL = /\b(cliente|facturar a|facturado a|destinatario|datos del cliente|bill(?:ed)? to|customer|sold to|ship to|enviar a)\b/i;
  const COMPANY = /\b(S\.?\s?L\.?(?:\s?U\.?)?|S\.?\s?A\.?(?:\s?U\.?)?|S\.?\s?C\.?\s?P\.?|S\.?\s?COOP\.?|GmbH|Ltd\.?|Limited|LLC|Inc\.?|S\.?A\.?S\.?|B\.?V\.?|SRL|S\.?R\.?L\.?)\s*$/i;
  const MONTHS = {
    ene: 1, enero: 1, jan: 1, january: 1, feb: 2, febrero: 2, february: 2, mar: 3, marzo: 3, march: 3,
    abr: 4, abril: 4, apr: 4, april: 4, may: 5, mayo: 5, jun: 6, junio: 6, june: 6, jul: 7, julio: 7, july: 7,
    ago: 8, agosto: 8, aug: 8, august: 8, sep: 9, sept: 9, septiembre: 9, setiembre: 9, september: 9,
    oct: 10, octubre: 10, october: 10, nov: 11, noviembre: 11, november: 11, dic: 12, diciembre: 12, dec: 12, december: 12
  };

  const round2 = (n) => Math.sign(n) * Math.round((Math.abs(n) + Number.EPSILON) * 100) / 100;
  const pad = (n) => String(n).padStart(2, '0');
  const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
  const fold = (s) => clean(s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

  // "1.234,56" and "1,234.56" and "1234,5" all become a number. The last separator
  // followed by one or two digits is the decimal mark; every other separator groups thousands.
  function parseAmount(raw) {
    let s = String(raw ?? '').replace(/[^\d.,-]/g, '');
    if (!/\d/.test(s)) return null;
    const neg = s.startsWith('-'); s = s.replace(/-/g, '');
    const m = /[.,](\d{1,2})$/.exec(s);
    let n;
    if (m) n = Number(s.slice(0, m.index).replace(/[.,]/g, '') + '.' + m[1]);
    else n = Number(s.replace(/[.,]/g, ''));
    if (!Number.isFinite(n)) return null;
    return neg ? -n : n;
  }

  function parseDate(raw) {
    const s = fold(raw);
    let m = /\b(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})\b/.exec(s);
    if (m) return iso(+m[1], +m[2], +m[3]);
    m = /\b(\d{1,2})[-/.](\d{1,2})[-/.](\d{4}|\d{2})\b/.exec(s);
    if (m) return iso(m[3].length === 2 ? 2000 + +m[3] : +m[3], +m[2], +m[1]);
    m = /\b(\d{1,2})\s*(?:de\s+)?([a-z]{3,10})\.?\s*(?:de\s+|del\s+|,\s*)?(\d{4})\b/.exec(s);
    if (m && MONTHS[m[2]]) return iso(+m[3], MONTHS[m[2]], +m[1]);
    m = /\b([a-z]{3,10})\.?\s+(\d{1,2}),?\s+(\d{4})\b/.exec(s);
    if (m && MONTHS[m[1]]) return iso(+m[3], MONTHS[m[1]], +m[2]);
    return null;
  }
  function iso(y, mo, d) {
    const dt = new Date(Date.UTC(y, mo - 1, d));
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
    return y + '-' + pad(mo) + '-' + pad(d);
  }

  const boxOf = (l) => ({ page: l.page, x0: l.x0, y0: l.y0, x1: l.x1, y1: l.y1 });
  // Box of the tokens that cover a character range of the line text.
  function boxOfRange(line, start, end) {
    const toks = line.tokens || [];
    let pos = 0; const hit = [];
    for (const t of toks) {
      const at = line.text.indexOf(t.text, pos);
      if (at < 0) continue;
      const a = at, b = at + t.text.length; pos = b;
      if (b > start && a < end) hit.push(t);
    }
    if (!hit.length) return boxOf(line);
    return { page: line.page, x0: Math.min(...hit.map((t) => t.x0)), y0: Math.min(...hit.map((t) => t.y0)), x1: Math.max(...hit.map((t) => t.x1)), y1: Math.max(...hit.map((t) => t.y1)),
      conf: hit.reduce((a, t) => a + (t.conf ?? 1), 0) / hit.length };
  }

  function extract(doc) {
    const lines = (doc && doc.lines || []).filter((l) => clean(l.text)).map((l) => ({ ...l, text: clean(l.text) }));
    const invoice = { supplierName: '', supplierTaxId: '', invoiceNumber: '', issueDate: '', dueDate: '', iban: '', currency: '', lines: [], base: null, vatRate: null, vat: null, total: null, confidence: {} };
    const sources = {}; const notes = [];
    const pageWidth = (doc.pages && doc.pages[0] && doc.pages[0].width) || Math.max(1, ...lines.map((l) => l.x1));
    // Cells: a line split where there is a wide horizontal gap, so two columns side by side are read apart.
    const cells = [];
    lines.forEach((l) => {
      const toks = l.tokens && l.tokens.length ? l.tokens : [{ text: l.text, x0: l.x0, y0: l.y0, x1: l.x1, y1: l.y1, conf: l.conf }];
      let cur = [toks[0]];
      const flush = () => cells.push({ page: l.page, text: cur.map((t) => t.text).join(' '), x0: cur[0].x0, y0: Math.min(...cur.map((t) => t.y0)), x1: cur[cur.length - 1].x1, y1: Math.max(...cur.map((t) => t.y1)), conf: cur.reduce((a, t) => a + (t.conf ?? 1), 0) / cur.length });
      for (let i = 1; i < toks.length; i++) {
        const gap = toks[i].x0 - toks[i - 1].x1, h = Math.max(6, toks[i].y1 - toks[i].y0);
        if (gap > Math.max(pageWidth * 0.045, h * 2.2)) { flush(); cur = [toks[i]]; } else cur.push(toks[i]);
      }
      flush();
    });
    const put = (field, value, conf, box, how) => {
      const read = box && typeof box.conf === 'number' ? box.conf : 1;
      invoice[field] = value; invoice.confidence[field] = Math.round(Math.max(0.05, Math.min(1, conf * read)) * 100) / 100;
      sources[field] = { box, how };
    };

    // Columns that belong to the customer: anything below a "Cliente" / "Bill to" label and to its right edge.
    const customerZones = [];
    lines.forEach((l) => {
      const m = CUSTOMER_LABEL.exec(l.text);
      if (!m) return;
      const b = boxOfRange(l, m.index, m.index + m[0].length);
      const h = Math.max(8, l.y1 - l.y0);
      customerZones.push({ page: l.page, x0: b.x0 - 6, x1: b.x0 + pageWidth * 0.42, y0: b.y0 - 2, y1: b.y1 + h * 9 });
    });
    const inCustomerZone = (box) => customerZones.some((z) => z.page === box.page && box.x0 >= z.x0 && box.x0 < z.x1 && box.y0 >= z.y0 && box.y0 <= z.y1);

    // Tax IDs
    const ids = [];
    lines.forEach((l, i) => {
      TAX_ID.lastIndex = 0; let m;
      while ((m = TAX_ID.exec(l.text))) {
        const value = m[1].replace(/[-.\s]/g, '').toUpperCase();
        const box = boxOfRange(l, m.index, m.index + m[0].length);
        ids.push({ value, box, line: i, labelled: /\b(c\.?i\.?f|n\.?i\.?f|vat|tax id|nif-iva)\b/i.test(l.text), customer: inCustomerZone(box) });
      }
    });
    const supplierId = ids.find((x) => !x.customer) || null;
    if (supplierId) {
      put('supplierTaxId', supplierId.value, supplierId.labelled ? 0.97 : 0.8, supplierId.box, supplierId.labelled ? 'labelled tax ID outside the customer block' : 'first tax ID outside the customer block');
    } else if (ids.length) {
      put('supplierTaxId', ids[0].value, 0.45, ids[0].box, 'only tax ID found, and it sits in the customer block');
      notes.push('Only one tax ID was found and it looks like the customer\'s.');
    }

    // Supplier name: a company name outside the customer block, closest above the supplier tax ID, else the first one.
    const names = cells.map((l, i) => ({ l, i })).filter(({ l }) => COMPANY.test(l.text.replace(/[,;]$/, '')) && l.text.length < 70 && !inCustomerZone(boxOf(l)) && !CUSTOMER_LABEL.test(l.text));
    if (names.length) {
      let pick = names[0];
      if (supplierId) {
        const above = names.filter((n) => n.l.page === supplierId.box.page && n.l.y0 <= supplierId.box.y0 + 2);
        if (above.length) pick = above[above.length - 1];
      }
      put('supplierName', pick.l.text.replace(/[,;]$/, ''), 0.9, { ...boxOf(pick.l), conf: pick.l.conf }, 'company name near the supplier tax ID');
    } else if (lines.length) {
      const first = cells.find((l) => /[a-z]{3}/i.test(l.text) && !/factura|invoice/i.test(l.text) && !inCustomerZone(boxOf(l)));
      if (first) put('supplierName', first.text, 0.5, { ...boxOf(first), conf: first.conf }, 'no company suffix found, first text line used');
    }

    // Labelled value: same line after the label, else the line directly below in the same column.
    const labelled = (labelRe, valueRe, opts = {}) => {
      for (let i = 0; i < lines.length; i++) {
        const l = lines[i];
        const m = labelRe.exec(l.text);
        if (!m || (opts.skip && opts.skip.test(l.text))) continue;
        const rest = l.text.slice(m.index + m[0].length);
        const v = valueRe.exec(rest);
        if (v) {
          const start = m.index + m[0].length + v.index;
          return { text: v[1] ?? v[0], box: boxOfRange(l, start, start + v[0].length), where: 'same line as its label' };
        }
        const lb = boxOfRange(l, m.index, m.index + m[0].length);
        const below = lines.slice(i + 1, i + 4).find((n) => n.page === l.page && n.x0 < lb.x1 + 40 && n.x1 > lb.x0 - 40 && valueRe.test(n.text));
        if (below) { const v2 = valueRe.exec(below.text); return { text: v2[1] ?? v2[0], box: boxOfRange(below, v2.index, v2.index + v2[0].length), where: 'line below its label' }; }
      }
      return null;
    };

    // Invoice number
    const NUM_VALUE = /^\s*(?:n[ºo°.]{0,2}|num(?:ero)?\.?|number|no\.?|#)?\s*[:#]?\s*([A-Z0-9][A-Z0-9/\-.]{1,24})/i;
    let num = null;
    for (const l of lines) {
      const m = /\b(factura|invoice|fra\.?)\b(?!\s*(?:a|to|de venta|simplificada)\b)/i.exec(l.text) || /\bn[ºo°]\.?\s*(?:de\s+)?(?:factura|documento)\b/i.exec(l.text);
      if (!m) continue;
      const rest = l.text.slice(m.index + m[0].length);
      const v = NUM_VALUE.exec(rest);
      if (v && /\d/.test(v[1]) && !parseDate(v[1])) { const start = m.index + m[0].length + rest.indexOf(v[1]); num = { text: v[1].replace(/[.\-/]$/, ''), box: boxOfRange(l, start, start + v[1].length), where: 'same line as its label' }; break; }
    }
    if (!num) num = labelled(/\b(?:n[ºo°]\.?\s*(?:de\s+)?(?:factura|documento)|invoice\s*(?:no|number|#)|factura\s*n[ºo°]?|n[uú]mero)\b\.?:?/i, /([A-Z0-9][A-Z0-9/\-.]{1,24})/i);
    if (num && /\d/.test(num.text)) put('invoiceNumber', num.text, 0.95, num.box, 'value ' + num.where);

    // Dates
    const DATE_VALUE = /(\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}|\d{1,2}\s*(?:de\s+)?[a-zñáéíóú]{3,10}\.?\s*(?:de\s+|del\s+|,\s*)?\d{4}|[a-z]{3,10}\.?\s+\d{1,2},?\s+\d{4})/i;
    const due = labelled(/\b(vencimiento|vto\.?|fecha\s+de\s+pago|due(?:\s+date)?|payment\s+due)\b\.?:?/i, DATE_VALUE);
    if (due && parseDate(due.text)) put('dueDate', parseDate(due.text), 0.95, due.box, 'date ' + due.where);
    const issued = labelled(/\b(fecha(?!\s+(?:de\s+)?(?:vencimiento|vto|pago))(?:\s+de)?(?:\s+(?:emisi[oó]n|factura|expedici[oó]n))?|issue\s+date|invoice\s+date|(?<!due\s)date|dated|issued)\b\.?:?/i, DATE_VALUE);
    if (issued && parseDate(issued.text)) put('issueDate', parseDate(issued.text), 0.95, issued.box, 'date ' + issued.where);
    else {
      const any = lines.find((l) => DATE_VALUE.test(l.text) && parseDate(DATE_VALUE.exec(l.text)[1]) && !/vencimiento|vto|due/i.test(l.text));
      if (any) { const v = DATE_VALUE.exec(any.text); put('issueDate', parseDate(v[1]), 0.6, boxOfRange(any, v.index, v.index + v[0].length), 'first date in the document, no label'); }
    }

    // IBAN
    for (const l of lines) {
      const m = IBAN.exec(l.text.toUpperCase());
      if (!m) continue;
      const value = m[1].replace(/\s/g, '');
      if (value.length < 15) continue;
      put('iban', value, 0.95, boxOfRange(l, m.index, m.index + m[0].length), 'pattern of an IBAN'); break;
    }

    // Currency
    const all = lines.map((l) => l.text).join(' ');
    invoice.currency = /€|\bEUR\b/i.test(all) ? 'EUR' : /\$|\bUSD\b/.test(all) ? 'USD' : /£|\bGBP\b/.test(all) ? 'GBP' : '';

    // Totals block
    const lastAmount = (l) => {
      const body = l.text.replace(/\d{1,2}(?:[.,]\d{1,2})?\s*%/g, ' ');
      const found = [...body.matchAll(AMOUNT)].filter((m) => /\d/.test(m[0]));
      if (!found.length) return null;
      const m = found[found.length - 1];
      const at = l.text.lastIndexOf(m[0]);
      return { value: parseAmount(m[0]), box: boxOfRange(l, at, at + m[0].length) };
    };
    let totalsStart = lines.length;
    lines.forEach((l, i) => {
      const f = fold(l.text);
      if (/\b(base imponible|subtotal|sub-total|net amount|importe neto|total neto)\b/.test(f)) {
        const a = lastAmount(l); if (a && a.value !== null) { put('base', a.value, 0.95, a.box, 'amount on the "' + l.text.split(/\s{2,}|:/)[0].trim() + '" line'); totalsStart = Math.min(totalsStart, i); }
      } else if (/\b(i\.?v\.?a\.?|vat|igic)\b/.test(f) && !/\b(cif|nif|n\.i\.f|incluido|included)\b/.test(f)) {
        const r = /(\d{1,2}(?:[.,]\d{1,2})?)\s*%/.exec(l.text);
        const a = lastAmount(l);
        if (r && a && a.value !== null && invoice.vat === null) {
          put('vatRate', parseAmount(r[1]), 0.95, boxOfRange(l, r.index, r.index + r[0].length), 'percentage on the VAT line');
          put('vat', a.value, 0.95, a.box, 'amount on the VAT line'); totalsStart = Math.min(totalsStart, i);
        }
      } else if (/^(importe\s+)?total\b|\btotal\s+(factura|a pagar|eur|due|amount)\b|\bamount due\b|\btotal:/.test(f) && !/\b(base|neto|net|iva|vat|bultos|unidades)\b/.test(f)) {
        const a = lastAmount(l); if (a && a.value !== null) { put('total', a.value, 0.95, a.box, 'amount on the "Total" line'); totalsStart = Math.min(totalsStart, i); }
      }
    });

    // Line items: rows between the table header and the totals block that end in quantity, unit price and amount.
    const headerAt = lines.findIndex((l) => { const f = fold(l.text); return /\b(descripcion|concepto|description|articulo|item)\b/.test(f) && /\b(cantidad|cant|uds|unidades|qty|quantity|importe|amount|precio|price)\b/.test(f); });
    if (headerAt >= 0) {
      const head = fold(lines[headerAt].text);
      // Column order from the header: price before quantity is rare but real.
      const qtyFirst = !(head.search(/\b(precio|price|p\.?\s?unit)/) >= 0 && head.search(/\b(cantidad|cant|uds|unidades|qty|quantity)\b/) > head.search(/\b(precio|price|p\.?\s?unit)/));
      for (let i = headerAt + 1; i < Math.min(totalsStart, lines.length); i++) {
        const l = lines[i];
        const toks = l.text.split(' ');
        const nums = [];
        while (toks.length) {
          const last = toks[toks.length - 1];
          if (/^(€|\$|£|EUR|x|uds?\.?)$/i.test(last)) { toks.pop(); continue; }
          const bare = last.replace(/[€$£]|EUR/gi, '');
          if (/^-?[\d.,]+$/.test(bare) && /\d/.test(bare)) { nums.unshift(bare); toks.pop(); continue; }
          break;
        }
        if (nums.length > 3) toks.push(...nums.splice(0, nums.length - 3));
        if (nums.length < 3 || !toks.length) continue;
        const [a, b, c] = nums.slice(-3).map(parseAmount);
        if ([a, b, c].some((n) => n === null)) continue;
        const row = { description: toks.join(' '), qty: qtyFirst ? a : b, unitPrice: qtyFirst ? b : a, amount: c };
        invoice.lines.push(row);
        sources['lines.' + (invoice.lines.length - 1)] = { box: { ...boxOf(l), conf: l.conf }, how: 'table row ending in quantity, unit price and amount' };
      }
    }
    if (!invoice.lines.length) notes.push('No line items were recognised: the table header or the row layout did not match.');

    // What the rules could not find stays empty, with zero confidence, so it is reviewed.
    for (const f of ['supplierName', 'supplierTaxId', 'invoiceNumber', 'issueDate', 'total']) {
      if (invoice[f] === '' || invoice[f] === null) { invoice.confidence[f] = 0; notes.push('Not found: ' + f + '.'); }
    }
    if (invoice.lines.length && (doc.method === 'ocr')) {
      const worst = Math.min(...invoice.lines.map((_, i) => (sources['lines.' + i].box.conf ?? 1)));
      invoice.confidence.lines = Math.round(worst * 100) / 100;
    }
    return { invoice, sources, notes };
  }

  // Group positioned words into text lines (used for the PDF text layer and for OCR words).
  // A scan is rarely straight: with opts.deskew the tilt that packs the words into the fewest lines is used,
  // so a table row stays one line even when its right end sits a few pixels higher than its left end.
  function toLines(words, page, opts = {}) {
    const ws = words.filter((w) => clean(w.text)).map((w) => ({ ...w, text: clean(w.text) }));
    const group = (slope) => {
      const out = [];
      const sorted = ws.map((w) => ({ w, mid: (w.y0 + w.y1) / 2 - slope * (w.x0 + w.x1) / 2, h: w.y1 - w.y0 })).sort((a, b) => a.mid - b.mid || a.w.x0 - b.w.x0);
      for (const { w, mid, h } of sorted) {
        const line = out.find((l) => Math.abs(l.mid - mid) <= Math.max(2.5, Math.min(h, l.h) * 0.45));
        if (line) { line.tokens.push(w); line.mid = (line.mid * (line.tokens.length - 1) + mid) / line.tokens.length; line.h = Math.max(line.h, h); }
        else out.push({ mid, h, tokens: [w] });
      }
      return out;
    };
    let best = group(0);
    if (opts.deskew && ws.length > 10) {
      for (let k = 1; k <= 30; k++) for (const slope of [k / 1000, -k / 1000]) {
        const g = group(slope);
        if (g.length < best.length) best = g;
      }
    }
    return best.sort((a, b) => a.mid - b.mid).map((l) => {
      const t = l.tokens.sort((a, b) => a.x0 - b.x0);
      return { page, text: t.map((x) => x.text).join(' '), tokens: t, x0: Math.min(...t.map((x) => x.x0)), y0: Math.min(...t.map((x) => x.y0)), x1: Math.max(...t.map((x) => x.x1)), y1: Math.max(...t.map((x) => x.y1)),
        conf: t.reduce((a, x) => a + (x.conf ?? 1), 0) / t.length };
    });
  }
  const api = { extract, toLines, parseAmount, parseDate, round2 };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.InvoiceReader = api;
})(typeof window !== 'undefined' ? window : globalThis);

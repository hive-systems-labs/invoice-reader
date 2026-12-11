# invoice-reader

Reads an invoice PDF or a scanned page, extracts the fields accounting needs, and checks every value before anyone trusts it.

**Live demo:** https://hive-systems-labs.github.io/invoice-reader/

![invoice-reader screenshot](docs/screenshot.png)

Drop a PDF, a PNG or a JPG. A digital PDF is read from its text layer. A scan or a photo has no text, so it goes through OCR. The supplier, tax ID, invoice number, dates, IBAN, lines and totals are extracted, each with the place on the page where it was read, and then checked: a value that fails a check stops the document and sends it to a person.

## Try it

Open the live demo. It loads three synthetic invoices:

| Sample | What it shows |
|---|---|
| Digital PDF | Read from the text layer in about a second. Every check passes. |
| Digital PDF, other layout | A different layout, with the customer block on the left and dates written in words. The supplier's total does not match base plus VAT, and the document is stopped. |
| Scanned page | An image with no text, slightly tilted and stamped. Read with OCR, including the line items. |

Then drop one of your own. The file is read in your browser and is not uploaded anywhere. Point at a row to see where that value was found on the page.

## How it works

| Step | File | What it does |
|---|---|---|
| Read | `index.html` | [PDF.js](https://mozilla.github.io/pdf.js/) for the text layer, [Tesseract.js](https://github.com/naptha/tesseract.js) (Spanish and English) when there is none. Words keep their position and, for OCR, their confidence. |
| Extract | `extract.js` | Fixed rules, no model. Groups words into lines (correcting the tilt of a scan), tells the supplier from the customer, and finds labelled values, the totals block and the table rows. |
| Check | `checks.js` | The same rules as [review-desk](https://github.com/hive-systems-labs/review-desk): tax ID check digit, IBAN checksum, dates, line arithmetic, base plus VAT against the total, supplier list, reader confidence. |

`extract.js` and `checks.js` have no dependencies and work in a browser or in Node:

```js
const { extract } = require('./extract.js');
const { checkInvoice } = require('./checks.js');

const { invoice, sources, notes } = extract({ lines }); // lines: [{ text, page, x0, y0, x1, y1, conf, tokens }]
const issues = checkInvoice(invoice, { today: '2026-12-11', suppliers });
```

The invoice has the same shape review-desk works with, so the output of one is the input of the other.

## What this is not

The extraction step in this demo uses fixed rules, not a language model. Rules read the layouts they were written for (Spanish and English labels, one table of lines, one VAT rate) and return an empty field when they do not recognise something. That is on purpose: an empty field is reviewed, a guessed one is not. In a production system the extraction is done by a language model, so a new supplier layout does not need new rules, and rules like these stay as an independent check on what the model returns.

Other limits of the demo: only the first page is read, handwriting is not supported, and OCR on a phone photo taken at an angle will be worse than on a flat scan. The OCR engine and its language data are downloaded from a public CDN the first time a scan is read (about 20 seconds); your document is not sent anywhere.

The sample documents are invented: the companies, tax IDs and bank accounts are not real, and the IDs are only arithmetically valid. The sources of the samples are in `samples/src/`.

## Need this on your own documents?

This repository is a demo with synthetic data. Hive Systems Labs builds the production version: reading your suppliers' real layouts, connected to your ERP, with your rules and your review steps. [Get in touch](https://hivesystemslabs.com/#contacto) or write to hello@hivesystemslabs.com.

## License

MIT. Built at [Hive Systems Labs](https://github.com/hive-systems-labs).

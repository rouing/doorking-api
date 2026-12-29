/**
 * @module src/resident-pdf
 *
 * Fills DoorKing's official 1-page `docs/ResidentInstructions.pdf` form with a resident's details (admin phone,
 * touch-tone grant-access digit, 4-digit entry code, resident name, and directory code) for download and printing.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  PDFDocument,
  StandardFonts,
  rgb,
  type PDFFont,
  type PDFPage,
  type RGB,
} from '@cantoo/pdf-lib';
import { fmtPhone } from './shared.ts';
import { toText } from './text.ts';

const RESIDENT_INSTRUCTIONS_TEMPLATE = path.join(
  import.meta.dirname,
  '..',
  'docs',
  'ResidentInstructions.pdf',
);

interface ResidentPdfFields {
  /** Resident name (optional, stamped in top-right summary box). */
  residentName?: string;
  /** Resident directory code (optional, stamped in top-right summary box). */
  directoryCode?: string;
  /** Building manager / HOA contact phone number stamped on the `Phone #` line. */
  adminPhone?: string;
  /** Touch-Tone digit to grant access (usually `9`, stamped on `press _____`). */
  grantAccessDigit?: string;
  /** 4-digit keypad entry code stamped inside the four square Entry Code boxes. */
  entryCode?: string;
}

/**
 * Generates a filled copy of `docs/ResidentInstructions.pdf` with the supplied resident & gate details.
 *
 * Coordinates are calibrated against `docs/ResidentInstructions.pdf` (1834-066 Issued 3-19 Version L, 612 x 792 pt):
 * - Admin `Phone #` line: `x = 82.75..290.75` (center `186.75`), `y = 618.26`
 * - Touch-Tone `press _____` blank: `x = 214.96..239.96` (center `227.46`), baseline `y = 405.07`
 * - Four 19x19 pt `Entry Code` boxes: centers `x = 481.06, 503.56, 526.06, 548.56`, `y = 106.29..125.29`
 * - Top-right open whitespace (opposite `Phone #`, above `Guest Communication`): `x = 322..558`, `y = 604..640`
 *
 * @param fields - Resident and gate values to stamp onto the form.
 * @param [templatePath] - Path to the blank PDF template (defaults to `docs/ResidentInstructions.pdf`).
 * @returns Promise resolving to the filled PDF bytes.
 */
/** Sanitizes text to printable WinAnsi-safe ASCII so pdf-lib standard Helvetica never throws on Unicode. */
const toPdfAscii = (raw: unknown, maxLen: number): string =>
  toText(raw)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\x20-\x7e]/g, '')
    .trim()
    .slice(0, maxLen);

interface PdfFonts {
  font: PDFFont;
  bold: PDFFont;
  ink: RGB;
}

function drawAdminPhone(page: PDFPage, rawPhone: unknown, { bold, ink }: PdfFonts): void {
  const cleaned = toPdfAscii(rawPhone, 28);
  if (!cleaned) return;
  const digits = cleaned.replace(/\D/g, '');
  const display = digits.length === 10 || digits.length === 7 ? fmtPhone(digits) : cleaned;
  const size = 12;
  const width = bold.widthOfTextAtSize(display, size);
  page.drawText(display, { x: 186.75 - width / 2, y: 622, size, font: bold, color: ink });
}

function drawResidentSummaryBox(
  page: PDFPage,
  rawName: unknown,
  rawDirCode: unknown,
  { font, bold, ink }: PdfFonts,
): void {
  const name = toPdfAscii(rawName, 30);
  const dirCode = toPdfAscii(rawDirCode, 8);
  if (!name && !dirCode) return;
  const [boxX, boxY, boxW, boxH] = [324, 605, 234, 34];
  const muted = rgb(0.35, 0.38, 0.45);
  page.drawRectangle({
    x: boxX,
    y: boxY,
    width: boxW,
    height: boxH,
    color: rgb(0.965, 0.975, 0.995),
    borderColor: rgb(0.75, 0.8, 0.88),
    borderWidth: 0.75,
  });
  if (name && dirCode) {
    page.drawText('Resident:', { x: boxX + 8, y: boxY + 21, size: 8.5, font, color: muted });
    page.drawText(name, { x: boxX + 52, y: boxY + 21, size: 9.5, font: bold, color: ink });
    page.drawText('Directory Code:', { x: boxX + 8, y: boxY + 7, size: 8.5, font, color: muted });
    page.drawText(dirCode, { x: boxX + 76, y: boxY + 7, size: 10, font: bold, color: ink });
    return;
  }
  if (dirCode) {
    page.drawText('Directory Code:', { x: boxX + 8, y: boxY + 13, size: 9, font, color: muted });
    page.drawText(dirCode, { x: boxX + 80, y: boxY + 13, size: 11, font: bold, color: ink });
    return;
  }
  page.drawText('Resident:', { x: boxX + 8, y: boxY + 13, size: 9, font, color: muted });
  page.drawText(name, { x: boxX + 54, y: boxY + 13, size: 10.5, font: bold, color: ink });
}

function drawGrantAccessDigit(page: PDFPage, rawDigit: unknown, { bold, ink }: PdfFonts): void {
  const grantDigit = toPdfAscii(rawDigit, 4);
  if (!grantDigit) return;
  const size = 10.5;
  const width = bold.widthOfTextAtSize(grantDigit, size);
  page.drawText(grantDigit, { x: 227.46 - width / 2, y: 406.5, size, font: bold, color: ink });
}

function drawEntryCodeBoxes(page: PDFPage, rawEntryCode: unknown, { bold, ink }: PdfFonts): void {
  const entryDigits = toText(rawEntryCode).replace(/\D/g, '').slice(0, 4);
  if (!entryDigits) return;
  const padded = entryDigits.padStart(4, '0');
  const size = 13;
  for (let i = 0; i < 4; i++) {
    const ch = padded[i] ?? '0';
    const width = bold.widthOfTextAtSize(ch, size);
    page.drawText(ch, { x: 481.06 + i * 22.5 - width / 2, y: 111.2, size, font: bold, color: ink });
  }
}

const templateCache = new Map<string, Promise<Buffer>>();

function readTemplateCached(templatePath: string): Promise<Buffer> {
  let cached = templateCache.get(templatePath);
  if (!cached) {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- callers pass the static template constant or a server-configured template path
    cached = fs.promises.readFile(templatePath).catch((err) => {
      templateCache.delete(templatePath);
      throw err;
    });
    templateCache.set(templatePath, cached);
  }
  return cached;
}

export async function fillResidentInstructionsPdf(
  fields: ResidentPdfFields,
  templatePath = RESIDENT_INSTRUCTIONS_TEMPLATE,
): Promise<Uint8Array> {
  const doc = await PDFDocument.load(await readTemplateCached(templatePath));
  const page = doc.getPages()[0];
  if (!page) throw new Error('Resident instructions PDF template has no pages');
  const fonts: PdfFonts = {
    font: await doc.embedFont(StandardFonts.Helvetica),
    bold: await doc.embedFont(StandardFonts.HelveticaBold),
    ink: rgb(0.06, 0.1, 0.22),
  };
  drawAdminPhone(page, fields.adminPhone, fonts);
  drawResidentSummaryBox(page, fields.residentName, fields.directoryCode, fonts);
  drawGrantAccessDigit(page, fields.grantAccessDigit, fonts);
  drawEntryCodeBoxes(page, fields.entryCode, fonts);
  return doc.save();
}

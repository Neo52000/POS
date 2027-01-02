import type { ReportPayload } from '@pos/core';
import { formatDateTime } from '@/lib/format';

/**
 * Rapports X / Z en PDF, produits dans le navigateur sans bibliothèque : texte à chasse fixe
 * (Courier, présent dans tout lecteur PDF), mêmes lignes que l'aperçu papier (`ReportPreview`).
 */

/** Largeur utile en caractères : lisible en A4, proche d'un ticket. */
const COLS = 64;
const FONT_SIZE = 10;
/** Courier : chaque caractère fait 0,6 fois le corps. */
const CHAR_WIDTH = FONT_SIZE * 0.6;
const LINE_HEIGHT = 12.5;
const PAGE = { width: 595, height: 842 };
const MARGIN_TOP = 48;
const LINES_PER_PAGE = Math.floor((PAGE.height - 2 * MARGIN_TOP) / LINE_HEIGHT);

export interface PdfLine {
  text: string;
  bold?: boolean;
}

/** Codes WinAnsi hors Latin-1 utiles en français. */
const WIN_ANSI: Record<string, number> = {
  '€': 0x80,
  '…': 0x85,
  Œ: 0x8c,
  '‘': 0x91,
  '’': 0x92,
  '“': 0x93,
  '”': 0x94,
  '•': 0x95,
  '–': 0x96,
  '—': 0x97,
  œ: 0x9c,
  Ÿ: 0x9f,
};

/** Un caractère affiché = un caractère WinAnsi : l'alignement se calcule sur ce texte. */
function toPrintable(text: string): string {
  const plain = text
    .normalize('NFC')
    .replace(/→/g, '->')
    .replace(/−/g, '-')
    .replace(/[\s\u00a0\u2007\u2009\u202f]/g, ' ');
  return [...plain]
    .map((c) => {
      const code = c.codePointAt(0) ?? 0;
      return (code >= 0x20 && code <= 0x7e) || (code >= 0xa1 && code <= 0xff) || WIN_ANSI[c]
        ? c
        : '?';
    })
    .join('');
}

/** Coupe aux espaces ; un mot plus long que la ligne est coupé, jamais tronqué. */
function wrap(text: string, width: number): string[] {
  const out: string[] = [];
  let line = '';
  for (let word of text.split(' ').filter(Boolean)) {
    if (line && line.length + 1 + word.length <= width) {
      line += ` ${word}`;
      continue;
    }
    if (line) out.push(line);
    while (word.length > width) {
      out.push(word.slice(0, width));
      word = word.slice(width);
    }
    line = word;
  }
  if (line || out.length === 0) out.push(line);
  return out;
}

const center = (text: string): string[] =>
  wrap(toPrintable(text), COLS).map((l) => ' '.repeat(Math.floor((COLS - l.length) / 2)) + l);

/** Libellé à gauche, valeur à droite ; la valeur passe à la ligne si elle ne tient pas. */
function row(label: string, value: string | undefined): string[] {
  const left = wrap(toPrintable(label), COLS);
  if (value === undefined) return left;
  const right = toPrintable(value).trim();
  const last = left[left.length - 1] ?? '';
  if (last.length + 1 + right.length <= COLS) {
    return [...left.slice(0, -1), last + right.padStart(COLS - last.length)];
  }
  return [...left, ...wrap(right, COLS).map((l) => l.padStart(COLS))];
}

/** Lignes d'un rapport, dans l'ordre de l'aperçu papier. */
export function reportLines(report: ReportPayload): PdfLine[] {
  const lines: PdfLine[] = [];
  const push = (texts: string[], bold = false): void => {
    for (const text of texts) lines.push({ text, bold });
  };
  const rule = (): void => push(['-'.repeat(COLS)]);

  push(center(report.header.company_name), true);
  for (const l of report.header.address_lines) push(center(l));
  if (report.header.siret) push(center(`SIRET ${report.header.siret}`));
  rule();
  push(center(report.title), true);
  rule();
  if (report.subtitle) push(center(report.subtitle));
  if (report.training) push(center('*** FORMATION — sans valeur ***'), true);
  if (report.duplicate) push(center('*** DUPLICATA ***'), true);
  push(['']);
  for (const section of report.sections) {
    if (section.title) push(row(section.title.toUpperCase(), undefined), true);
    for (const r of section.rows) push(row(r.label, r.value), r.bold);
    rule();
  }
  for (const l of report.footer) push(center(l));
  push(center(`Édité le ${formatDateTime(report.printed_at)}`));
  push(center(`${report.software} v${report.app_version}`));
  return lines;
}

/** Chaîne PDF en ASCII : les caractères accentués passent en octal. */
function pdfString(text: string): string {
  return `(${[...text]
    .map((c) => {
      if (c === '(' || c === ')' || c === '\\') return `\\${c}`;
      const code = WIN_ANSI[c] ?? c.charCodeAt(0);
      return code > 0x7e ? `\\${code.toString(8).padStart(3, '0')}` : c;
    })
    .join('')})`;
}

/** Métadonnée PDF en UTF-16 (titre affiché par le lecteur). */
function pdfUnicode(text: string): string {
  let hex = 'FEFF';
  for (let i = 0; i < text.length; i += 1)
    hex += text.charCodeAt(i).toString(16).padStart(4, '0').toUpperCase();
  return `<${hex}>`;
}

/** PDF A4 : chaque rapport commence sur une nouvelle page. */
export function reportsToPdf(reports: readonly ReportPayload[], title: string): Uint8Array {
  const pages: PdfLine[][] = [];
  for (const report of reports) {
    const lines = reportLines(report);
    for (let i = 0; i < lines.length; i += LINES_PER_PAGE)
      pages.push(lines.slice(i, i + LINES_PER_PAGE));
  }
  if (pages.length === 0) throw new Error('Aucun rapport à exporter');

  const x = ((PAGE.width - COLS * CHAR_WIDTH) / 2).toFixed(1);
  const font = (name: string) =>
    `<< /Type /Font /Subtype /Type1 /BaseFont /${name} /Encoding /WinAnsiEncoding >>`;
  const pageId = (i: number): number => 6 + i * 2;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R /Lang (fr-FR) >>',
    `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${pageId(i)} 0 R`).join(' ')}] >>`,
    font('Courier'),
    font('Courier-Bold'),
    `<< /Title ${pdfUnicode(title)} >>`,
  ];
  pages.forEach((lines, i) => {
    const body = lines
      .map((l) => `/${l.bold ? 'F2' : 'F1'} ${FONT_SIZE} Tf ${pdfString(l.text)} Tj T*`)
      .join('\n');
    const pageNumber =
      pages.length > 1
        ? `\nBT /F1 8 Tf ${x} 24 Td ${pdfString(`Page ${i + 1}/${pages.length}`)} Tj ET`
        : '';
    const stream = `BT ${LINE_HEIGHT} TL ${x} ${PAGE.height - MARGIN_TOP} Td\n${body}\nET${pageNumber}`;
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE.width} ${PAGE.height}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${pageId(i) + 1} 0 R >>`,
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    );
  });

  // Fichier entièrement ASCII : longueur de chaîne = position en octets.
  let out = '%PDF-1.4\n';
  const offsets = objects.map((body, i) => {
    const at = out.length;
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return at;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const at of offsets) out += `${String(at).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info 5 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}

import { describe, expect, it } from 'vitest';
import type { ReportPayload } from '@pos/core';
import { reportLines, reportsToPdf } from '@/lib/reportPdf';

const report = (over: Partial<ReportPayload> = {}): ReportPayload => ({
  version: 1,
  kind: 'Z1',
  title: 'CLÔTURE JOURNALIÈRE Z1 n°56',
  subtitle: '31/12/2026 09:00 → 31/12/2026 18:00',
  register_code: 'TEST-01',
  header: {
    company_name: 'Papeterie',
    address_lines: ['1 rue de l’Essai'],
    siret: '00000000000000',
  } as ReportPayload['header'],
  printed_at: '2027-01-02T10:00:00Z',
  sections: [
    { title: 'Règlements', rows: [{ label: 'Carte', value: '1\u202f234,50\u00a0€', bold: true }] },
  ],
  footer: ['Empreinte abc (16)'],
  duplicate: true,
  software: 'Ma Papeterie POS',
  app_version: '0.11.0',
  ...over,
});

const ascii = (pdf: Uint8Array): string => new TextDecoder().decode(pdf);

describe('reportLines', () => {
  it('reprend les mentions, sections et montants alignés à droite', () => {
    const lines = reportLines(report());
    const texts = lines.map((l) => l.text);
    expect(texts.some((t) => t.trim() === '*** DUPLICATA ***')).toBe(true);
    expect(texts.some((t) => t.includes('09:00 -> 31/12/2026'))).toBe(true);
    const card = lines.find((l) => l.text.startsWith('Carte'));
    expect(card?.bold).toBe(true);
    expect(card?.text).toHaveLength(64);
    expect(card?.text.endsWith('1 234,50 €')).toBe(true);
    expect(texts).toContain('RÈGLEMENTS');
  });

  it('passe à la ligne sans tronquer un montant ni dépasser la largeur', () => {
    const lines = reportLines(
      report({
        sections: [{ rows: [{ label: 'mot '.repeat(40), value: 'CB 12,00 € -> Chèque 12,00 €' }] }],
      }),
    );
    expect(lines.every((l) => l.text.length <= 64)).toBe(true);
    expect(lines.some((l) => l.text.endsWith('CB 12,00 € -> Chèque 12,00 €'))).toBe(true);
    expect(
      lines
        .map((l) => l.text)
        .join(' ')
        .match(/\bmot\b/g),
    ).toHaveLength(40);
  });

  it('mentionne la formation', () => {
    expect(reportLines(report({ training: true })).some((l) => l.text.includes('FORMATION'))).toBe(
      true,
    );
  });
});

describe('reportsToPdf', () => {
  it('produit un PDF aux positions et longueurs exactes', () => {
    const pdf = ascii(reportsToPdf([report(), report()], 'Z1 n°56'));
    expect(pdf.startsWith('%PDF-1.4')).toBe(true);
    expect(pdf).toContain('/Count 2');
    const offsets = [...pdf.matchAll(/^(\d{10}) 00000 n $/gm)].map((m) => Number(m[1]));
    expect(offsets).toHaveLength(9);
    offsets.forEach((at, i) => expect(pdf.slice(at).startsWith(`${i + 1} 0 obj`)).toBe(true));
    const startxref = Number(/startxref\n(\d+)/.exec(pdf)?.[1]);
    expect(pdf.slice(startxref).startsWith('xref')).toBe(true);
    for (const m of pdf.matchAll(/\/Length (\d+) >>\nstream\n([\s\S]*?)\nendstream/g))
      expect(m[2]).toHaveLength(Number(m[1]));
  });

  it('encode accents et euro en WinAnsi et protège les parenthèses', () => {
    const pdf = ascii(reportsToPdf([report()], 'Z1'));
    expect(pdf).toContain('1 234,50 \\200');
    expect(pdf).toContain('CL\\324TURE');
    expect(pdf).toContain('\\(16\\)');
  });

  it('poursuit un rapport long sur une deuxième page', () => {
    const rows = Array.from({ length: 80 }, (_, i) => ({ label: `L${i}`, value: '1,00 €' }));
    const pdf = ascii(reportsToPdf([report({ sections: [{ rows }] })], 'Z1'));
    expect(pdf).toContain('/Count 2');
    expect(pdf).toContain('(Page 2/2)');
    expect(pdf).toContain('(L79 ');
  });

  it('refuse un PDF vide', () => {
    expect(() => reportsToPdf([], 'Z1')).toThrow();
  });
});

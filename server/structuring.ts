import crypto from 'crypto';
import type {
  DocumentSchema,
  ExtractedFieldRecord,
  FieldType,
  LineRecord,
  LineState,
  PageRecord,
  RegionRecord,
  TableCellRecord,
} from '../src/types/docscan.js';
import { isValidPortugueseIBAN, isValidPortugueseNIF } from './privacy.js';

export function validateTypedField(
  fieldType: FieldType,
  rawText: string
): { passed: boolean; normalized: string | number | boolean | null; error?: string } {
  const value = rawText.trim();
  if (!value) {
    return { passed: false, normalized: null, error: 'Campo vazio' };
  }

  switch (fieldType) {
    case 'nif': {
      const digits = value.replace(/\D/g, '');
      if (isValidPortugueseNIF(digits)) {
        return { passed: true, normalized: digits };
      }
      return { passed: false, normalized: digits || value, error: 'NIF inválido (falhou dígito de controlo)' };
    }
    case 'iban': {
      const cleaned = value.replace(/\s+/g, '').toUpperCase();
      if (isValidPortugueseIBAN(cleaned)) {
        return { passed: true, normalized: cleaned };
      }
      return { passed: false, normalized: cleaned, error: 'IBAN PT50 inválido' };
    }
    case 'date': {
      const m = /(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})/.exec(value);
      if (!m) {
        return { passed: false, normalized: value, error: 'Formato de data não reconhecido (esperado DD/MM/AAAA)' };
      }
      const day = Number(m[1]);
      const month = Number(m[2]);
      const year = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
      if (month < 1 || month > 12 || day < 1 || day > 31) {
        return { passed: false, normalized: value, error: 'Data fora dos limites válidos' };
      }
      const iso = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      return { passed: true, normalized: iso };
    }
    case 'decimal': {
      const cleaned = value.replace(/[€$\s]/g, '').replace(',', '.');
      const num = Number(cleaned);
      if (!Number.isFinite(num)) {
        return { passed: false, normalized: value, error: 'Valor numérico inválido' };
      }
      return { passed: true, normalized: Number(num.toFixed(2)) };
    }
    case 'boolean': {
      const lower = value.toLowerCase();
      if (['sim', 's', 'x', 'yes', 'true', '1'].includes(lower)) return { passed: true, normalized: true };
      if (['não', 'nao', 'n', 'no', 'false', '0'].includes(lower)) return { passed: true, normalized: false };
      return { passed: false, normalized: value, error: 'Valor booleano ambíguo' };
    }
    default:
      return { passed: true, normalized: value };
  }
}

function normalizeLabel(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[:\-_.]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function statePriority(states: LineState[]): LineState {
  if (states.includes('conflict')) return 'conflict';
  if (states.includes('raw')) return 'raw';
  if (states.includes('silver')) return 'silver';
  if (states.includes('accepted')) return 'accepted';
  if (states.includes('gold')) return 'gold';
  return 'accepted';
}

export function extractFieldsFromPages(
  documentId: string,
  pages: PageRecord[],
  schema?: DocumentSchema
): ExtractedFieldRecord[] {
  if (!schema) return [];
  const results: ExtractedFieldRecord[] = [];
  const now = new Date().toISOString();

  for (const field of schema.fieldsSpec) {
    const aliases = [field.label, field.key, ...field.labelAliases].map(normalizeLabel);
    let matched: ExtractedFieldRecord | null = null;

    for (const page of pages) {
      const sortedLines = [...page.lines].sort((a, b) => a.bbox[1] - b.bbox[1] || a.bbox[0] - b.bbox[0]);

      for (let i = 0; i < sortedLines.length; i++) {
        const line = sortedLines[i];
        const normLine = normalizeLabel(line.textFinal || line.textLocal);

        // Case 1: "Label: Value" on the same line
        const colonIdx = (line.textFinal || line.textLocal).indexOf(':');
        if (colonIdx !== -1) {
          const left = normalizeLabel((line.textFinal || line.textLocal).slice(0, colonIdx));
          const right = (line.textFinal || line.textLocal).slice(colonIdx + 1).trim();
          if (aliases.some((a) => left.includes(a)) && right.length > 0) {
            const val = validateTypedField(field.type, right);
            matched = {
              id: crypto.randomUUID(),
              documentId,
              pageId: page.id,
              schemaId: schema.id,
              fieldKey: field.key,
              label: field.label,
              fieldType: field.type,
              rawText: right,
              normalizedValue: val.normalized,
              validationPassed: val.passed,
              validationError: val.error,
              sourceLineIds: [line.id],
              sourceState: line.state,
              confMin: line.confCalibrated,
              updatedAt: now,
            };
            break;
          }
        }

        // Case 2: Label line followed by adjacent value line (same row to the right, or directly below)
        if (aliases.some((a) => normLine === a || normLine.startsWith(a))) {
          const lineCy = (line.bbox[1] + line.bbox[3]) / 2;
          const lineH = Math.max(12, line.bbox[3] - line.bbox[1]);

          const candidate = sortedLines
            .filter((other) => {
              if (other.id === line.id) return false;
              const txt = (other.textFinal || '').trim();
              if (!txt || txt.endsWith(':')) return false;
              const otherCy = (other.bbox[1] + other.bbox[3]) / 2;
              const sameRowRight =
                Math.abs(otherCy - lineCy) <= lineH * 0.9 &&
                other.bbox[0] > line.bbox[2] - 15 &&
                other.bbox[0] - line.bbox[2] < 380;
              const directlyBelow =
                other.bbox[1] >= line.bbox[3] - 6 &&
                other.bbox[1] <= line.bbox[3] + lineH * 2.2 &&
                Math.abs(other.bbox[0] - line.bbox[0]) <= 120;
              return sameRowRight || directlyBelow;
            })
            .sort((a, b) => Math.abs(a.bbox[0] - line.bbox[2]) - Math.abs(b.bbox[0] - line.bbox[2]))[0];

          if (candidate) {
            const rawVal = candidate.textFinal.trim();
            const val = validateTypedField(field.type, rawVal);
            matched = {
              id: crypto.randomUUID(),
              documentId,
              pageId: page.id,
              schemaId: schema.id,
              fieldKey: field.key,
              label: field.label,
              fieldType: field.type,
              rawText: rawVal,
              normalizedValue: val.normalized,
              validationPassed: val.passed,
              validationError: val.error,
              sourceLineIds: [line.id, candidate.id],
              sourceState: statePriority([line.state, candidate.state]),
              confMin: Math.min(line.confCalibrated, candidate.confCalibrated),
              updatedAt: now,
            };
            break;
          }
        }
      }
      if (matched) break;
    }

    if (matched) {
      results.push(matched);
    } else if (field.required) {
      results.push({
        id: crypto.randomUUID(),
        documentId,
        pageId: pages[0]?.id ?? '',
        schemaId: schema.id,
        fieldKey: field.key,
        label: field.label,
        fieldType: field.type,
        rawText: '',
        normalizedValue: null,
        validationPassed: false,
        validationError: 'Campo obrigatório não localizado no documento',
        sourceLineIds: [],
        sourceState: 'conflict',
        confMin: 0,
        updatedAt: now,
      });
    }
  }

  return results;
}

export function buildTableCellsForRegion(
  region: RegionRecord,
  lines: LineRecord[]
): TableCellRecord[] {
  const regionLines = lines
    .filter((l) => l.regionId === region.id && l.state !== 'rejected')
    .sort((a, b) => a.bbox[1] - b.bbox[1] || a.bbox[0] - b.bbox[0]);

  if (regionLines.length === 0) return [];

  // Cluster lines into rows by vertical center proximity
  const rows: LineRecord[][] = [];
  for (const line of regionLines) {
    const cy = (line.bbox[1] + line.bbox[3]) / 2;
    const h = Math.max(12, line.bbox[3] - line.bbox[1]);
    const existingRow = rows.find((r) => {
      const rCy = (r[0].bbox[1] + r[0].bbox[3]) / 2;
      return Math.abs(cy - rCy) <= h * 0.75;
    });
    if (existingRow) {
      existingRow.push(line);
    } else {
      rows.push([line]);
    }
  }

  const cells: TableCellRecord[] = [];
  rows.forEach((rowLines, rowIdx) => {
    const sortedCols = [...rowLines].sort((a, b) => a.bbox[0] - b.bbox[0]);
    sortedCols.forEach((line, colIdx) => {
      cells.push({
        id: crypto.randomUUID(),
        regionId: region.id,
        pageId: region.pageId,
        rowIdx,
        colIdx,
        bbox: line.bbox,
        lineIds: [line.id],
        textValue: line.textFinal || line.textLocal,
        confMin: line.confCalibrated,
        verified: line.state === 'accepted' || line.state === 'gold',
      });
    });
  });

  return cells;
}

export function rebuildRegionNormalizedText(region: RegionRecord, lines: LineRecord[]): string {
  const regionLines = lines
    .filter((l) => l.regionId === region.id && l.state !== 'rejected')
    .sort((a, b) => a.bbox[1] - b.bbox[1] || a.bbox[0] - b.bbox[0]);

  let out = '';
  for (const line of regionLines) {
    const t = (line.textFinal || line.textLocal || '').trim();
    if (!t) continue;
    if (out.endsWith('-')) {
      // De-hyphenate across line break
      out = out.slice(0, -1) + t;
    } else if (out.length > 0) {
      out += ' ' + t;
    } else {
      out = t;
    }
  }
  return out;
}

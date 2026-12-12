import { PDFDocument, rgb, StandardFonts } from 'pdf-lib';
import type { DocumentRecord } from '../types/docscan';

async function fetchImageBytesForPdf(url: string): Promise<{ bytes: Uint8Array; isPng: boolean }> {
  const resp = await fetch(url);
  const buf = await resp.arrayBuffer();
  const bytes = new Uint8Array(buf);
  const isPng = bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
  const isJpg = bytes[0] === 0xff && bytes[1] === 0xd8;
  if (isPng || isJpg) {
    return { bytes, isPng };
  }

  // Convert WebP or other browser-supported formats to PNG via Canvas for pdf-lib
  const blobUrl = URL.createObjectURL(new Blob([bytes]));
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Falha ao converter imagem para PDF.'));
      el.src = blobUrl;
    });
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    canvas.getContext('2d')!.drawImage(img, 0, 0);
    const pngBlob = await new Promise<Blob>((res) => canvas.toBlob((b) => res(b!), 'image/png'));
    return { bytes: new Uint8Array(await pngBlob.arrayBuffer()), isPng: true };
  } finally {
    URL.revokeObjectURL(blobUrl);
  }
}

function triggerDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

/**
 * Generates either:
 * - mode='reconstructed': Clean visual pages with digitalized handwriting + selectable text
 * - mode='forensic': Original scan intact + invisible searchable text layer
 */
export async function exportDocumentPdf(
  doc: DocumentRecord,
  mode: 'reconstructed' | 'forensic'
): Promise<void> {
  const pdfDoc = await PDFDocument.create();
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);

  for (const page of doc.pages) {
    const imgUrl =
      mode === 'reconstructed' && page.reconstructedImageUrl
        ? page.reconstructedImageUrl
        : page.originalImageUrl;

    const { bytes, isPng } = await fetchImageBytesForPdf(imgUrl);
    const embedded = isPng ? await pdfDoc.embedPng(bytes) : await pdfDoc.embedJpg(bytes);

    const pdfPage = pdfDoc.addPage([page.width, page.height]);
    pdfPage.drawImage(embedded, {
      x: 0,
      y: 0,
      width: page.width,
      height: page.height,
    });

    // Embed invisible searchable text layer aligned to line coordinates (PDF origin is bottom-left)
    for (const line of page.lines) {
      if (line.state === 'rejected') continue;
      const text = (line.textFinal || line.textLocal || '').trim();
      if (!text) continue;
      // Sanitize characters outside WinAnsi encoding for standard Helvetica PDF layer
      const safeText = text.replace(/[^\x20-\xFF]/g, '?');
      const [x1, , , y2] = line.bbox;
      const size = Math.max(8, Math.min(28, line.estimatedFontSize || 12));
      const pdfY = Math.max(4, page.height - y2 + 2);

      pdfPage.drawText(safeText, {
        x: x1,
        y: pdfY,
        size,
        font,
        color: rgb(0, 0, 0),
        opacity: 0,
      });
    }
  }

  const pdfBytes = await pdfDoc.save();
  const blob = new Blob([pdfBytes as BlobPart], { type: 'application/pdf' });
  const baseName = doc.filename.replace(/\.[^.]+$/, '');
  triggerDownload(
    blob,
    `${baseName}_${mode === 'reconstructed' ? 'digitalizado' : 'forense'}.pdf`
  );
}

export function exportStructuredJson(doc: DocumentRecord): void {
  const payload = {
    documentId: doc.id,
    filename: doc.filename,
    captureSource: doc.captureSource,
    status: doc.status,
    createdAt: doc.createdAt,
    extractedFields: doc.extractedFields,
    tables: doc.pages.flatMap((p) =>
      p.regions
        .filter((r) => r.type === 'table')
        .map((r) => ({
          pageNo: p.pageNo,
          regionId: r.id,
          cells: p.tableCells.filter((c) => c.regionId === r.id),
        }))
    ),
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  triggerDownload(blob, `${doc.filename.replace(/\.[^.]+$/, '')}_estruturado.json`);
}

export function exportFullJson(doc: DocumentRecord): void {
  const blob = new Blob([JSON.stringify(doc, null, 2)], { type: 'application/json' });
  triggerDownload(blob, `${doc.filename.replace(/\.[^.]+$/, '')}_completo.json`);
}

export function exportTablesCsv(doc: DocumentRecord): void {
  const rows: string[] = [];

  if (doc.extractedFields.length > 0) {
    rows.push('SECÇÃO,CAMPO,VALOR_NORMALIZADO,TEXTO_ORIGINAL,VALIDO,ESTADO,CONFIANÇA');
    for (const f of doc.extractedFields) {
      rows.push(
        [
          'CAMPO_ESQUEMA',
          `"${f.label.replace(/"/g, '""')}"`,
          `"${String(f.normalizedValue ?? '').replace(/"/g, '""')}"`,
          `"${f.rawText.replace(/"/g, '""')}"`,
          f.validationPassed ? 'SIM' : 'NAO',
          f.sourceState,
          f.confMin.toFixed(2),
        ].join(',')
      );
    }
    rows.push('');
  }

  for (const page of doc.pages) {
    if (page.tableCells.length > 0) {
      rows.push(`TABELA_PAGINA_${page.pageNo}`);
      const maxRow = Math.max(...page.tableCells.map((c) => c.rowIdx));
      for (let r = 0; r <= maxRow; r++) {
        const rowCells = page.tableCells
          .filter((c) => c.rowIdx === r)
          .sort((a, b) => a.colIdx - b.colIdx);
        rows.push(
          rowCells.map((c) => `"${c.textValue.replace(/"/g, '""')}"`).join(',')
        );
      }
      rows.push('');
    }
  }

  if (rows.length === 0) {
    rows.push('PAGINA,ESTADO,CONFIANCA,TEXTO');
    for (const page of doc.pages) {
      for (const l of page.lines) {
        rows.push(
          [
            page.pageNo,
            l.state,
            l.confCalibrated.toFixed(2),
            `"${(l.textFinal || l.textLocal).replace(/"/g, '""')}"`,
          ].join(',')
        );
      }
    }
  }

  const blob = new Blob(['\uFEFF' + rows.join('\n')], { type: 'text/csv;charset=utf-8' });
  triggerDownload(blob, `${doc.filename.replace(/\.[^.]+$/, '')}_dados.csv`);
}

export function exportMarkdown(doc: DocumentRecord): void {
  const lines: string[] = [
    `# ${doc.filename}`,
    ``,
    `- **Fonte:** ${doc.captureSource}`,
    `- **Estado:** ${doc.status}`,
    `- **Páginas:** ${doc.pages.length}`,
    ``,
  ];

  if (doc.extractedFields.length > 0) {
    lines.push(`## Campos Estruturados`, ``);
    for (const f of doc.extractedFields) {
      lines.push(
        `- **${f.label}:** ${f.normalizedValue ?? f.rawText} _(${f.sourceState}, conf: ${f.confMin.toFixed(2)})_`
      );
    }
    lines.push(``);
  }

  for (const page of doc.pages) {
    lines.push(`## Página ${page.pageNo} (${page.kind})`, ``);
    for (const line of page.lines) {
      if (line.state === 'rejected') continue;
      lines.push(`${line.textFinal || line.textLocal}`);
    }
    lines.push(``);
  }

  const blob = new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' });
  triggerDownload(blob, `${doc.filename.replace(/\.[^.]+$/, '')}.md`);
}

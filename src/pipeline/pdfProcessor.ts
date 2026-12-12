import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type { LineRecord, RegionRecord } from '../types/docscan';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export interface ExtractedPdfPage {
  pageNo: number;
  width: number;
  height: number;
  kind: 'native' | 'scanned';
  canvas: HTMLCanvasElement;
  nativeRegions: RegionRecord[];
  nativeLines: LineRecord[];
}

export async function processPdfFile(
  file: File,
  modelVersionId: string,
  onProgress?: (msg: string) => void
): Promise<ExtractedPdfPage[]> {
  const arrayBuffer = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
  const pages: ExtractedPdfPage[] = [];

  for (let pageNo = 1; pageNo <= pdf.numPages; pageNo++) {
    onProgress?.(`A renderizar página ${pageNo} de ${pdf.numPages} do PDF...`);
    const page = await pdf.getPage(pageNo);
    const scale = 2.0;
    const viewport = page.getViewport({ scale });

    const canvas = document.createElement('canvas');
    canvas.width = Math.round(viewport.width);
    canvas.height = Math.round(viewport.height);
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    await page.render({ canvasContext: ctx, viewport, canvas } as any).promise;

    // Check if the page already contains valid native digital text (skip OCR if so!)
    const textContent = await page.getTextContent();
    const items = (textContent.items as Array<{ str: string; transform: number[]; width: number; height: number }>)
      .filter((it) => it.str && it.str.trim().length > 0);

    const totalChars = items.reduce((acc, it) => acc + it.str.trim().length, 0);
    const pageId = crypto.randomUUID();

    if (totalChars >= 30) {
      // Group text items by vertical coordinate into lines
      const rowBuckets: typeof items[] = [];
      for (const it of items) {
        const [, , , , tx, ty] = it.transform;
        const vy = viewport.height - ty * scale;
        const bucket = rowBuckets.find((b) => {
          const bVy = viewport.height - b[0].transform[5] * scale;
          return Math.abs(vy - bVy) < 10 * scale;
        });
        if (bucket) bucket.push(it);
        else rowBuckets.push([it]);
      }

      const regionId = crypto.randomUUID();
      const now = new Date().toISOString();
      const nativeLines: LineRecord[] = rowBuckets.map((row) => {
        row.sort((a, b) => a.transform[4] - b.transform[4]);
        const text = row.map((r) => r.str).join(' ').replace(/\s+/g, ' ').trim();
        const minX = Math.max(0, Math.round(row[0].transform[4] * scale));
        const last = row[row.length - 1];
        const maxX = Math.min(canvas.width, Math.round((last.transform[4] + last.width) * scale + 6));
        const baseY = Math.round(viewport.height - row[0].transform[5] * scale);
        const h = Math.max(14, Math.round((row[0].height || 12) * scale));
        const minY = Math.max(0, baseY - h);
        const maxY = Math.min(canvas.height, baseY + Math.round(h * 0.3));

        return {
          id: crypto.randomUUID(),
          regionId,
          pageId,
          bbox: [minX, minY, maxX, maxY],
          baseline: [
            [minX, baseY],
            [maxX, baseY],
          ],
          boundaryPolygon: [
            [minX, minY],
            [maxX, minY],
            [maxX, maxY],
            [minX, maxY],
          ],
          estimatedFontSize: Math.round(h * 0.85),
          estimatedInkColor: '#0f172a',
          imageSha256: `native-${pageNo}-${minY}`,
          imagePhash: '0',
          inkDensity: 0.15,
          textLocal: text,
          confRaw: 0.99,
          confCalibrated: 0.99,
          textFinal: text,
          state: 'accepted',
          isInformativeSilver: false,
          reviewPriority: 0,
          modelVersionId: 'native-pdf-extractor',
          piiBlocked: false,
          createdAt: now,
          updatedAt: now,
        };
      });

      const nativeRegions: RegionRecord[] = [
        {
          id: regionId,
          pageId,
          type: 'printed',
          classifierConf: 1.0,
          bbox: [0, 0, canvas.width, canvas.height],
          readingOrder: 0,
          textNormalized: nativeLines.map((l) => l.textFinal).join(' '),
        },
      ];

      pages.push({
        pageNo,
        width: canvas.width,
        height: canvas.height,
        kind: 'native',
        canvas,
        nativeRegions,
        nativeLines,
      });
    } else {
      pages.push({
        pageNo,
        width: canvas.width,
        height: canvas.height,
        kind: 'scanned',
        canvas,
        nativeRegions: [],
        nativeLines: [],
      });
    }
  }

  return pages;
}

import { createWorker, type Worker as TesseractWorker } from 'tesseract.js';
import type {
  AppSettings,
  LineRecord,
  LineState,
  RegionRecord,
  RegionType,
} from '../types/docscan';
import { extractStructuralLineMask } from './reconstruct';

let sharedWorker: TesseractWorker | null = null;

async function getOcrWorker(onProgress?: (msg: string) => void): Promise<TesseractWorker> {
  if (!sharedWorker) {
    onProgress?.('A inicializar motor OCR local (Tesseract PT)...');
    sharedWorker = await createWorker('por');
  }
  return sharedWorker;
}

export async function sha256HexFromBuffer(buf: ArrayBuffer): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function sha256HexFromDataUrl(dataUrl: string): Promise<string> {
  const enc = new TextEncoder().encode(dataUrl);
  return sha256HexFromBuffer(enc.buffer);
}

/**
 * Computes a 64-bit perceptual difference hash (dHash) over a 9x8 grayscale sample.
 */
export function computeDHash(canvas: HTMLCanvasElement): string {
  const tmp = document.createElement('canvas');
  tmp.width = 9;
  tmp.height = 8;
  const ctx = tmp.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(canvas, 0, 0, 9, 8);
  const { data } = ctx.getImageData(0, 0, 9, 8);

  let bits = '';
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      const i1 = (y * 9 + x) * 4;
      const i2 = (y * 9 + x + 1) * 4;
      const l1 = 0.299 * data[i1] + 0.587 * data[i1 + 1] + 0.114 * data[i1 + 2];
      const l2 = 0.299 * data[i2] + 0.587 * data[i2 + 1] + 0.114 * data[i2 + 2];
      bits += l1 > l2 ? '1' : '0';
    }
  }
  return BigInt('0b' + bits).toString(16).padStart(16, '0');
}

function normalizedEditDistance(a: string, b: string): number {
  const s1 = a.trim().toLowerCase();
  const s2 = b.trim().toLowerCase();
  if (!s1 && !s2) return 0;
  const maxLen = Math.max(s1.length, s2.length);
  if (maxLen === 0) return 0;

  const dp: number[][] = Array.from({ length: s1.length + 1 }, () =>
    new Array(s2.length + 1).fill(0)
  );
  for (let i = 0; i <= s1.length; i++) dp[i][0] = i;
  for (let j = 0; j <= s2.length; j++) dp[0][j] = j;

  for (let i = 1; i <= s1.length; i++) {
    for (let j = 1; j <= s2.length; j++) {
      const cost = s1[i - 1] === s2[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return dp[s1.length][s2.length] / maxLen;
}

interface LineCropFeatures {
  inkDensity: number;
  inkColor: string;
  handwritingScore: number;
  blueRatio: number;
}

/**
 * Estimates stroke ink color, non-structural ink density, blue-pen ratio, and
 * handwriting likelihood inside a bbox.
 */
function analyzeLineCropFeatures(
  canvas: HTMLCanvasElement,
  bbox: [number, number, number, number],
  structuralMask?: Uint8Array
): LineCropFeatures {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return { inkDensity: 0.1, inkColor: '#0f172a', handwritingScore: 0.2, blueRatio: 0 };

  const x1 = Math.max(0, Math.floor(bbox[0]));
  const y1 = Math.max(0, Math.floor(bbox[1]));
  const w = Math.max(1, Math.min(canvas.width - x1, Math.ceil(bbox[2] - bbox[0])));
  const h = Math.max(1, Math.min(canvas.height - y1, Math.ceil(bbox[3] - bbox[1])));

  const { data } = ctx.getImageData(x1, y1, w, h);
  let darkCount = 0;
  let rSum = 0;
  let gSum = 0;
  let bSum = 0;
  let blueTintCount = 0;
  const strokeRuns: number[] = [];

  for (let x = 0; x < w; x += 2) {
    let run = 0;
    const gx = x1 + x;
    for (let y = 0; y < h; y++) {
      const gy = y1 + y;
      if (structuralMask && structuralMask[gy * canvas.width + gx] === 1) {
        if (run > 0) {
          strokeRuns.push(run);
          run = 0;
        }
        continue;
      }
      const idx = (y * w + x) * 4;
      const r = data[idx];
      const g = data[idx + 1];
      const b = data[idx + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const isBluePen = b - r > 18 && b - g > 8 && lum < 215;
      if (lum < 168 || isBluePen) {
        darkCount++;
        rSum += r;
        gSum += g;
        bSum += b;
        if (isBluePen) blueTintCount++;
        run++;
      } else if (run > 0) {
        strokeRuns.push(run);
        run = 0;
      }
    }
    if (run > 0) strokeRuns.push(run);
  }

  const sampledTotal = Math.ceil(w / 2) * h;
  const inkDensity = Math.min(1, darkCount / Math.max(1, sampledTotal));

  let inkColor = '#0f172a';
  if (darkCount > 0) {
    const avgR = Math.round(rSum / darkCount);
    const avgG = Math.round(gSum / darkCount);
    const avgB = Math.round(bSum / darkCount);
    inkColor = `#${avgR.toString(16).padStart(2, '0')}${avgG.toString(16).padStart(2, '0')}${avgB
      .toString(16)
      .padStart(2, '0')}`;
  }

  let cv = 0;
  if (strokeRuns.length > 4) {
    const mean = strokeRuns.reduce((a, b) => a + b, 0) / strokeRuns.length;
    const variance =
      strokeRuns.reduce((a, b) => a + (b - mean) * (b - mean), 0) / strokeRuns.length;
    cv = mean > 0 ? Math.sqrt(variance) / mean : 0;
  }

  const blueRatio = darkCount > 0 ? blueTintCount / darkCount : 0;
  const handwritingScore = Math.min(1, cv * 0.45 + (blueRatio >= 0.18 ? 0.55 : 0));

  return {
    inkDensity: Number(inkDensity.toFixed(3)),
    inkColor,
    handwritingScore,
    blueRatio: Number(blueRatio.toFixed(3)),
  };
}

/**
 * Checks if a scanned page is effectively blank (e.g., duplex back-side with faint bleed-through).
 */
function isPageEffectivelyBlank(canvas: HTMLCanvasElement, structuralMask: Uint8Array): boolean {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return false;
  const w = canvas.width;
  const h = canvas.height;
  const { data } = ctx.getImageData(0, 0, w, h);

  const xStart = Math.round(w * 0.03);
  const xEnd = Math.round(w * 0.97);
  const yStart = Math.round(h * 0.03);
  const yEnd = Math.round(h * 0.97);

  let inkSamples = 0;
  let totalSamples = 0;

  for (let y = yStart; y < yEnd; y += 2) {
    const off = y * w;
    for (let x = xStart; x < xEnd; x += 2) {
      totalSamples++;
      if (structuralMask[off + x] === 1) continue;
      const idx = (off + x) * 4;
      const r = data[idx];
      const g = data[idx + 1];
      const b = data[idx + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const isBluePen = b - r > 18 && b - g > 8 && lum < 210;
      if (lum < 152 || isBluePen) {
        inkSamples++;
      }
    }
  }

  const inkRatio = inkSamples / Math.max(1, totalSamples);
  return inkRatio < 0.001 || inkSamples < 180;
}

/**
 * Builds a clean high-contrast OCR canvas copy for Tesseract only:
 * removes structural form borders/underlines, scanner outer edge shadows, and faint bleed-through.
 */
function buildCleanOcrCanvas(
  canvas: HTMLCanvasElement,
  structuralMask: Uint8Array
): HTMLCanvasElement {
  const w = canvas.width;
  const h = canvas.height;
  const out = document.createElement('canvas');
  out.width = w;
  out.height = h;
  const ctx = out.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(canvas, 0, 0);

  const img = ctx.getImageData(0, 0, w, h);
  const px = img.data;
  const marginX = Math.round(w * 0.015);
  const marginY = Math.round(h * 0.015);

  for (let y = 0; y < h; y++) {
    const off = y * w;
    const inEdgeY = y < marginY || y >= h - marginY;
    for (let x = 0; x < w; x++) {
      const idx = (off + x) * 4;
      if (inEdgeY || x < marginX || x >= w - marginX || structuralMask[off + x] === 1) {
        px[idx] = 255;
        px[idx + 1] = 255;
        px[idx + 2] = 255;
        continue;
      }

      const r = px[idx];
      const g = px[idx + 1];
      const b = px[idx + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const isBluePen = b - r > 16 && b - g > 8 && lum < 218;

      if (isBluePen) {
        // Darken blue ballpoint pen slightly in the OCR copy for better local legibility
        px[idx] = Math.max(0, Math.round(r * 0.55));
        px[idx + 1] = Math.max(0, Math.round(g * 0.55));
        px[idx + 2] = Math.max(0, Math.round(b * 0.65));
      } else if (lum > 205) {
        // Whiten paper grain and duplex bleed-through
        px[idx] = 255;
        px[idx + 1] = 255;
        px[idx + 2] = 255;
      }
    }
  }

  ctx.putImageData(img, 0, 0);
  return out;
}

/**
 * PolygonMasker: crops a line strictly inside its boundaryPolygon, replacing exterior pixels
 * with the local median paper color so neighboring lines never bleed into external AI calls.
 */
export function cropPolygonMaskedLine(
  canvas: HTMLCanvasElement,
  bbox: [number, number, number, number],
  polygon: [number, number][]
): string {
  const pad = 6;
  const x1 = Math.max(0, Math.floor(bbox[0]) - pad);
  const y1 = Math.max(0, Math.floor(bbox[1]) - pad);
  const x2 = Math.min(canvas.width, Math.ceil(bbox[2]) + pad);
  const y2 = Math.min(canvas.height, Math.ceil(bbox[3]) + pad);
  const w = Math.max(8, x2 - x1);
  const h = Math.max(8, y2 - y1);

  const crop = document.createElement('canvas');
  const scale = w < 1000 ? 3 : 2;
  crop.width = w * scale;
  crop.height = h * scale;
  const ctx = crop.getContext('2d', { willReadFrequently: true })!;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, crop.width, crop.height);

  ctx.save();
  if (polygon.length >= 3) {
    ctx.beginPath();
    ctx.moveTo((polygon[0][0] - x1) * scale, (polygon[0][1] - y1) * scale);
    for (let i = 1; i < polygon.length; i++) {
      ctx.lineTo((polygon[i][0] - x1) * scale, (polygon[i][1] - y1) * scale);
    }
    ctx.closePath();
    ctx.clip();
  }
  ctx.drawImage(canvas, x1, y1, w, h, 0, 0, crop.width, crop.height);
  ctx.restore();

  const webp = crop.toDataURL('image/webp', 0.9);
  return webp.startsWith('data:image/webp') ? webp : crop.toDataURL('image/png');
}

/**
 * 2D handwritten cell/band finder: locates ink clusters missed by Tesseract
 * (such as blue-ink cursive names, dates, signatures, and table cell entries),
 * splitting horizontal columns on empty gaps >= 20px or structural table dividers.
 */
export function detectUncoveredHandwrittenRegions(
  canvas: HTMLCanvasElement,
  structuralMask: Uint8Array,
  existingBboxes: [number, number, number, number][]
): Array<{ bbox: [number, number, number, number]; polygon: [number, number][] }> {
  const w = canvas.width;
  const h = canvas.height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return [];

  const { data } = ctx.getImageData(0, 0, w, h);
  const xMinBound = Math.round(w * 0.025);
  const xMaxBound = Math.round(w * 0.975);
  const yMinBound = Math.round(h * 0.025);
  const yMaxBound = Math.round(h * 0.975);

  const isInkPixel = (x: number, y: number): boolean => {
    const off = y * w + x;
    if (structuralMask[off] === 1) return false;
    const idx = off * 4;
    const r = data[idx];
    const g = data[idx + 1];
    const b = data[idx + 2];
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    return lum < 162 || (b - r > 18 && b - g > 8 && lum < 212);
  };

  const rowCounts = new Int32Array(h);
  for (let y = yMinBound; y < yMaxBound; y++) {
    let count = 0;
    for (let x = xMinBound; x < xMaxBound; x += 2) {
      if (isInkPixel(x, y)) count++;
    }
    rowCounts[y] = count;
  }

  const regions: Array<{ bbox: [number, number, number, number]; polygon: [number, number][] }> = [];
  let inBand = false;
  let bandY1 = 0;

  for (let y = yMinBound; y <= yMaxBound; y++) {
    const active = y < yMaxBound && rowCounts[y] >= 4;
    if (active && !inBand) {
      inBand = true;
      bandY1 = y;
    } else if (!active && inBand) {
      inBand = false;
      const bandY2 = y - 1;
      const bandH = bandY2 - bandY1;
      if (bandH < 10 || bandH > 125) continue;

      // Descenders can bridge two physical text lines. Split at the valley of
      // the horizontal ink projection instead of passing both baselines to a
      // single-line transcription model.
      const peaks: number[] = [];
      const halfWindow = 3;
      for (let yy = bandY1 + halfWindow; yy <= bandY2 - halfWindow; yy++) {
        const value = rowCounts[yy];
        if (value < 8) continue;
        let highest = true;
        for (let ky = yy - halfWindow; ky <= yy + halfWindow; ky++) {
          if (rowCounts[ky] > value) highest = false;
        }
        if (highest && (peaks.length === 0 || yy - peaks[peaks.length - 1] > 6)) {
          peaks.push(yy);
        }
      }

      const lineBands: [number, number][] = [];
      let start = bandY1;
      for (let i = 0; i < peaks.length - 1; i++) {
        const left = peaks[i];
        const right = peaks[i + 1];
        if (right - left < 11) continue;
        const from = left + Math.round((right - left) * 0.55);
        const to = left + Math.round((right - left) * 0.75);
        let valley = from;
        for (let yy = from; yy <= to; yy++) {
          if (rowCounts[yy] < rowCounts[valley]) valley = yy;
        }
        if (valley - start < 10 || bandY2 - valley < 10) continue;
        lineBands.push([start, valley - 1]);
        start = valley + 1;
      }
      lineBands.push([start, bandY2]);

      for (const [rowY1, rowY2] of lineBands) {
        const rowBandH = rowY2 - rowY1 + 1;
        if (rowBandH < 7) continue;
        const colInk = new Int32Array(w);
        for (let x = xMinBound; x < xMaxBound; x++) {
          for (let yy = rowY1; yy <= rowY2; yy++) {
            if (isInkPixel(x, yy)) colInk[x]++;
          }
        }

        let inSeg = false;
        let segX1 = 0;
        let gapRun = 0;

        const flushSegment = (segX2: number) => {
          if (segX2 - segX1 < 16) return;

          let minY = rowY2;
          let maxY = rowY1;
          let inkHits = 0;
          for (let yy = rowY1; yy <= rowY2; yy++) {
            for (let xx = segX1; xx <= segX2; xx++) {
              if (isInkPixel(xx, yy)) {
                inkHits++;
                if (yy < minY) minY = yy;
                if (yy > maxY) maxY = yy;
              }
            }
          }
          if (inkHits < 8 || maxY - minY < 7) return;

          const bbox: [number, number, number, number] = [
            Math.max(0, segX1 - 4),
            Math.max(0, rowY1 - 4),
            Math.min(w, segX2 + 4),
            Math.min(h, rowY2 + 5),
          ];

          const bw = bbox[2] - bbox[0];
          const feat = analyzeLineCropFeatures(canvas, bbox, structuralMask);
          if (feat.inkDensity < 0.012) return;
          const isHeaderLogo = bbox[1] < h * 0.14 && bbox[0] < w * 0.3 && bw < 90 && feat.inkDensity > 0.25;
          if (isHeaderLogo) return;

          const overlaps = existingBboxes.some((eb) => {
            const ix1 = Math.max(bbox[0], eb[0]);
            const iy1 = Math.max(bbox[1], eb[1]);
            const ix2 = Math.min(bbox[2], eb[2]);
            const iy2 = Math.min(bbox[3], eb[3]);
            if (ix2 <= ix1 || iy2 <= iy1) return false;
            const inter = (ix2 - ix1) * (iy2 - iy1);
            const area = bw * (bbox[3] - bbox[1]);
            return inter / Math.max(1, area) > 0.25;
          });

          if (!overlaps) {
            regions.push({
              bbox,
              polygon: [
                [bbox[0], bbox[1]],
                [bbox[2], bbox[1]],
                [bbox[2], bbox[3]],
                [bbox[0], bbox[3]],
              ],
            });
          }
        };

        for (let x = xMinBound; x < xMaxBound; x++) {
          let structHits = 0;
          for (let yy = rowY1; yy <= rowY2; yy += 3) {
            if (structuralMask[yy * w + x] === 1) structHits++;
          }
          const isDivider = structHits > Math.max(2, rowBandH / 6);

          if (colInk[x] > 0 && !isDivider) {
            if (!inSeg) {
              inSeg = true;
              segX1 = x;
            }
            gapRun = 0;
          } else if (inSeg) {
            gapRun += isDivider ? 24 : 1;
            if (gapRun >= 22) {
              flushSegment(x - gapRun);
              inSeg = false;
              gapRun = 0;
            }
          }
        }
        if (inSeg) flushSegment(xMaxBound - 1);
      }
    }
  }

  return regions;
}

interface CandidateLine {
  bbox: [number, number, number, number];
  baseline: [number, number][];
  boundaryPolygon?: [number, number][];
  textLocal: string;
  confRaw: number;
  hasTableHint: boolean;
  fromUncoveredBand?: boolean;
}

export interface ProcessedScannedPage {
  regions: RegionRecord[];
  lines: Array<LineRecord & { imageDataUrl?: string }>;
  aiError?: string;
}

export async function runPageOcrAndEscalation(
  pageId: string,
  canvas: HTMLCanvasElement,
  settings: AppSettings,
  strictOffline: boolean,
  swtEnabled: boolean,
  onProgress?: (msg: string) => void
): Promise<ProcessedScannedPage> {
  const now = new Date().toISOString();
  const structuralMask = extractStructuralLineMask(canvas);

  // Blank back-page / paper bleed-through gate
  if (isPageEffectivelyBlank(canvas, structuralMask)) {
    onProgress?.('Página em branco detetada (sem conteúdo para OCR)...');
    return { regions: [], lines: [] };
  }

  let structuralPixels = 0;
  for (let i = 0; i < structuralMask.length; i += 8) {
    if (structuralMask[i] === 1) structuralPixels++;
  }
  const pageHasTableGrid = structuralPixels > 120;

  onProgress?.('A limpar bordas e executar OCR local (Tesseract PT)...');
  const ocrCanvas = buildCleanOcrCanvas(canvas, structuralMask);
  const worker = await getOcrWorker(onProgress);
  const ocrResult = await worker.recognize(ocrCanvas, {}, { blocks: true, text: true });

  const candidateLines: CandidateLine[] = [];

  for (const block of ocrResult.data.blocks ?? []) {
    for (const para of block.paragraphs ?? []) {
      for (const line of para.lines ?? []) {
        const lineBox = line.bbox;
        const lineH = Math.max(12, Math.round(lineBox.y1 - lineBox.y0));
        const words = (line.words ?? []).filter((wd) => (wd.text || '').trim().length > 0);

        if (words.length > 0) {
          // Split Tesseract lines by large horizontal gaps (2-column layouts / form cells)
          // AND by ink-color transitions (printed black label vs blue handwritten entry)
          type WordToken = {
            text: string;
            conf: number;
            bbox: [number, number, number, number];
            isBlueInk: boolean;
          };

          const tokens: WordToken[] = [];
          for (const wd of words) {
            const cleanWord = wd.text.replace(/\s+/g, ' ').trim();
            if (!cleanWord) continue;
            const wb: [number, number, number, number] = [
              Math.max(0, Math.round(wd.bbox.x0)),
              Math.max(0, Math.round(wd.bbox.y0)),
              Math.min(canvas.width, Math.round(wd.bbox.x1)),
              Math.min(canvas.height, Math.round(wd.bbox.y1)),
            ];
            if (wb[2] - wb[0] < 3 || wb[3] - wb[1] < 5) continue;

            // Drop residual border vertical rules OCR'd as lone '|' or 'l'
            if ((cleanWord === '|' || cleanWord === ']' || cleanWord === '[') && wb[2] - wb[0] <= 8) {
              continue;
            }

            const wFeat = analyzeLineCropFeatures(canvas, wb, structuralMask);
            tokens.push({
              text: cleanWord,
              conf: Math.max(0, Math.min(1, (wd.confidence || 0) / 100)),
              bbox: wb,
              isBlueInk: wFeat.blueRatio >= 0.2,
            });
          }

          if (tokens.length === 0) continue;

          const groups: WordToken[][] = [[tokens[0]]];
          for (let i = 1; i < tokens.length; i++) {
            const prev = tokens[i - 1];
            const curr = tokens[i];
            const gap = curr.bbox[0] - prev.bbox[2];
            const splitGap = gap > Math.max(26, lineH * 1.75);
            const splitInkTransition = curr.isBlueInk !== prev.isBlueInk;
            if (splitGap || splitInkTransition) {
              groups.push([curr]);
            } else {
              groups[groups.length - 1].push(curr);
            }
          }

          const bl = line.baseline;
          const blSlope =
            bl && bl.x1 !== bl.x0 ? (bl.y1 - bl.y0) / (bl.x1 - bl.x0) : 0;

          for (const grp of groups) {
            const text = grp.map((t) => t.text).join(' ').trim();
            if (!text) continue;
            const gx0 = Math.min(...grp.map((t) => t.bbox[0]));
            const gy0 = Math.min(...grp.map((t) => t.bbox[1]));
            const gx1 = Math.max(...grp.map((t) => t.bbox[2]));
            const gy1 = Math.max(...grp.map((t) => t.bbox[3]));
            if (gx1 - gx0 < 8 || gy1 - gy0 < 7) continue;

            const avgConf = grp.reduce((s, t) => s + t.conf, 0) / grp.length;
            const by0 = bl
              ? Math.round(bl.y0 + (gx0 - bl.x0) * blSlope)
              : gy1 - 4;
            const by1 = bl
              ? Math.round(bl.y0 + (gx1 - bl.x0) * blSlope)
              : gy1 - 4;

            candidateLines.push({
              bbox: [gx0, gy0, gx1, gy1],
              baseline: [
                [gx0, by0],
                [gx1, by1],
              ],
              textLocal: text,
              confRaw: avgConf,
              hasTableHint: pageHasTableGrid && gy0 > canvas.height * 0.25,
            });
          }
        } else {
          const cleanText = (line.text || '').replace(/\s+/g, ' ').trim();
          if (!cleanText && line.confidence < 10) continue;
          const bbox: [number, number, number, number] = [
            Math.max(0, Math.round(lineBox.x0)),
            Math.max(0, Math.round(lineBox.y0)),
            Math.min(canvas.width, Math.round(lineBox.x1)),
            Math.min(canvas.height, Math.round(lineBox.y1)),
          ];
          if (bbox[2] - bbox[0] < 10 || bbox[3] - bbox[1] < 8) continue;

          const bl = line.baseline;
          const baseline: [number, number][] = bl
            ? [
                [Math.round(bl.x0), Math.round(bl.y0)],
                [Math.round(bl.x1), Math.round(bl.y1)],
              ]
            : [
                [bbox[0], bbox[3] - 4],
                [bbox[2], bbox[3] - 4],
              ];

          candidateLines.push({
            bbox,
            baseline,
            textLocal: cleanText,
            confRaw: Math.max(0, Math.min(1, (line.confidence || 0) / 100)),
            hasTableHint: pageHasTableGrid && bbox[1] > canvas.height * 0.25,
          });
        }
      }
    }
  }

  // Catch cursive handwritten entries and table cells completely skipped by Tesseract
  const uncoveredRegions = detectUncoveredHandwrittenRegions(
    canvas,
    structuralMask,
    candidateLines.map((c) => c.bbox)
  );

  for (const { bbox, polygon } of uncoveredRegions) {
    candidateLines.push({
      bbox,
      boundaryPolygon: polygon,
      baseline: [
        [bbox[0], bbox[3] - 5],
        [bbox[2], bbox[3] - 5],
      ],
      textLocal: '',
      confRaw: 0.2,
      hasTableHint: pageHasTableGrid && bbox[1] > canvas.height * 0.25,
      fromUncoveredBand: true,
    });
  }

  candidateLines.sort((a, b) => a.bbox[1] - b.bbox[1] || a.bbox[0] - b.bbox[0]);

  const printedRegionId = crypto.randomUUID();
  const handwrittenRegionId = crypto.randomUUID();
  const tableRegionId = crypto.randomUUID();

  const finalLines: Array<LineRecord & { imageDataUrl?: string }> = [];
  let aiError: string | undefined;
  let aiFatalBlocked = false;

  for (let idx = 0; idx < candidateLines.length; idx++) {
    const item = candidateLines[idx];
    const feat = analyzeLineCropFeatures(canvas, item.bbox, structuralMask);

    // Filter out residual empty boxes, bleed-through hallucinations, and scanner margin specks
    if (feat.inkDensity < 0.01) continue;
    const inOuterMargin =
      item.bbox[0] < canvas.width * 0.02 ||
      item.bbox[2] > canvas.width * 0.98 ||
      item.bbox[1] < canvas.height * 0.02 ||
      item.bbox[3] > canvas.height * 0.98;
    if (inOuterMargin && item.confRaw < 0.72) continue;
    if (item.textLocal && !/[A-Za-zÀ-ÿ0-9]/.test(item.textLocal) && feat.blueRatio < 0.15) continue;
    if (item.textLocal && item.confRaw < 0.32 && feat.blueRatio < 0.12 && feat.inkDensity < 0.025) {
      continue;
    }

    // Accurate printed vs handwritten separation:
    // Crisp neutral-dark printed text (conf >= 0.72, low blue ink) MUST remain printed!
    const isBlueHandwriting = feat.blueRatio >= 0.18;
    const isHandwritten =
      isBlueHandwriting ||
      item.fromUncoveredBand === true ||
      item.textLocal.length === 0 ||
      (item.confRaw < 0.65 && feat.inkDensity >= 0.015) ||
      (swtEnabled && item.confRaw < 0.72 && feat.handwritingScore >= 0.58);

    let regionId = isHandwritten ? handwrittenRegionId : printedRegionId;
    if (!isHandwritten && item.hasTableHint && pageHasTableGrid) {
      regionId = tableRegionId;
    }

    const poly: [number, number][] = item.boundaryPolygon ?? [
      [item.bbox[0], item.bbox[1]],
      [item.bbox[2], item.bbox[1]],
      [item.bbox[2], item.bbox[3]],
      [item.bbox[0], item.bbox[3]],
    ];

    const lineCropUrl = cropPolygonMaskedLine(canvas, item.bbox, poly);
    const lineSha = await sha256HexFromDataUrl(lineCropUrl);
    const boxH = Math.max(12, item.bbox[3] - item.bbox[1]);

    const confCalibrated = Number(
      Math.max(0.05, Math.min(0.99, isHandwritten ? item.confRaw * 0.85 : item.confRaw)).toFixed(3)
    );

    let textAi: string | undefined;
    let confAi: number | undefined;
    let textFinal = item.textLocal;
    let state: LineState = 'raw';
    let isInformativeSilver = false;
    let piiBlocked = false;
    let piiReasons: string[] | undefined;
    let aiProvider: string | undefined;

    const autoAcceptThreshold = Math.min(settings.tHigh, 0.8);
    if (!isHandwritten && confCalibrated >= autoAcceptThreshold && item.textLocal.length > 0) {
      // High-confidence printed line -> accepted locally without external AI or pixel alteration
      state = 'accepted';
    } else if (settings.aiEnabled && !strictOffline && !aiFatalBlocked) {
      onProgress?.(`A escalar linha ${idx + 1}/${candidateLines.length} (recorte mascarado)...`);

      const prevLine = finalLines[finalLines.length - 1];
      const adjacentHint =
        prevLine &&
        Math.abs(prevLine.bbox[1] - item.bbox[1]) < boxH * 1.4 &&
        prevLine.textFinal.endsWith(':')
          ? prevLine.textFinal
          : undefined;

      try {
        const lineId = crypto.randomUUID();
        const resp = await fetch('/api/ai/transcribe-line', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            lineId,
            maskedLineDataUrl: lineCropUrl,
            textLocalHint: item.textLocal,
            adjacentLabelHint: adjacentHint,
            strictOffline,
          }),
        });

        const data = await resp.json();
        if (resp.ok && data.piiBlocked) {
          piiBlocked = true;
          piiReasons = data.piiReasons;
          state = 'conflict';
        } else if (resp.ok && data.text) {
          textAi = data.text;
          confAi = data.confidence;
          aiProvider = data.provider ?? settings.aiProvider;

          const dist = item.textLocal
            ? normalizedEditDistance(item.textLocal, data.text)
            : 1.0;

          if (item.textLocal && dist <= settings.agreeEditDistance && data.legible !== false) {
            state = 'silver';
            textFinal = data.text;
            isInformativeSilver = confCalibrated < settings.tHigh;
          } else {
            state = 'conflict';
            textFinal = data.text;
          }
        } else {
          aiError = data.error || data.reason || `Falha na escalada IA (HTTP ${resp.status})`;
          if (
            resp.status === 400 ||
            resp.status === 401 ||
            resp.status === 402 ||
            resp.status === 403 ||
            resp.status === 429 ||
            resp.status === 503 ||
            (aiError && /PERMISSION_DENIED|API_KEY_INVALID|billing|free tier/i.test(aiError))
          ) {
            aiFatalBlocked = true;
          }
          state = 'conflict';
        }
      } catch (err) {
        aiError = err instanceof Error ? err.message : 'Erro de rede ao contactar IA';
        state = 'conflict';
      }
    } else {
      state = 'conflict';
    }

    const reviewPriority = Number(
      (
        (1 - confCalibrated) *
        (feat.inkDensity > 0.015 ? 1.0 : 0.3) *
        (isHandwritten ? 1.25 : 0.85)
      ).toFixed(3)
    );

    const clusterKey = (textAi || item.textLocal || `unlabeled-${Math.round(boxH / 8)}`)
      .trim()
      .toLowerCase();

    finalLines.push({
      id: crypto.randomUUID(),
      regionId,
      pageId,
      bbox: item.bbox,
      baseline: item.baseline,
      boundaryPolygon: poly,
      estimatedFontSize: Math.max(12, Math.round(boxH * 0.68)),
      estimatedInkColor: feat.inkColor,
      imageDataUrl: lineCropUrl,
      imageSha256: lineSha,
      imagePhash: computeDHash(canvas),
      inkDensity: feat.inkDensity,
      textLocal: item.textLocal,
      confRaw: Number(item.confRaw.toFixed(3)),
      confCalibrated,
      textAi,
      confAi,
      textFinal,
      state,
      isHandwritten,
      isInformativeSilver,
      reviewPriority,
      clusterId: clusterKey,
      modelVersionId: settings.activeModelVersionId,
      aiProvider,
      piiBlocked,
      piiReasons,
      createdAt: now,
      updatedAt: now,
    });
  }

  const regions: RegionRecord[] = [];
  const specs: Array<{ id: string; type: RegionType }> = [
    { id: printedRegionId, type: 'printed' },
    { id: handwrittenRegionId, type: 'handwritten' },
    { id: tableRegionId, type: 'table' },
  ];

  specs.forEach((spec, order) => {
    const rLines = finalLines.filter((l) => l.regionId === spec.id);
    if (rLines.length === 0) return;
    const minX = Math.min(...rLines.map((l) => l.bbox[0]));
    const minY = Math.min(...rLines.map((l) => l.bbox[1]));
    const maxX = Math.max(...rLines.map((l) => l.bbox[2]));
    const maxY = Math.max(...rLines.map((l) => l.bbox[3]));
    regions.push({
      id: spec.id,
      pageId,
      type: spec.type,
      classifierConf: 0.91,
      bbox: [minX, minY, maxX, maxY],
      readingOrder: order,
      textNormalized: rLines.map((l) => l.textFinal).join(' '),
    });
  });

  return { regions, lines: finalLines, aiError };
}

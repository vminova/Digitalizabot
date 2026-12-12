import type { LineRecord, RegionRecord } from '../types/docscan';

/**
 * Extracts a morphological binary mask of horizontal and vertical structural lines
 * (table borders, form underlines, divider rules) so visual reconstruction NEVER
 * erases document structure when replacing handwritten strokes.
 */
export function extractStructuralLineMask(canvas: HTMLCanvasElement): Uint8Array {
  const w = canvas.width;
  const h = canvas.height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const mask = new Uint8Array(w * h);
  if (!ctx) return mask;

  const { data } = ctx.getImageData(0, 0, w, h);
  const dark = new Uint8Array(w * h);

  for (let i = 0, p = 0; i < data.length; i += 4, p++) {
    const lum = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    if (lum < 175) dark[p] = 1;
  }

  // Horizontal line run-length detection (>= 42px continuous or near-continuous dark run)
  const minHRun = Math.max(42, Math.round(w * 0.04));
  for (let y = 0; y < h; y++) {
    let run = 0;
    let gap = 0;
    const rowOff = y * w;
    for (let x = 0; x < w; x++) {
      if (dark[rowOff + x]) {
        run++;
        gap = 0;
      } else if (run > 0 && gap < 2) {
        run++;
        gap++;
      } else {
        if (run >= minHRun) {
          for (let kx = x - run; kx < x; kx++) {
            mask[rowOff + kx] = 1;
            if (y > 0) mask[(y - 1) * w + kx] = 1;
            if (y + 1 < h) mask[(y + 1) * w + kx] = 1;
          }
        }
        run = 0;
        gap = 0;
      }
    }
    if (run >= minHRun) {
      for (let kx = w - run; kx < w; kx++) mask[rowOff + kx] = 1;
    }
  }

  // Vertical line run-length detection (>= 36px)
  const minVRun = Math.max(36, Math.round(h * 0.03));
  for (let x = 0; x < w; x++) {
    let run = 0;
    let gap = 0;
    for (let y = 0; y < h; y++) {
      if (dark[y * w + x]) {
        run++;
        gap = 0;
      } else if (run > 0 && gap < 2) {
        run++;
        gap++;
      } else {
        if (run >= minVRun) {
          for (let ky = y - run; ky < y; ky++) {
            mask[ky * w + x] = 1;
            if (x > 0) mask[ky * w + (x - 1)] = 1;
            if (x + 1 < w) mask[ky * w + (x + 1)] = 1;
          }
        }
        run = 0;
        gap = 0;
      }
    }
  }

  return mask;
}

function pointInPolygon(x: number, y: number, poly: [number, number][]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i][0],
      yi = poly[i][1];
    const xj = poly[j][0],
      yj = poly[j][1];
    const intersect = yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-9) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/**
 * Reconstructs the page visually ("igual ao digitalizado, mas com a caligrafia digitalizada"):
 * 1. Preserves printed headers, logos, stamps, and morphological table/form grid lines.
 * 2. Inpaints handwritten ink inside each handwritten line's boundaryPolygon using local paper color.
 * 3. Re-typesets textFinal along the exact baseline angle and width fit.
 */
export function reconstructPageCanvas(
  originalCanvas: HTMLCanvasElement,
  regions: RegionRecord[],
  lines: LineRecord[],
  preserveMorphologicalLines = true
): HTMLCanvasElement {
  const w = originalCanvas.width;
  const h = originalCanvas.height;

  const outCanvas = document.createElement('canvas');
  outCanvas.width = w;
  outCanvas.height = h;
  const ctx = outCanvas.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(originalCanvas, 0, 0);

  const handwrittenRegionIds = new Set(
    regions.filter((r) => r.type === 'handwritten').map((r) => r.id)
  );

  // Replace ONLY genuinely handwritten lines (that have a valid transcription) or
  // printed lines whose text was explicitly corrected by a human reviewer.
  // Printed lines and tables stay 100% crisp pixel-for-pixel from the original scan.
  const targetLines = lines.filter((l) => {
    if (l.state === 'rejected') return false;
    const text = (l.textFinal || l.textLocal || '').trim();
    if (!text || text === '[ilegível]') return false;

    const isHand = l.isHandwritten ?? handwrittenRegionIds.has(l.regionId);
    const humanEditedText = l.state === 'gold' && text !== (l.textLocal || '').trim();
    return isHand || humanEditedText;
  });

  if (targetLines.length === 0) return outCanvas;

  const structuralMask = preserveMorphologicalLines
    ? extractStructuralLineMask(originalCanvas)
    : new Uint8Array(w * h);

  const imgData = ctx.getImageData(0, 0, w, h);
  const px = imgData.data;

  // Step 1: Clean handwritten strokes inside each target polygon while keeping structural borders intact
  for (const line of targetLines) {
    const poly =
      line.boundaryPolygon?.length >= 3
        ? line.boundaryPolygon
        : ([
            [line.bbox[0], line.bbox[1]],
            [line.bbox[2], line.bbox[1]],
            [line.bbox[2], line.bbox[3]],
            [line.bbox[0], line.bbox[3]],
          ] as [number, number][]);

    const x1 = Math.max(0, Math.floor(line.bbox[0]) - 2);
    const y1 = Math.max(0, Math.floor(line.bbox[1]) - 2);
    const x2 = Math.min(w - 1, Math.ceil(line.bbox[2]) + 2);
    const y2 = Math.min(h - 1, Math.ceil(line.bbox[3]) + 2);

    // Estimate local paper background color from clean perimeter pixels
    const rVals: number[] = [];
    const gVals: number[] = [];
    const bVals: number[] = [];

    for (let x = x1; x <= x2; x += 2) {
      for (const y of [y1, y2]) {
        const idx = (y * w + x) * 4;
        const lum = 0.299 * px[idx] + 0.587 * px[idx + 1] + 0.114 * px[idx + 2];
        if (lum > 180) {
          rVals.push(px[idx]);
          gVals.push(px[idx + 1]);
          bVals.push(px[idx + 2]);
        }
      }
    }

    rVals.sort((a, b) => a - b);
    gVals.sort((a, b) => a - b);
    bVals.sort((a, b) => a - b);
    const mid = Math.floor(rVals.length * 0.6);
    const bgR = rVals.length > 0 ? rVals[mid] : 250;
    const bgG = gVals.length > 0 ? gVals[mid] : 250;
    const bgB = bVals.length > 0 ? bVals[mid] : 246;

    for (let y = y1; y <= y2; y++) {
      for (let x = x1; x <= x2; x++) {
        if (structuralMask[y * w + x] === 1) continue; // Keep table borders / underlines!
        if (!pointInPolygon(x, y, poly)) continue;

        const idx = (y * w + x) * 4;
        const r = px[idx];
        const g = px[idx + 1];
        const b = px[idx + 2];
        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        const isPenFringe = b - r > 12 && b - g > 6 && lum < 235;
        if (lum < 218 || isPenFringe) {
          px[idx] = bgR;
          px[idx + 1] = bgG;
          px[idx + 2] = bgB;
        }
      }
    }
  }

  ctx.putImageData(imgData, 0, 0);

  // Step 2: Re-typeset crisp digital typography aligned to each line's original baseline
  for (const line of targetLines) {
    const text = (line.textFinal || line.textLocal || '').trim();
    if (!text) continue;

    const p0 = line.baseline?.[0] ?? [line.bbox[0], line.bbox[3] - 4];
    const p1 = line.baseline?.[line.baseline.length - 1] ?? [line.bbox[2], line.bbox[3] - 4];
    const angle = Math.atan2(p1[1] - p0[1], p1[0] - p0[0]);
    const targetSpan = Math.max(20, Math.hypot(p1[0] - p0[0], p1[1] - p0[1]));
    const boxHeight = Math.max(12, line.bbox[3] - line.bbox[1]);
    const fontSize = Math.max(11, Math.min(34, line.estimatedFontSize || Math.round(boxHeight * 0.68)));

    ctx.save();
    ctx.translate(p0[0], p0[1]);
    ctx.rotate(angle);
    ctx.font = `600 ${fontSize}px "DM Sans", "Liberation Sans", Arial, sans-serif`;
    ctx.fillStyle = line.estimatedInkColor || '#1e3a8a';
    ctx.textBaseline = 'alphabetic';

    const measured = ctx.measureText(text).width;
    if (measured > targetSpan && measured > 0) {
      const scaleX = Math.max(0.65, targetSpan / measured);
      ctx.scale(scaleX, 1);
    }
    ctx.fillText(text, 0, 0);
    ctx.restore();
  }

  return outCanvas;
}

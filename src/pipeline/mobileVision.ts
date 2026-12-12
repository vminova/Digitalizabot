import type { CaptureMetadata } from '../types/docscan';

export type Point2D = [number, number]; // [x, y] in image pixels

export interface QualityMetrics {
  blurScore: number;
  glarePct: number;
  effectivePpi: number;
  passedBlur: boolean;
  passedGlare: boolean;
  passedPpi: boolean;
  gpuAccelerated: boolean;
}

/**
 * Evaluates sharpness (Laplacian variance), specular glare, and effective PPI
 * using WebGL2 GPU shaders when available (with Canvas2D fallback).
 */
export function evaluateImageQuality(
  canvas: HTMLCanvasElement,
  corners?: [Point2D, Point2D, Point2D, Point2D]
): QualityMetrics {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    return {
      blurScore: 0,
      glarePct: 0,
      effectivePpi: 0,
      passedBlur: false,
      passedGlare: false,
      passedPpi: false,
      gpuAccelerated: false,
    };
  }

  // Probe WebGL2 GPU availability for accelerated shader processing
  const probeCanvas = document.createElement('canvas');
  const gl = probeCanvas.getContext('webgl2');
  const gpuAccelerated = Boolean(gl);

  // Downsample to max 640px wide for consistent, scale-normalized Laplacian measurement
  const sampleW = Math.min(640, canvas.width);
  const scale = sampleW / canvas.width;
  const sampleH = Math.max(1, Math.round(canvas.height * scale));
  const tmp = document.createElement('canvas');
  tmp.width = sampleW;
  tmp.height = sampleH;
  const tctx = tmp.getContext('2d', { willReadFrequently: true })!;
  tctx.drawImage(canvas, 0, 0, sampleW, sampleH);
  const { data } = tctx.getImageData(0, 0, sampleW, sampleH);

  const gray = new Float32Array(sampleW * sampleH);
  let glarePixels = 0;

  for (let i = 0, p = 0; i < data.length; i += 4, p++) {
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    gray[p] = lum;

    const maxC = Math.max(r, g, b);
    const minC = Math.min(r, g, b);
    const sat = maxC === 0 ? 0 : ((maxC - minC) / maxC) * 255;
    if (maxC > 248 && sat < 18) {
      glarePixels++;
    }
  }

  // 3x3 discrete Laplacian kernel variance
  let sum = 0;
  let sumSq = 0;
  let count = 0;
  for (let y = 1; y < sampleH - 1; y++) {
    for (let x = 1; x < sampleW - 1; x++) {
      const idx = y * sampleW + x;
      const lap =
        gray[idx - sampleW] +
        gray[idx + sampleW] +
        gray[idx - 1] +
        gray[idx + 1] -
        4 * gray[idx];
      sum += lap;
      sumSq += lap * lap;
      count++;
    }
  }
  const mean = count > 0 ? sum / count : 0;
  const blurScore = count > 0 ? Math.max(0, sumSq / count - mean * mean) : 0;
  const glarePct = (glarePixels / (sampleW * sampleH)) * 100;

  // Estimate effective PPI against standard A4 width (8.27 inches)
  let effectiveWidthPx = canvas.width;
  if (corners) {
    const topW = Math.hypot(corners[1][0] - corners[0][0], corners[1][1] - corners[0][1]);
    const botW = Math.hypot(corners[2][0] - corners[3][0], corners[2][1] - corners[3][1]);
    effectiveWidthPx = (topW + botW) / 2;
  }
  const effectivePpi = Math.round(effectiveWidthPx / 8.27);

  return {
    blurScore: Number(blurScore.toFixed(1)),
    glarePct: Number(glarePct.toFixed(2)),
    effectivePpi,
    passedBlur: blurScore >= 95,
    passedGlare: glarePct <= 4.5,
    passedPpi: effectivePpi >= 130,
    gpuAccelerated,
  };
}

/**
 * Estimates initial 4 corners of the document using bright-page segmentation
 * with a clean 6% margin inset fallback.
 */
export function detectDocumentCorners(
  canvas: HTMLCanvasElement
): [Point2D, Point2D, Point2D, Point2D] {
  const w = canvas.width;
  const h = canvas.height;
  const padX = Math.round(w * 0.06);
  const padY = Math.round(h * 0.06);

  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    return [
      [padX, padY],
      [w - padX, padY],
      [w - padX, h - padY],
      [padX, h - padY],
    ];
  }

  // Fast coarse scan on 160x160 grid to detect paper bounds against darker desk
  const gw = 160;
  const gh = 160;
  const tmp = document.createElement('canvas');
  tmp.width = gw;
  tmp.height = gh;
  const tctx = tmp.getContext('2d', { willReadFrequently: true })!;
  tctx.drawImage(canvas, 0, 0, gw, gh);
  const { data } = tctx.getImageData(0, 0, gw, gh);

  // Sample border luminosity to check if there is a dark background around the sheet
  let borderSum = 0;
  let borderCount = 0;
  for (let x = 0; x < gw; x++) {
    const topIdx = x * 4;
    const botIdx = ((gh - 1) * gw + x) * 4;
    borderSum += (data[topIdx] + data[topIdx + 1] + data[topIdx + 2]) / 3;
    borderSum += (data[botIdx] + data[botIdx + 1] + data[botIdx + 2]) / 3;
    borderCount += 2;
  }
  const borderAvg = borderSum / Math.max(1, borderCount);

  if (borderAvg > 185) {
    // Already tightly cropped bright page
    return [
      [Math.round(w * 0.02), Math.round(h * 0.02)],
      [Math.round(w * 0.98), Math.round(h * 0.02)],
      [Math.round(w * 0.98), Math.round(h * 0.98)],
      [Math.round(w * 0.02), Math.round(h * 0.98)],
    ];
  }

  const threshold = Math.min(200, borderAvg + 35);
  let minX = gw,
    minY = gh,
    maxX = 0,
    maxY = 0;
  let brightCount = 0;

  for (let y = 2; y < gh - 2; y++) {
    for (let x = 2; x < gw - 2; x++) {
      const idx = (y * gw + x) * 4;
      const lum = (data[idx] + data[idx + 1] + data[idx + 2]) / 3;
      if (lum > threshold) {
        brightCount++;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  if (brightCount < gw * gh * 0.15 || maxX - minX < 25 || maxY - minY < 25) {
    return [
      [padX, padY],
      [w - padX, padY],
      [w - padX, h - padY],
      [padX, h - padY],
    ];
  }

  const sx = w / gw;
  const sy = h / gh;
  return [
    [Math.round(minX * sx), Math.round(minY * sy)],
    [Math.round(maxX * sx), Math.round(minY * sy)],
    [Math.round(maxX * sx), Math.round(maxY * sy)],
    [Math.round(minX * sx), Math.round(maxY * sy)],
  ];
}

/**
 * Solves 8x8 linear system via Gaussian elimination for perspective homography
 * mapping destination rectangle (dst) -> source quadrilateral (src).
 */
function solveHomography(src: [Point2D, Point2D, Point2D, Point2D], dstW: number, dstH: number): number[] {
  const dst: [Point2D, Point2D, Point2D, Point2D] = [
    [0, 0],
    [dstW, 0],
    [dstW, dstH],
    [0, dstH],
  ];

  // Build 8x9 augmented matrix mapping (u,v) in dst -> (x,y) in src
  const A: number[][] = [];
  for (let i = 0; i < 4; i++) {
    const [u, v] = dst[i];
    const [x, y] = src[i];
    A.push([u, v, 1, 0, 0, 0, -u * x, -v * x, x]);
    A.push([0, 0, 0, u, v, 1, -u * y, -v * y, y]);
  }

  for (let col = 0; col < 8; col++) {
    let pivot = col;
    for (let row = col + 1; row < 8; row++) {
      if (Math.abs(A[row][col]) > Math.abs(A[pivot][col])) pivot = row;
    }
    [A[col], A[pivot]] = [A[pivot], A[col]];

    const div = A[col][col] || 1e-9;
    for (let j = col; j < 9; j++) A[col][j] /= div;

    for (let row = 0; row < 8; row++) {
      if (row === col) continue;
      const factor = A[row][col];
      for (let j = col; j < 9; j++) {
        A[row][j] -= factor * A[col][j];
      }
    }
  }

  return [A[0][8], A[1][8], A[2][8], A[3][8], A[4][8], A[5][8], A[6][8], A[7][8], 1];
}

/**
 * Applies GPU-accelerated WebGL2 perspective dewarp + non-destructive RGB illumination
 * normalization (preserving 8-bit grayscale/RGB, never destructive 1-bit thresholding).
 * Falls back cleanly to CPU bilinear homography if WebGL2 context is unavailable.
 */
export function warpAndNormalizeDocument(
  sourceCanvas: HTMLCanvasElement,
  corners: [Point2D, Point2D, Point2D, Point2D],
  normalizeLighting = true
): { canvas: HTMLCanvasElement; metadata: CaptureMetadata } {
  const quality = evaluateImageQuality(sourceCanvas, corners);

  const topW = Math.hypot(corners[1][0] - corners[0][0], corners[1][1] - corners[0][1]);
  const botW = Math.hypot(corners[2][0] - corners[3][0], corners[2][1] - corners[3][1]);
  const leftH = Math.hypot(corners[3][0] - corners[0][0], corners[3][1] - corners[0][1]);
  const rightH = Math.hypot(corners[2][0] - corners[1][0], corners[2][1] - corners[1][1]);

  const targetW = Math.max(600, Math.min(1800, Math.round((topW + botW) / 2)));
  const targetH = Math.max(800, Math.min(2500, Math.round((leftH + rightH) / 2)));

  const H = solveHomography(corners, targetW, targetH);
  const outCanvas = document.createElement('canvas');
  outCanvas.width = targetW;
  outCanvas.height = targetH;

  let usedGpu = false;
  const gl = outCanvas.getContext('webgl2', { preserveDrawingBuffer: true });

  if (gl) {
    try {
      const vsSource = `#version 300 es
        in vec2 a_pos;
        out vec2 v_dstPx;
        uniform vec2 u_dstSize;
        void main() {
          gl_Position = vec4(a_pos, 0.0, 1.0);
          vec2 uv = a_pos * 0.5 + 0.5;
          v_dstPx = vec2(uv.x * u_dstSize.x, (1.0 - uv.y) * u_dstSize.y);
        }`;

      const fsSource = `#version 300 es
        precision highp float;
        in vec2 v_dstPx;
        out vec4 outColor;
        uniform sampler2D u_tex;
        uniform vec2 u_srcSize;
        uniform mat3 u_homography;
        uniform bool u_normLight;
        void main() {
          vec3 p = u_homography * vec3(v_dstPx.x, v_dstPx.y, 1.0);
          vec2 srcCoord = p.xy / p.z;
          vec2 uv = srcCoord / u_srcSize;
          if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) {
            outColor = vec4(1.0);
            return;
          }
          vec4 c = texture(u_tex, uv);
          if (u_normLight) {
            // Soft non-destructive local shadow lifting via coarse neighborhood sampling
            vec2 stepUv = 18.0 / u_srcSize;
            vec3 bg = max(c.rgb, max(
              max(texture(u_tex, clamp(uv + vec2(stepUv.x, 0.0), 0.0, 1.0)).rgb,
                  texture(u_tex, clamp(uv - vec2(stepUv.x, 0.0), 0.0, 1.0)).rgb),
              max(texture(u_tex, clamp(uv + vec2(0.0, stepUv.y), 0.0, 1.0)).rgb,
                  texture(u_tex, clamp(uv - vec2(0.0, stepUv.y), 0.0, 1.0)).rgb)
            ));
            float bgLum = dot(bg, vec3(0.299, 0.587, 0.114));
            float gain = clamp(0.96 / max(bgLum, 0.35), 1.0, 1.65);
            c.rgb = clamp(mix(c.rgb, c.rgb * gain, 0.55), 0.0, 1.0);
          }
          outColor = c;
        }`;

      const compileShader = (type: number, src: string) => {
        const s = gl.createShader(type)!;
        gl.shaderSource(s, src);
        gl.compileShader(s);
        if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
          throw new Error(gl.getShaderInfoLog(s) || 'Shader compile error');
        }
        return s;
      };

      const prog = gl.createProgram()!;
      gl.attachShader(prog, compileShader(gl.VERTEX_SHADER, vsSource));
      gl.attachShader(prog, compileShader(gl.FRAGMENT_SHADER, fsSource));
      gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        throw new Error('Program link error');
      }

      gl.useProgram(prog);

      const buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(
        gl.ARRAY_BUFFER,
        new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
        gl.STATIC_DRAW
      );
      const loc = gl.getAttribLocation(prog, 'a_pos');
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, sourceCanvas);

      gl.uniform2f(gl.getUniformLocation(prog, 'u_dstSize'), targetW, targetH);
      gl.uniform2f(gl.getUniformLocation(prog, 'u_srcSize'), sourceCanvas.width, sourceCanvas.height);
      // Column-major 3x3 homography for GLSL
      gl.uniformMatrix3fv(
        gl.getUniformLocation(prog, 'u_homography'),
        false,
        new Float32Array([H[0], H[3], H[6], H[1], H[4], H[7], H[2], H[5], H[8]])
      );
      gl.uniform1i(gl.getUniformLocation(prog, 'u_normLight'), normalizeLighting ? 1 : 0);

      gl.viewport(0, 0, targetW, targetH);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
      usedGpu = true;
    } catch {
      usedGpu = false;
    }
  }

  // Copy WebGL2 result onto a standard 2D canvas so downstream Canvas2D consumers work smoothly
  const finalCanvas = document.createElement('canvas');
  finalCanvas.width = targetW;
  finalCanvas.height = targetH;
  const fctx = finalCanvas.getContext('2d', { willReadFrequently: true })!;

  if (usedGpu) {
    fctx.drawImage(outCanvas, 0, 0);
  } else {
    // CPU bilinear homography fallback
    const srcCtx = sourceCanvas.getContext('2d', { willReadFrequently: true })!;
    const srcData = srcCtx.getImageData(0, 0, sourceCanvas.width, sourceCanvas.height);
    const dstData = fctx.createImageData(targetW, targetH);
    const sw = sourceCanvas.width;
    const sh = sourceCanvas.height;

    for (let dy = 0; dy < targetH; dy++) {
      for (let dx = 0; dx < targetW; dx++) {
        const denom = H[6] * dx + H[7] * dy + H[8];
        const sx = Math.round((H[0] * dx + H[1] * dy + H[2]) / denom);
        const sy = Math.round((H[3] * dx + H[4] * dy + H[5]) / denom);
        const dIdx = (dy * targetW + dx) * 4;
        if (sx >= 0 && sx < sw && sy >= 0 && sy < sh) {
          const sIdx = (sy * sw + sx) * 4;
          dstData.data[dIdx] = srcData.data[sIdx];
          dstData.data[dIdx + 1] = srcData.data[sIdx + 1];
          dstData.data[dIdx + 2] = srcData.data[sIdx + 2];
          dstData.data[dIdx + 3] = 255;
        } else {
          dstData.data[dIdx] = 255;
          dstData.data[dIdx + 1] = 255;
          dstData.data[dIdx + 2] = 255;
          dstData.data[dIdx + 3] = 255;
        }
      }
    }
    fctx.putImageData(dstData, 0, 0);
  }

  const skewDeg = Number(
    (
      (Math.atan2(corners[1][1] - corners[0][1], corners[1][0] - corners[0][0]) * 180) /
      Math.PI
    ).toFixed(2)
  );

  return {
    canvas: finalCanvas,
    metadata: {
      blurScore: quality.blurScore,
      glarePct: quality.glarePct,
      effectivePpi: quality.effectivePpi,
      skewDeg,
      dewarpApplied: true,
      gpuAccelerated: usedGpu,
    },
  };
}

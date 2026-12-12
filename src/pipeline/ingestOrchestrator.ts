import type {
  AppSettings,
  CaptureMetadata,
  CaptureSource,
  DocumentRecord,
  PageRecord,
} from '../types/docscan';
import {
  computeDHash,
  runPageOcrAndEscalation,
  sha256HexFromBuffer,
  sha256HexFromDataUrl,
} from './localPipeline';
import { processPdfFile } from './pdfProcessor';
import { reconstructPageCanvas } from './reconstruct';

function encodeCanvasCompact(canvas: HTMLCanvasElement): string {
  const webp = canvas.toDataURL('image/webp', 0.9);
  if (webp.startsWith('data:image/webp')) return webp;
  return canvas.toDataURL('image/jpeg', 0.9);
}

async function parseErrorMessage(resp: Response, fallback: string): Promise<string> {
  const contentType = resp.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    const data = await resp.json().catch(() => null);
    if (data?.error) return data.error;
  }
  const text = await resp.text().catch(() => '');
  if (resp.status === 413) {
    return 'Página demasiado grande para o limite HTTP (413). Reduz a resolução ou tenta novamente.';
  }
  return text ? `${fallback} (HTTP ${resp.status})` : `${fallback} (HTTP ${resp.status})`;
}

async function loadImageFileToCanvas(file: File): Promise<HTMLCanvasElement> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Não foi possível descodificar a imagem.'));
      el.src = url;
    });
    const canvas = document.createElement('canvas');
    const scale = img.naturalWidth > 1600 ? 1600 / img.naturalWidth : 1;
    canvas.width = Math.round(img.naturalWidth * scale);
    canvas.height = Math.round(img.naturalHeight * scale);
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas;
  } finally {
    URL.revokeObjectURL(url);
  }
}

export interface IngestOptions {
  file: File;
  captureSource: CaptureSource;
  schemaId?: string;
  strictOffline: boolean;
  settings: AppSettings;
  swtEnabled: boolean;
  captureMetadata?: CaptureMetadata;
  onProgress?: (msg: string) => void;
}

export async function ingestAndProcessDocument(
  opts: IngestOptions
): Promise<{ document: DocumentRecord; warnings: string[] }> {
  const { file, captureSource, schemaId, strictOffline, settings, swtEnabled, onProgress } = opts;
  const warnings: string[] = [];

  onProgress?.('A calcular hash SHA-256 e verificar cache...');
  const buf = await file.arrayBuffer();
  const docSha = await sha256HexFromBuffer(buf);

  // Step 1: Initialize document & check SHA-256 cache before OCR
  const initResp = await fetch('/api/documents/init', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      filename: file.name,
      sha256: docSha,
      captureSource,
      schemaId,
      strictOffline,
    }),
  });

  if (!initResp.ok) {
    throw new Error(await parseErrorMessage(initResp, 'Falha ao iniciar documento'));
  }

  const initData = (await initResp.json()) as {
    cacheHit: boolean;
    document: DocumentRecord;
  };

  if (initData.cacheHit) {
    return { document: initData.document, warnings };
  }

  const docId = initData.document.id;
  const isPdf = file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');

  const defaultMeta: CaptureMetadata = opts.captureMetadata ?? {
    blurScore: 220,
    glarePct: 0,
    effectivePpi: 240,
    skewDeg: 0,
    dewarpApplied: false,
    gpuAccelerated: false,
  };

  const uploadPagePayload = async (pagePayload: Record<string, unknown>) => {
    const resp = await fetch(`/api/documents/${docId}/pages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(pagePayload),
    });
    if (!resp.ok) {
      throw new Error(await parseErrorMessage(resp, 'Falha ao guardar página'));
    }
  };

  if (isPdf) {
    const pdfPages = await processPdfFile(file, settings.activeModelVersionId, onProgress);
    for (const p of pdfPages) {
      const pageId = crypto.randomUUID();
      const origUrl = encodeCanvasCompact(p.canvas);
      const pageSha = await sha256HexFromDataUrl(origUrl);
      const phash = computeDHash(p.canvas);

      if (p.kind === 'native') {
        onProgress?.(`A guardar página nativa ${p.pageNo} (sem OCR)...`);
        await uploadPagePayload({
          id: pageId,
          pageNo: p.pageNo,
          sha256: pageSha,
          phash,
          kind: 'native',
          width: p.width,
          height: p.height,
          captureMetadata: defaultMeta,
          originalImageDataUrl: origUrl,
          reconstructedImageDataUrl: origUrl,
          regions: p.nativeRegions,
          lines: p.nativeLines,
        });
      } else {
        const processed = await runPageOcrAndEscalation(
          pageId,
          p.canvas,
          settings,
          strictOffline,
          swtEnabled,
          onProgress
        );
        if (processed.aiError && !warnings.includes(processed.aiError)) {
          warnings.push(processed.aiError);
        }

        onProgress?.(`A reconstruir visualização digitalizada (página ${p.pageNo})...`);
        const reconCanvas = reconstructPageCanvas(
          p.canvas,
          processed.regions,
          processed.lines,
          settings.preserveMorphologicalLines
        );

        await uploadPagePayload({
          id: pageId,
          pageNo: p.pageNo,
          sha256: pageSha,
          phash,
          kind: 'scanned',
          width: p.width,
          height: p.height,
          captureMetadata: defaultMeta,
          originalImageDataUrl: origUrl,
          reconstructedImageDataUrl: encodeCanvasCompact(reconCanvas),
          regions: processed.regions,
          lines: processed.lines,
        });
      }
    }
  } else {
    onProgress?.('A carregar imagem e analisar regiões...');
    const canvas = await loadImageFileToCanvas(file);
    const pageId = crypto.randomUUID();
    const origUrl = encodeCanvasCompact(canvas);
    const pageSha = await sha256HexFromDataUrl(origUrl);
    const phash = computeDHash(canvas);

    const processed = await runPageOcrAndEscalation(
      pageId,
      canvas,
      settings,
      strictOffline,
      swtEnabled,
      onProgress
    );
    if (processed.aiError && !warnings.includes(processed.aiError)) {
      warnings.push(processed.aiError);
    }

    onProgress?.('A reconstruir documento com caligrafia digitalizada...');
    const reconCanvas = reconstructPageCanvas(
      canvas,
      processed.regions,
      processed.lines,
      settings.preserveMorphologicalLines
    );

    await uploadPagePayload({
      id: pageId,
      pageNo: 1,
      sha256: pageSha,
      phash,
      kind: 'scanned',
      width: canvas.width,
      height: canvas.height,
      captureMetadata: defaultMeta,
      originalImageDataUrl: origUrl,
      reconstructedImageDataUrl: encodeCanvasCompact(reconCanvas),
      regions: processed.regions,
      lines: processed.lines,
    });
  }

  onProgress?.('A extrair tabelas e campos estruturados...');
  const finResp = await fetch(`/api/documents/${docId}/finalize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ aiWarnings: warnings }),
  });
  if (!finResp.ok) {
    throw new Error(await parseErrorMessage(finResp, 'Falha ao finalizar documento'));
  }

  const document = (await finResp.json()) as DocumentRecord;
  return { document, warnings };
}

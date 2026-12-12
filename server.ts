import crypto from 'crypto';
import dotenv from 'dotenv';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import type {
  DocumentRecord,
  DocumentSchema,
  LineRecord,
  PageRecord,
} from './src/types/docscan.js';
import { transcribeLineCropWithGemini } from './server/gemini.js';
import { transcribeLineCropWithNemotron } from './server/openrouter.js';
import { inspectPII } from './server/privacy.js';
import {
  computeMetricsSummary,
  loadDb,
  resolveAssetPath,
  saveDataUrlAsset,
  saveDb,
} from './server/store.js';
import {
  buildTableCellsForRegion,
  extractFieldsFromPages,
  rebuildRegionNormalizedText,
  validateTypedField,
} from './server/structuring.js';

dotenv.config();

const PORT = Number(process.env.PORT ?? 3000);

function trigramSet(str: string): Set<string> {
  const norm = `  ${str.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')} `;
  const set = new Set<string>();
  for (let i = 0; i <= norm.length - 3; i++) {
    set.add(norm.slice(i, i + 3));
  }
  return set;
}

function trigramSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  const sa = trigramSet(a);
  const sb = trigramSet(b);
  let inter = 0;
  for (const t of sa) {
    if (sb.has(t)) inter++;
  }
  const union = sa.size + sb.size - inter;
  return union === 0 ? 0 : inter / union;
}

function recomputeDocumentDerivedData(doc: DocumentRecord, schemas: DocumentSchema[]): void {
  const schema = schemas.find((s) => s.id === doc.schemaId);

  for (const page of doc.pages) {
    for (const region of page.regions) {
      region.textNormalized = rebuildRegionNormalizedText(region, page.lines);
    }
    page.tableCells = page.regions
      .filter((r) => r.type === 'table')
      .flatMap((r) => buildTableCellsForRegion(r, page.lines));
  }

  doc.extractedFields = extractFieldsFromPages(doc.id, doc.pages, schema);

  // If a line maps to an invalid typed field (e.g., invalid NIF check digit), raise flag
  for (const field of doc.extractedFields) {
    if (!field.validationPassed && field.sourceLineIds.length > 0) {
      for (const lineId of field.sourceLineIds) {
        for (const page of doc.pages) {
          const line = page.lines.find((l) => l.id === lineId);
          if (line && line.state !== 'gold' && line.state !== 'rejected') {
            line.validationWarning = field.validationError;
            if (line.state === 'accepted') {
              line.state = 'conflict';
              line.reviewPriority = Math.max(line.reviewPriority, 0.92);
            }
          }
        }
      }
    }
  }

  const hasPending = doc.pages.some((p) =>
    p.lines.some((l) => l.state === 'conflict' || l.state === 'raw')
  );
  doc.status = hasPending ? 'needs_review' : 'verified';
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '50mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  app.get('/api/assets/:filename', (req, res) => {
    const filePath = resolveAssetPath(req.params.filename);
    if (!filePath) {
      return res.status(404).json({ error: 'Recurso não encontrado' });
    }
    return res.sendFile(filePath);
  });

  app.get('/api/metrics/summary', (_req, res) => {
    const db = loadDb();
    res.json({
      summary: computeMetricsSummary(db),
      aiCalls: db.aiCalls.slice(-50).reverse(),
      recentReviews: db.reviews.slice(-30).reverse(),
    });
  });

  app.get('/api/documents', (_req, res) => {
    const db = loadDb();
    const list = [...db.documents]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((doc) => ({
        ...doc,
        // Keep payload light on list view by omitting verbose line arrays unless needed
        pages: doc.pages.map((p) => ({
          ...p,
          linesCount: p.lines.length,
        })),
      }));
    res.json(list);
  });

  app.get('/api/documents/:id', (req, res) => {
    const db = loadDb();
    const doc = db.documents.find((d) => d.id === req.params.id);
    if (!doc) return res.status(404).json({ error: 'Documento não encontrado' });
    res.json(doc);
  });

  // Step 1 of chunked upload: initialize document & check SHA-256 cache
  app.post('/api/documents/init', (req, res) => {
    try {
      const db = loadDb();
      const { filename, sha256, captureSource, schemaId, strictOffline } = req.body as {
        filename: string;
        sha256: string;
        captureSource: DocumentRecord['captureSource'];
        schemaId?: string;
        strictOffline?: boolean;
      };

      if (!filename) {
        return res.status(400).json({ error: 'Nome do ficheiro em falta.' });
      }

      const activeModel = db.settings.activeModelVersionId;
      const cachedDoc = sha256
        ? db.documents.find(
            (d) =>
              d.sha256 === sha256 &&
              d.pages.length > 0 &&
              d.pages.every((p) =>
                p.lines.every((l) => l.modelVersionId === activeModel || l.state === 'gold')
              )
          )
        : undefined;

      if (cachedDoc) {
        return res.json({ cacheHit: true, document: { ...cachedDoc, cacheHit: true } });
      }

      const newDoc: DocumentRecord = {
        id: crypto.randomUUID(),
        filename,
        sha256: sha256 || '',
        captureSource: captureSource ?? 'digital_upload',
        schemaId: schemaId || undefined,
        strictOffline: Boolean(strictOffline ?? db.settings.strictOfflineDefault),
        status: 'processing',
        cacheHit: false,
        createdAt: new Date().toISOString(),
        pages: [],
        extractedFields: [],
      };

      db.documents.push(newDoc);
      saveDb(db);
      return res.status(201).json({ cacheHit: false, document: newDoc });
    } catch (err) {
      return res.status(500).json({
        error: err instanceof Error ? err.message : 'Erro interno ao iniciar documento.',
      });
    }
  });

  // Step 2 of chunked upload: append one processed page at a time
  app.post('/api/documents/:id/pages', (req, res) => {
    try {
      const db = loadDb();
      const doc = db.documents.find((d) => d.id === req.params.id);
      if (!doc) return res.status(404).json({ error: 'Documento não encontrado.' });

      const p = req.body as {
        id: string;
        pageNo: number;
        sha256: string;
        phash: string;
        kind: PageRecord['kind'];
        width: number;
        height: number;
        captureMetadata: PageRecord['captureMetadata'];
        originalImageDataUrl: string;
        reconstructedImageDataUrl?: string;
        regions: PageRecord['regions'];
        lines: Array<Omit<LineRecord, 'imageUrl'> & { imageDataUrl?: string }>;
      };

      if (!p || !p.originalImageDataUrl) {
        return res.status(400).json({ error: 'Dados da página incompletos.' });
      }

      const originalImageUrl = saveDataUrlAsset(p.originalImageDataUrl, `page_${p.pageNo}_orig`);
      const reconstructedImageUrl = p.reconstructedImageDataUrl
        ? saveDataUrlAsset(p.reconstructedImageDataUrl, `page_${p.pageNo}_recon`)
        : undefined;

      const lines: LineRecord[] = (p.lines ?? []).map((l) => {
        const { imageDataUrl, ...rest } = l;
        const imageUrl = imageDataUrl
          ? saveDataUrlAsset(imageDataUrl, `line_${l.id.slice(0, 8)}`)
          : undefined;
        return {
          ...rest,
          pageId: p.id,
          imageUrl,
        };
      });

      const storedPage: PageRecord = {
        id: p.id,
        documentId: doc.id,
        pageNo: p.pageNo,
        sha256: p.sha256,
        phash: p.phash,
        kind: p.kind,
        width: p.width,
        height: p.height,
        captureMetadata: p.captureMetadata,
        originalImageUrl,
        reconstructedImageUrl,
        status: 'ready',
        regions: (p.regions ?? []).map((r) => ({ ...r, pageId: p.id })),
        lines,
        tableCells: [],
      };

      doc.pages.push(storedPage);
      saveDb(db);
      return res.status(201).json({ pageId: storedPage.id });
    } catch (err) {
      return res.status(500).json({
        error: err instanceof Error ? err.message : 'Erro interno ao guardar página.',
      });
    }
  });

  // Step 3 of chunked upload: finalize tables, extracted schema fields, and document status
  app.post('/api/documents/:id/finalize', (req, res) => {
    try {
      const db = loadDb();
      const doc = db.documents.find((d) => d.id === req.params.id);
      if (!doc) return res.status(404).json({ error: 'Documento não encontrado.' });

      const { aiWarnings } = (req.body || {}) as { aiWarnings?: string[] };
      if (Array.isArray(aiWarnings) && aiWarnings.length > 0) {
        doc.aiWarnings = aiWarnings;
      }

      doc.pages.sort((a, b) => a.pageNo - b.pageNo);
      recomputeDocumentDerivedData(doc, db.schemas);
      saveDb(db);
      return res.json(doc);
    } catch (err) {
      return res.status(500).json({
        error: err instanceof Error ? err.message : 'Erro interno ao finalizar documento.',
      });
    }
  });

  app.post('/api/documents', (req, res) => {
    try {
      const db = loadDb();
      const payload = req.body as {
        filename: string;
        sha256: string;
        captureSource: DocumentRecord['captureSource'];
        schemaId?: string;
        strictOffline?: boolean;
        pages: Array<{
          id: string;
          pageNo: number;
          sha256: string;
          phash: string;
          kind: PageRecord['kind'];
          width: number;
          height: number;
          captureMetadata: PageRecord['captureMetadata'];
          originalImageDataUrl: string;
          reconstructedImageDataUrl?: string;
          regions: PageRecord['regions'];
          lines: Array<
            Omit<LineRecord, 'imageUrl'> & {
              imageDataUrl?: string;
            }
          >;
        }>;
      };

      if (!payload?.filename || !payload?.pages?.length) {
        return res.status(400).json({ error: 'Payload documental incompleto.' });
      }

      const activeModel = db.settings.activeModelVersionId;
      const cachedDoc = db.documents.find(
        (d) =>
          d.sha256 === payload.sha256 &&
          d.pages.every((p) => p.lines.every((l) => l.modelVersionId === activeModel || l.state === 'gold'))
      );
      if (cachedDoc && payload.sha256) {
        return res.json({ ...cachedDoc, cacheHit: true });
      }

      const docId = crypto.randomUUID();
      const now = new Date().toISOString();

      const storedPages: PageRecord[] = payload.pages.map((p) => {
        const originalImageUrl = saveDataUrlAsset(p.originalImageDataUrl, `page_${p.pageNo}_orig`);
        const reconstructedImageUrl = p.reconstructedImageDataUrl
          ? saveDataUrlAsset(p.reconstructedImageDataUrl, `page_${p.pageNo}_recon`)
          : undefined;

        const lines: LineRecord[] = p.lines.map((l) => {
          const { imageDataUrl, ...rest } = l;
          const imageUrl = imageDataUrl
            ? saveDataUrlAsset(imageDataUrl, `line_${l.id.slice(0, 8)}`)
            : undefined;
          return {
            ...rest,
            pageId: p.id,
            imageUrl,
          };
        });

        return {
          id: p.id,
          documentId: docId,
          pageNo: p.pageNo,
          sha256: p.sha256,
          phash: p.phash,
          kind: p.kind,
          width: p.width,
          height: p.height,
          captureMetadata: p.captureMetadata,
          originalImageUrl,
          reconstructedImageUrl,
          status: 'ready',
          regions: p.regions.map((r) => ({ ...r, pageId: p.id })),
          lines,
          tableCells: [],
        };
      });

      const newDoc: DocumentRecord = {
        id: docId,
        filename: payload.filename,
        sha256: payload.sha256,
        captureSource: payload.captureSource ?? 'digital_upload',
        schemaId: payload.schemaId || undefined,
        strictOffline: Boolean(payload.strictOffline ?? db.settings.strictOfflineDefault),
        status: 'processing',
        cacheHit: false,
        createdAt: now,
        pages: storedPages,
        extractedFields: [],
      };

      recomputeDocumentDerivedData(newDoc, db.schemas);
      db.documents.push(newDoc);
      saveDb(db);
      return res.status(201).json(newDoc);
    } catch (err) {
      return res.status(500).json({
        error: err instanceof Error ? err.message : 'Erro interno ao guardar documento.',
      });
    }
  });

  app.patch('/api/pages/:pageId/reconstructed', (req, res) => {
    const db = loadDb();
    const { reconstructedImageDataUrl } = req.body as { reconstructedImageDataUrl: string };
    if (!reconstructedImageDataUrl) {
      return res.status(400).json({ error: 'Imagem reconstruída em falta.' });
    }
    for (const doc of db.documents) {
      const page = doc.pages.find((p) => p.id === req.params.pageId);
      if (page) {
        page.reconstructedImageUrl = saveDataUrlAsset(
          reconstructedImageDataUrl,
          `page_${page.pageNo}_recon_${Date.now()}`
        );
        saveDb(db);
        return res.json({ reconstructedImageUrl: page.reconstructedImageUrl });
      }
    }
    return res.status(404).json({ error: 'Página não encontrada' });
  });

  app.delete('/api/documents/:id', (req, res) => {
    const db = loadDb();
    const idx = db.documents.findIndex((d) => d.id === req.params.id);
    if (idx === -1) return res.status(404).json({ error: 'Documento não encontrado' });
    db.documents.splice(idx, 1);
    db.goldenPages = db.goldenPages.filter((g) => g.documentId !== req.params.id);
    saveDb(db);
    res.json({ deleted: true });
  });

  // Server-side AI escalation endpoint (polygon-masked line crops ONLY)
  app.post('/api/ai/transcribe-line', async (req, res) => {
    const db = loadDb();
    const {
      lineId,
      documentId,
      maskedLineDataUrl,
      textLocalHint,
      adjacentLabelHint,
      strictOffline,
    } = req.body as {
      lineId: string;
      documentId?: string;
      maskedLineDataUrl: string;
      textLocalHint?: string;
      adjacentLabelHint?: string;
      strictOffline?: boolean;
    };

    if (!db.settings.aiEnabled || strictOffline) {
      return res.status(403).json({
        blocked: true,
        reason: 'Modo offline estrito ativo ou IA externa desativada nas definições.',
      });
    }

    // Daily budget check
    const todayPrefix = new Date().toISOString().slice(0, 10);
    const todayCost = db.aiCalls
      .filter((c) => c.createdAt.startsWith(todayPrefix))
      .reduce((sum, c) => sum + c.costEur, 0);
    if (todayCost >= db.settings.maxCostPerDayEur) {
      return res.status(429).json({
        blocked: true,
        reason: `Orçamento diário da IA externa atingido (€${db.settings.maxCostPerDayEur.toFixed(2)}).`,
      });
    }

    // PII Gate check before calling Gemini
    const pii = inspectPII([textLocalHint ?? '', adjacentLabelHint ?? ''], db.settings.piiGateEnabled);
    if (pii.blocked) {
      return res.status(200).json({
        piiBlocked: true,
        piiReasons: pii.reasons,
      });
    }

    const selectedProvider = db.settings.aiProvider ?? 'nemotron';
    const provider = selectedProvider === 'nemotron' ? 'openrouter-nemotron' : 'gemini';

    try {
      const result =
        selectedProvider === 'nemotron'
          ? await transcribeLineCropWithNemotron(maskedLineDataUrl, adjacentLabelHint)
          : await transcribeLineCropWithGemini(maskedLineDataUrl, adjacentLabelHint);
      const callRecord = {
        id: crypto.randomUUID(),
        lineId: lineId || crypto.randomUUID(),
        documentId: documentId || 'pending',
        provider,
        model: result.model,
        maskedPolygonUsed: true,
        tokensIn: result.tokensIn,
        tokensOut: result.tokensOut,
        costEur: result.costEur,
        latencyMs: result.latencyMs,
        createdAt: new Date().toISOString(),
      };
      db.aiCalls.push(callRecord);
      saveDb(db);
      return res.json({
        piiBlocked: false,
        provider,
        ...result,
      });
    } catch (err: any) {
      const rawMsg = err instanceof Error ? err.message : `Erro ao contactar ${provider}.`;
      const status = typeof err?.status === 'number' ? err.status : 502;
      const providerLabel = selectedProvider === 'nemotron' ? 'OpenRouter' : 'Gemini';
      if (status === 503) {
        return res.status(503).json({
          error: `${providerLabel} selecionado, mas a chave de API não está configurada nas Secrets do servidor.`,
        });
      }
      if (status === 402 || /insufficient credit|not enough credit|required credits/i.test(rawMsg)) {
        return res.status(402).json({
          error:
            'A chave OpenRouter não tem créditos pagos. A aplicação usa a variante gratuita (nemotron-3.5-super-vl:free); se o erro persistir, verifica se a chave permite modelos gratuitos.',
        });
      }
      if (status === 401 || /API_KEY_INVALID/i.test(rawMsg)) {
        return res.status(401).json({
          error: `A chave de ${providerLabel} é inválida. Verifica as Secrets do servidor.`,
        });
      }
      if (status === 403 || /PERMISSION_DENIED/i.test(rawMsg)) {
        return res.status(403).json({
          error: `A chave de ${providerLabel} não tem permissão para este pedido (modelo restrito ou rate limit do nível gratuito). Tenta de novo dentro de um minuto ou usa a variante gratuita.`,
        });
      }
      if (status === 429 || /RESOURCE_EXHAUSTED/i.test(rawMsg)) {
        return res.status(429).json({
          error: `Limite de utilização de ${providerLabel} atingido. Verifica o plano e a quota do provedor.`,
        });
      }
      if (status === 400) {
        return res.status(400).json({ error: `Pedido rejeitado por ${providerLabel}: ${rawMsg}` });
      }
      return res.status(502).json({ error: `Falha ao contactar ${providerLabel}: ${rawMsg}` });
    }
  });

  // Review queue ordered by active priority & grouped by cluster
  app.get('/api/review/next', (req, res) => {
    const db = loadDb();
    const docIdFilter = req.query.documentId as string | undefined;
    const items: Array<{
      line: LineRecord;
      documentId: string;
      filename: string;
      pageNo: number;
      captureSource: string;
      clusterSize: number;
    }> = [];

    for (const doc of db.documents) {
      if (docIdFilter && doc.id !== docIdFilter) continue;
      for (const page of doc.pages) {
        for (const line of page.lines) {
          if (line.state === 'conflict' || line.state === 'raw') {
            items.push({
              line,
              documentId: doc.id,
              filename: doc.filename,
              pageNo: page.pageNo,
              captureSource: doc.captureSource,
              clusterSize: 1,
            });
          }
        }
      }
    }

    // Group identical normalized local/AI suggestions into clusters for bulk review
    const clusterCounts = new Map<string, number>();
    for (const item of items) {
      const key = (item.line.textAi || item.line.textLocal || item.line.id).trim().toLowerCase();
      clusterCounts.set(key, (clusterCounts.get(key) ?? 0) + 1);
    }
    for (const item of items) {
      const key = (item.line.textAi || item.line.textLocal || item.line.id).trim().toLowerCase();
      item.clusterSize = clusterCounts.get(key) ?? 1;
    }

    items.sort((a, b) => b.line.reviewPriority - a.line.reviewPriority || b.clusterSize - a.clusterSize);
    res.json(items);
  });

  app.post('/api/lines/:id/review', (req, res) => {
    const db = loadDb();
    const { text, seconds = 0, applyCluster = false } = req.body as {
      text: string;
      seconds?: number;
      applyCluster?: boolean;
    };

    let targetDoc: DocumentRecord | null = null;
    let targetLine: LineRecord | null = null;

    for (const doc of db.documents) {
      for (const page of doc.pages) {
        const found = page.lines.find((l) => l.id === req.params.id);
        if (found) {
          targetDoc = doc;
          targetLine = found;
          break;
        }
      }
      if (targetLine) break;
    }

    if (!targetLine || !targetDoc) {
      return res.status(404).json({ error: 'Linha não encontrada' });
    }

    const now = new Date().toISOString();
    const textBefore = targetLine.textFinal || targetLine.textLocal;
    let bulkCount = 0;

    if (applyCluster && targetLine.clusterId) {
      for (const doc of db.documents) {
        let changedDoc = false;
        for (const page of doc.pages) {
          for (const line of page.lines) {
            if (
              line.clusterId === targetLine.clusterId &&
              (line.state === 'conflict' || line.state === 'raw')
            ) {
              line.textFinal = text;
              line.state = 'gold';
              line.validationWarning = undefined;
              line.updatedAt = now;
              bulkCount++;
              changedDoc = true;
            }
          }
        }
        if (changedDoc) recomputeDocumentDerivedData(doc, db.schemas);
      }
    } else {
      targetLine.textFinal = text;
      targetLine.state = 'gold';
      targetLine.validationWarning = undefined;
      targetLine.updatedAt = now;
      bulkCount = 1;
      recomputeDocumentDerivedData(targetDoc, db.schemas);
    }

    db.reviews.push({
      id: crypto.randomUUID(),
      lineId: targetLine.id,
      clusterId: targetLine.clusterId,
      textBefore,
      textAfter: text,
      bulkAppliedCount: bulkCount,
      seconds: Number(seconds.toFixed(2)),
      createdAt: now,
    });

    saveDb(db);
    return res.json({ updated: bulkCount, document: targetDoc });
  });

  app.post('/api/lines/:id/reject', (req, res) => {
    const db = loadDb();
    for (const doc of db.documents) {
      for (const page of doc.pages) {
        const line = page.lines.find((l) => l.id === req.params.id);
        if (line) {
          line.state = 'rejected';
          line.updatedAt = new Date().toISOString();
          recomputeDocumentDerivedData(doc, db.schemas);
          saveDb(db);
          return res.json({ rejected: true, document: doc });
        }
      }
    }
    return res.status(404).json({ error: 'Linha não encontrada' });
  });

  app.put('/api/documents/:id/schema', (req, res) => {
    const db = loadDb();
    const doc = db.documents.find((d) => d.id === req.params.id);
    if (!doc) return res.status(404).json({ error: 'Documento não encontrado' });
    const { schemaId } = req.body as { schemaId?: string };
    doc.schemaId = schemaId || undefined;
    recomputeDocumentDerivedData(doc, db.schemas);
    saveDb(db);
    return res.json(doc);
  });

  app.post('/api/documents/:id/dispatch-webhook', async (req, res) => {
    const db = loadDb();
    const doc = db.documents.find((d) => d.id === req.params.id);
    if (!doc) return res.status(404).json({ error: 'Documento não encontrado' });

    if (doc.status !== 'verified') {
      return res.status(409).json({
        error: 'Exportação externa bloqueada: existem linhas em conflito por validar.',
      });
    }

    const schema = db.schemas.find((s) => s.id === doc.schemaId);
    const payload = {
      event: 'docscan.document.verified',
      documentId: doc.id,
      filename: doc.filename,
      captureSource: doc.captureSource,
      schema: schema ? { id: schema.id, name: schema.name, version: schema.version } : null,
      fields: doc.extractedFields.map((f) => ({
        key: f.fieldKey,
        value: f.normalizedValue,
        rawText: f.rawText,
        validationPassed: f.validationPassed,
        sourceState: f.sourceState,
        confMin: f.confMin,
        sourceLineIds: f.sourceLineIds,
      })),
      tables: doc.pages.flatMap((p) =>
        p.regions
          .filter((r) => r.type === 'table')
          .map((r) => ({
            pageNo: p.pageNo,
            regionId: r.id,
            cells: p.tableCells.filter((c) => c.regionId === r.id),
          }))
      ),
      verifiedAt: new Date().toISOString(),
    };

    const targetUrl = (req.body as { webhookUrl?: string })?.webhookUrl || schema?.webhookUrl;
    if (!targetUrl) {
      return res.json({ dispatched: false, previewOnly: true, payload });
    }

    try {
      const resp = await fetch(targetUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      return res.json({ dispatched: resp.ok, status: resp.status, payload });
    } catch (err) {
      return res.status(502).json({
        error: err instanceof Error ? err.message : 'Falha ao enviar webhook',
        payload,
      });
    }
  });

  // Full-text + fuzzy trigram search across de-hyphenated regions & extracted fields
  app.get('/api/search', (req, res) => {
    const db = loadDb();
    const q = String(req.query.q ?? '').trim();
    if (!q) return res.json([]);

    const qNorm = q.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    const hits: Array<{
      documentId: string;
      filename: string;
      pageNo: number;
      regionId: string;
      regionType: string;
      snippet: string;
      score: number;
      captureSource: string;
    }> = [];

    for (const doc of db.documents) {
      for (const page of doc.pages) {
        for (const region of page.regions) {
          const text = region.textNormalized || '';
          if (!text) continue;
          const textNorm = text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
          const exact = textNorm.includes(qNorm);
          const sim = trigramSimilarity(textNorm, qNorm);
          // Also check word-level similarity for fuzzy OCR match
          const words = textNorm.split(/\s+/);
          const bestWordSim = Math.max(0, ...words.map((w) => trigramSimilarity(w, qNorm)));
          const score = exact ? 1.0 : Math.max(sim, bestWordSim);

          if (exact || score >= 0.32) {
            hits.push({
              documentId: doc.id,
              filename: doc.filename,
              pageNo: page.pageNo,
              regionId: region.id,
              regionType: region.type,
              snippet: text,
              score: Number(score.toFixed(2)),
              captureSource: doc.captureSource,
            });
          }
        }
      }
    }

    hits.sort((a, b) => b.score - a.score);
    res.json(hits.slice(0, 50));
  });

  // Schemas
  app.get('/api/schemas', (_req, res) => {
    res.json(loadDb().schemas);
  });

  app.post('/api/schemas', (req, res) => {
    const db = loadDb();
    const body = req.body as Omit<DocumentSchema, 'id' | 'version' | 'createdAt'>;
    const schema: DocumentSchema = {
      id: crypto.randomUUID(),
      name: body.name,
      version: 1,
      fieldsSpec: body.fieldsSpec ?? [],
      webhookUrl: body.webhookUrl,
      autoDispatchOnVerified: Boolean(body.autoDispatchOnVerified),
      createdAt: new Date().toISOString(),
    };
    db.schemas.push(schema);
    saveDb(db);
    res.status(201).json(schema);
  });

  // Golden Pages (strictly isolated from training)
  app.get('/api/golden/pages', (_req, res) => {
    res.json(loadDb().goldenPages);
  });

  app.post('/api/golden/pages', (req, res) => {
    const db = loadDb();
    const { pageId, documentId, tier = 'core', categoryTags = [] } = req.body as {
      pageId: string;
      documentId: string;
      tier?: 'core' | 'living';
      categoryTags?: string[];
    };
    const existingIdx = db.goldenPages.findIndex((g) => g.pageId === pageId);
    if (existingIdx !== -1) {
      db.goldenPages.splice(existingIdx, 1);
      saveDb(db);
      return res.json({ marked: false });
    }
    const doc = db.documents.find((d) => d.id === documentId);
    const page = doc?.pages.find((p) => p.id === pageId);
    if (!doc || !page) return res.status(404).json({ error: 'Página não encontrada' });

    const record = {
      id: crypto.randomUUID(),
      pageId,
      documentId,
      filename: doc.filename,
      pageNo: page.pageNo,
      tier,
      categoryTags,
      createdAt: new Date().toISOString(),
    };
    db.goldenPages.push(record);
    saveDb(db);
    return res.status(201).json({ marked: true, record });
  });

  // Models
  app.get('/api/models', (_req, res) => {
    res.json(loadDb().modelVersions);
  });

  app.post('/api/models/:id/promote', (req, res) => {
    const db = loadDb();
    const target = db.modelVersions.find((m) => m.id === req.params.id);
    if (!target) return res.status(404).json({ error: 'Modelo não encontrado' });
    db.modelVersions.forEach((m) => {
      m.promoted = m.id === target.id;
    });
    db.settings.activeModelVersionId = target.id;
    saveDb(db);
    res.json(target);
  });

  // Settings & Feature Flags
  app.get('/api/settings', (_req, res) => {
    const db = loadDb();
    res.json({ settings: db.settings, featureFlags: db.featureFlags });
  });

  app.put('/api/settings', (req, res) => {
    const db = loadDb();
    const { aiProvider, ...settingsPatch } = req.body;
    db.settings = {
      ...db.settings,
      ...settingsPatch,
      ...(aiProvider === 'gemini' || aiProvider === 'nemotron' ? { aiProvider } : {}),
    };
    saveDb(db);
    res.json(db.settings);
  });

  app.put('/api/feature-flags', (req, res) => {
    const db = loadDb();
    db.featureFlags = { ...db.featureFlags, ...req.body };
    saveDb(db);
    res.json(db.featureFlags);
  });

  // Utility endpoint for typed field validation preview
  app.post('/api/validate-field', (req, res) => {
    const { fieldType, rawText } = req.body as { fieldType: any; rawText: string };
    res.json(validateTypedField(fieldType, rawText));
  });

  // JSON error handler for /api/* routes (e.g., PayloadTooLargeError or unhandled route exceptions)
  app.use('/api', (err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status = err?.status || err?.statusCode || 500;
    const message =
      status === 413
        ? 'O tamanho do pedido excede o limite permitido.'
        : err?.message || 'Erro interno no servidor API.';
    res.status(status).json({ error: message });
  });

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get('*', (_req, res) => {
        res.sendFile(path.join(distDir, 'index.html'));
      });
    }
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`DocScan HTR server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer();

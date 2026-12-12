import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type {
  AICallRecord,
  AppSettings,
  DocumentRecord,
  DocumentSchema,
  FeatureFlags,
  GoldenPageRecord,
  MetricsSummary,
  ModelVersion,
  ReviewRecord,
} from '../src/types/docscan.js';

export interface DatabaseState {
  documents: DocumentRecord[];
  schemas: DocumentSchema[];
  aiCalls: AICallRecord[];
  reviews: ReviewRecord[];
  goldenPages: GoldenPageRecord[];
  modelVersions: ModelVersion[];
  settings: AppSettings;
  featureFlags: FeatureFlags;
}

const DATA_DIR = path.resolve(process.cwd(), '.data');
const ASSETS_DIR = path.join(DATA_DIR, 'assets');
const DB_PATH = path.join(DATA_DIR, 'docscan-db.json');

function ensureDirs(): void {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(ASSETS_DIR)) fs.mkdirSync(ASSETS_DIR, { recursive: true });
}

function defaultState(): DatabaseState {
  const baseModelId = 'model-kraken-pt-base-v1.1';
  const now = new Date().toISOString();
  return {
    documents: [],
    schemas: [
      {
        id: 'schema-ficha-geral',
        name: 'Ficha de Registo e Atendimento',
        version: 1,
        autoDispatchOnVerified: false,
        createdAt: now,
        fieldsSpec: [
          {
            key: 'nome_completo',
            label: 'Nome Completo',
            type: 'text',
            required: true,
            labelAliases: ['Nome', 'Requerente', 'Utente', 'Cliente'],
          },
          {
            key: 'nif',
            label: 'NIF',
            type: 'nif',
            required: true,
            labelAliases: ['Contribuinte', 'N.º Contribuinte', 'NIF/NIPC'],
          },
          {
            key: 'data_registo',
            label: 'Data',
            type: 'date',
            required: true,
            labelAliases: ['Data de Registo', 'Data Emissão', 'Data'],
          },
          {
            key: 'valor_total',
            label: 'Valor Total',
            type: 'decimal',
            required: false,
            labelAliases: ['Total', 'Montante', 'Importância', 'Valor'],
          },
          {
            key: 'iban',
            label: 'IBAN',
            type: 'iban',
            required: false,
            labelAliases: ['Conta Bancária', 'NIB/IBAN'],
          },
        ],
      },
      {
        id: 'schema-guia-fatura',
        name: 'Fatura / Guia de Remessa Mista',
        version: 1,
        autoDispatchOnVerified: false,
        createdAt: now,
        fieldsSpec: [
          {
            key: 'entidade',
            label: 'Entidade / Fornecedor',
            type: 'text',
            required: true,
            labelAliases: ['Fornecedor', 'Empresa', 'Destinatário'],
          },
          {
            key: 'nif',
            label: 'NIF',
            type: 'nif',
            required: true,
            labelAliases: ['NIF', 'NIPC', 'Contribuinte'],
          },
          {
            key: 'data_documento',
            label: 'Data',
            type: 'date',
            required: true,
            labelAliases: ['Data', 'Data Fatura'],
          },
          {
            key: 'total_eur',
            label: 'Total (€)',
            type: 'decimal',
            required: true,
            labelAliases: ['Total', 'Total a Pagar', 'Valor'],
          },
        ],
      },
    ],
    aiCalls: [],
    reviews: [],
    goldenPages: [],
    modelVersions: [
      {
        id: baseModelId,
        name: 'kraken-pt-base-v1.1 (OCR limpo + separação caligrafia)',
        engine: 'kraken+tesseract',
        cerGoldenCore: null,
        cerByType: {},
        trainedOnLines: 0,
        promoted: true,
        createdAt: now,
      },
    ],
    settings: {
      tHigh: 0.85,
      tLow: 0.55,
      agreeEditDistance: 0.15,
      aiEnabled: true,
      aiProvider: 'nemotron',
      strictOfflineDefault: false,
      piiGateEnabled: true,
      maxCostPerDayEur: 5.0,
      preserveMorphologicalLines: true,
      inpaintMethod: 'telea_median',
      activeModelVersionId: baseModelId,
    },
    featureFlags: {
      kenlm: false,
      conformal: false,
      mbr_fusion: false,
      swt_classifier: true,
      confident_learning: true,
      active_selection: true,
      mobile_gpu_shaders: true,
    },
  };
}

let stateCache: DatabaseState | null = null;

export function loadDb(): DatabaseState {
  ensureDirs();
  if (stateCache) return stateCache;
  if (fs.existsSync(DB_PATH)) {
    try {
      const raw = fs.readFileSync(DB_PATH, 'utf-8');
      const parsed = JSON.parse(raw) as DatabaseState;
      if (!parsed.settings?.aiProvider) {
        parsed.settings.aiProvider = 'nemotron';
        saveDb(parsed);
      }
      // Upgrade legacy v1 default model pointer so improved pipeline bypasses stale v1 caches
      if (parsed.settings?.activeModelVersionId === 'model-kraken-pt-base-v1') {
        const nextId = 'model-kraken-pt-base-v1.1';
        parsed.settings.activeModelVersionId = nextId;
        if (!parsed.modelVersions.some((m) => m.id === nextId)) {
          parsed.modelVersions.forEach((m) => {
            m.promoted = false;
          });
          parsed.modelVersions.unshift({
            id: nextId,
            name: 'kraken-pt-base-v1.1 (OCR limpo + separação caligrafia)',
            engine: 'kraken+tesseract',
            cerGoldenCore: null,
            cerByType: {},
            trainedOnLines: 0,
            promoted: true,
            createdAt: new Date().toISOString(),
          });
        }
        saveDb(parsed);
      }
      stateCache = parsed;
      return stateCache;
    } catch {
      stateCache = defaultState();
      saveDb(stateCache);
      return stateCache;
    }
  }
  stateCache = defaultState();
  saveDb(stateCache);
  return stateCache;
}

export function saveDb(next: DatabaseState): void {
  ensureDirs();
  stateCache = next;
  const tmpPath = `${DB_PATH}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(next, null, 2), 'utf-8');
  fs.renameSync(tmpPath, DB_PATH);
}

export function saveDataUrlAsset(dataUrl: string, prefix: string): string {
  ensureDirs();
  const match = /^data:image\/(png|jpeg|jpg|webp);base64,(.+)$/i.exec(dataUrl);
  if (!match) {
    return dataUrl;
  }
  const ext = match[1].toLowerCase() === 'jpeg' ? 'jpg' : match[1].toLowerCase();
  const buffer = Buffer.from(match[2], 'base64');
  const hash = crypto.createHash('sha256').update(buffer).digest('hex').slice(0, 16);
  const filename = `${prefix}_${hash}.${ext}`;
  const fullPath = path.join(ASSETS_DIR, filename);
  if (!fs.existsSync(fullPath)) {
    fs.writeFileSync(fullPath, buffer);
  }
  return `/api/assets/${filename}`;
}

export function resolveAssetPath(filename: string): string | null {
  const safeName = path.basename(filename);
  const fullPath = path.join(ASSETS_DIR, safeName);
  if (!fs.existsSync(fullPath)) return null;
  return fullPath;
}

export function computeMetricsSummary(db: DatabaseState): MetricsSummary {
  const allLines = db.documents.flatMap((d) => d.pages.flatMap((p) => p.lines));
  const totalLines = allLines.length;
  const accepted = allLines.filter((l) => l.state === 'accepted').length;
  const silver = allLines.filter((l) => l.state === 'silver').length;
  const gold = allLines.filter((l) => l.state === 'gold').length;
  const conflictCount = allLines.filter((l) => l.state === 'conflict' || l.state === 'raw').length;

  const todayPrefix = new Date().toISOString().slice(0, 10);
  const todaysCalls = db.aiCalls.filter((c) => c.createdAt.startsWith(todayPrefix));
  const aiCostTodayEur = todaysCalls.reduce((sum, c) => sum + c.costEur, 0);
  const avgLatencyMs =
    db.aiCalls.length > 0
      ? Math.round(db.aiCalls.reduce((sum, c) => sum + c.latencyMs, 0) / db.aiCalls.length)
      : 0;
  const avgReviewSeconds =
    db.reviews.length > 0
      ? Number((db.reviews.reduce((sum, r) => sum + r.seconds, 0) / db.reviews.length).toFixed(1))
      : 0;

  return {
    totalDocuments: db.documents.length,
    totalPages: db.documents.reduce((acc, d) => acc + d.pages.length, 0),
    totalLines,
    autoAcceptedPct: totalLines > 0 ? Number(((accepted / totalLines) * 100).toFixed(1)) : 0,
    silverPct: totalLines > 0 ? Number(((silver / totalLines) * 100).toFixed(1)) : 0,
    goldPct: totalLines > 0 ? Number(((gold / totalLines) * 100).toFixed(1)) : 0,
    conflictCount,
    aiCallsToday: todaysCalls.length,
    aiCostTodayEur: Number(aiCostTodayEur.toFixed(5)),
    avgReviewSeconds,
    avgLatencyMs,
  };
}

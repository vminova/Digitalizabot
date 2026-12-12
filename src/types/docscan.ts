export type CaptureSource = 'scanner' | 'mobile_camera' | 'digital_upload';

export type PageKind = 'native' | 'scanned';

export type RegionType = 'printed' | 'handwritten' | 'table' | 'figure';

export type LineState = 'raw' | 'accepted' | 'silver' | 'conflict' | 'gold' | 'rejected';

export type DocumentStatus = 'processing' | 'needs_review' | 'verified' | 'failed';

export type FieldType = 'text' | 'date' | 'nif' | 'iban' | 'decimal' | 'boolean';

export interface CaptureMetadata {
  blurScore: number;
  glarePct: number;
  effectivePpi: number;
  skewDeg: number;
  dewarpApplied: boolean;
  gpuAccelerated: boolean;
}

export interface LineRecord {
  id: string;
  regionId: string;
  pageId: string;
  bbox: [number, number, number, number]; // [x1, y1, x2, y2] in page px
  baseline: [number, number][]; // polyline [[x,y], ...]
  boundaryPolygon: [number, number][];
  estimatedFontSize: number;
  estimatedInkColor: string;
  imageUrl?: string;
  imageSha256: string;
  imagePhash: string;
  inkDensity: number;
  textLocal: string;
  confRaw: number;
  confCalibrated: number;
  textAi?: string;
  confAi?: number;
  textFinal: string;
  state: LineState;
  isHandwritten?: boolean;
  isInformativeSilver: boolean;
  labelNoiseScore?: number;
  noiseFiltered?: boolean;
  reviewPriority: number;
  clusterId?: string;
  modelVersionId: string;
  aiProvider?: string;
  piiBlocked: boolean;
  piiReasons?: string[];
  validationWarning?: string;
  createdAt: string;
  updatedAt: string;
}

export interface RegionRecord {
  id: string;
  pageId: string;
  type: RegionType;
  classifierConf: number;
  bbox: [number, number, number, number];
  readingOrder: number;
  textNormalized: string;
}

export interface TableCellRecord {
  id: string;
  regionId: string;
  pageId: string;
  rowIdx: number;
  colIdx: number;
  bbox: [number, number, number, number];
  lineIds: string[];
  textValue: string;
  confMin: number;
  verified: boolean;
}

export interface SchemaFieldSpec {
  key: string;
  label: string;
  type: FieldType;
  required: boolean;
  labelAliases: string[];
}

export interface DocumentSchema {
  id: string;
  name: string;
  version: number;
  fieldsSpec: SchemaFieldSpec[];
  webhookUrl?: string;
  autoDispatchOnVerified: boolean;
  createdAt: string;
}

export interface ExtractedFieldRecord {
  id: string;
  documentId: string;
  pageId: string;
  schemaId: string;
  fieldKey: string;
  label: string;
  fieldType: FieldType;
  rawText: string;
  normalizedValue: string | number | boolean | null;
  validationPassed: boolean;
  validationError?: string;
  sourceLineIds: string[];
  sourceState: LineState;
  confMin: number;
  updatedAt: string;
}

export interface PageRecord {
  id: string;
  documentId: string;
  pageNo: number;
  sha256: string;
  phash: string;
  kind: PageKind;
  width: number;
  height: number;
  captureMetadata: CaptureMetadata;
  originalImageUrl: string;
  reconstructedImageUrl?: string;
  status: 'ready' | 'processing' | 'error';
  regions: RegionRecord[];
  lines: LineRecord[];
  tableCells: TableCellRecord[];
}

export interface DocumentRecord {
  id: string;
  filename: string;
  sha256: string;
  captureSource: CaptureSource;
  schemaId?: string;
  strictOffline: boolean;
  status: DocumentStatus;
  cacheHit: boolean;
  aiWarnings?: string[];
  createdAt: string;
  pages: PageRecord[];
  extractedFields: ExtractedFieldRecord[];
}

export interface AICallRecord {
  id: string;
  lineId: string;
  documentId: string;
  provider: string;
  model: string;
  maskedPolygonUsed: boolean;
  tokensIn: number;
  tokensOut: number;
  costEur: number;
  latencyMs: number;
  createdAt: string;
}

export interface ReviewRecord {
  id: string;
  lineId: string;
  clusterId?: string;
  textBefore: string;
  textAfter: string;
  bulkAppliedCount: number;
  seconds: number;
  createdAt: string;
}

export interface GoldenPageRecord {
  id: string;
  pageId: string;
  documentId: string;
  filename: string;
  pageNo: number;
  tier: 'core' | 'living';
  categoryTags: string[];
  createdAt: string;
}

export interface ModelVersion {
  id: string;
  name: string;
  engine: string;
  cerGoldenCore: number | null;
  cerByType: Record<string, number>;
  trainedOnLines: number;
  promoted: boolean;
  createdAt: string;
}

export interface AppSettings {
  tHigh: number;
  tLow: number;
  agreeEditDistance: number;
  aiEnabled: boolean;
  aiProvider: 'gemini' | 'nemotron';
  strictOfflineDefault: boolean;
  piiGateEnabled: boolean;
  maxCostPerDayEur: number;
  preserveMorphologicalLines: boolean;
  inpaintMethod: 'telea_median' | 'paper_fill';
  activeModelVersionId: string;
}

export interface FeatureFlags {
  kenlm: boolean;
  conformal: boolean;
  mbr_fusion: boolean;
  swt_classifier: boolean;
  confident_learning: boolean;
  active_selection: boolean;
  mobile_gpu_shaders: boolean;
}

export interface MetricsSummary {
  totalDocuments: number;
  totalPages: number;
  totalLines: number;
  autoAcceptedPct: number;
  silverPct: number;
  goldPct: number;
  conflictCount: number;
  aiCallsToday: number;
  aiCostTodayEur: number;
  avgReviewSeconds: number;
  avgLatencyMs: number;
}

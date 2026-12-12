import React, { useEffect, useState } from 'react';
import {
  Camera,
  CheckSquare,
  Database,
  FileSearch,
  FileText,
  FolderOpen,
  LayoutDashboard,
  Plus,
  Settings as SettingsIcon,
  Sliders,
  Trash2,
  Upload,
} from 'lucide-react';
import type {
  AICallRecord,
  AppSettings,
  DocumentRecord,
  DocumentSchema,
  FeatureFlags,
  GoldenPageRecord,
  MetricsSummary,
  ModelVersion,
} from './types/docscan';
import { DocumentViewer } from './components/DocumentViewer';
import { MobileScanner } from './components/MobileScanner';
import { ReviewQueue } from './components/ReviewQueue';
import { ingestAndProcessDocument } from './pipeline/ingestOrchestrator';
import { createMixedSampleDocumentFile } from './pipeline/sampleGenerator';

type NavTab =
  | 'dashboard'
  | 'upload'
  | 'document'
  | 'review'
  | 'schemas'
  | 'search'
  | 'settings';

const NAV_ITEMS: Array<{ id: NavTab; label: string; icon: React.ComponentType<{ className?: string }> }> = [
  { id: 'dashboard', label: 'Painel', icon: LayoutDashboard },
  { id: 'upload', label: 'Digitalizar', icon: Upload },
  { id: 'document', label: 'Documento', icon: FileText },
  { id: 'review', label: 'Revisão', icon: CheckSquare },
  { id: 'schemas', label: 'Esquemas', icon: Database },
  { id: 'search', label: 'Pesquisa', icon: FileSearch },
  { id: 'settings', label: 'Modelos & Definições', icon: SettingsIcon },
];

export default function App() {
  const [activeTab, setActiveTab] = useState<NavTab>('dashboard');
  const [documents, setDocuments] = useState<DocumentRecord[]>([]);
  const [selectedDoc, setSelectedDoc] = useState<DocumentRecord | null>(null);
  const [schemas, setSchemas] = useState<DocumentSchema[]>([]);
  const [goldenPages, setGoldenPages] = useState<GoldenPageRecord[]>([]);
  const [models, setModels] = useState<ModelVersion[]>([]);
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [featureFlags, setFeatureFlags] = useState<FeatureFlags | null>(null);
  const [metrics, setMetrics] = useState<MetricsSummary | null>(null);
  const [aiCalls, setAiCalls] = useState<AICallRecord[]>([]);

  // Upload & Capture states
  const [captureTab, setCaptureTab] = useState<'scanner' | 'mobile'>('scanner');
  const [selectedSchemaId, setSelectedSchemaId] = useState<string>('schema-ficha-geral');
  const [strictOffline, setStrictOffline] = useState(false);
  const [processingMsg, setProcessingMsg] = useState<string | null>(null);
  const [uploadWarnings, setUploadWarnings] = useState<string[]>([]);
  const [uploadError, setUploadError] = useState<string | null>(null);

  // Search states
  const [searchQuery, setSearchQuery] = useState('');
  const [searchHits, setSearchHits] = useState<any[]>([]);
  const [searching, setSearching] = useState(false);

  // New Schema builder states
  const [newSchemaName, setNewSchemaName] = useState('');
  const [newSchemaFieldsText, setNewSchemaFieldsText] = useState(
    'Nome Completo | nome_completo | text | Nome, Requerente\nNIF | nif | nif | NIF, Contribuinte\nData | data | date | Data'
  );
  const [newSchemaWebhook, setNewSchemaWebhook] = useState('');

  const refreshAll = async () => {
    const [docsResp, schemasResp, goldenResp, modelsResp, settingsResp, metricsResp] =
      await Promise.all([
        fetch('/api/documents'),
        fetch('/api/schemas'),
        fetch('/api/golden/pages'),
        fetch('/api/models'),
        fetch('/api/settings'),
        fetch('/api/metrics/summary'),
      ]);

    if (docsResp.ok) setDocuments(await docsResp.json());
    if (schemasResp.ok) setSchemas(await schemasResp.json());
    if (goldenResp.ok) setGoldenPages(await goldenResp.json());
    if (modelsResp.ok) setModels(await modelsResp.json());
    if (settingsResp.ok) {
      const s = await settingsResp.json();
      setSettings(s.settings);
      setFeatureFlags(s.featureFlags);
      setStrictOffline(s.settings.strictOfflineDefault);
    }
    if (metricsResp.ok) {
      const m = await metricsResp.json();
      setMetrics(m.summary);
      setAiCalls(m.aiCalls || []);
    }
  };

  useEffect(() => {
    refreshAll();
  }, []);

  const openDocument = async (id: string) => {
    const resp = await fetch(`/api/documents/${id}`);
    if (resp.ok) {
      const fullDoc = (await resp.json()) as DocumentRecord;
      setSelectedDoc(fullDoc);
      setActiveTab('document');
    }
  };

  const handleDeleteDocument = async (id: string) => {
    const resp = await fetch(`/api/documents/${id}`, { method: 'DELETE' });
    if (resp.ok) {
      if (selectedDoc?.id === id) setSelectedDoc(null);
      await refreshAll();
    }
  };

  const processFile = async (
    file: File,
    captureSource: DocumentRecord['captureSource'],
    captureMetadata?: any
  ) => {
    if (!settings) return;
    setUploadError(null);
    setUploadWarnings([]);
    setProcessingMsg('A iniciar pipeline de extração...');
    try {
      const { document, warnings } = await ingestAndProcessDocument({
        file,
        captureSource,
        schemaId: selectedSchemaId || undefined,
        strictOffline,
        settings,
        swtEnabled: featureFlags?.swt_classifier ?? true,
        captureMetadata,
        onProgress: (msg) => setProcessingMsg(msg),
      });
      setUploadWarnings(warnings);
      setSelectedDoc(document);
      await refreshAll();
      setActiveTab('document');
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : 'Falha ao processar o documento.');
    } finally {
      setProcessingMsg(null);
    }
  };

  const handleFileDropOrInput = async (files: FileList | null) => {
    const file = files?.[0];
    if (!file) return;
    const isPdf = file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
    await processFile(file, isPdf ? 'scanner' : 'digital_upload');
  };

  const handleGenerateSample = async (kind: 'ficha' | 'fatura') => {
    const sampleFile = await createMixedSampleDocumentFile(kind);
    const autoSchema = kind === 'ficha' ? 'schema-ficha-geral' : 'schema-guia-fatura';
    setSelectedSchemaId(autoSchema);
    await processFile(sampleFile, 'scanner');
  };

  const handleSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!searchQuery.trim()) return;
    setSearching(true);
    try {
      const resp = await fetch(`/api/search?q=${encodeURIComponent(searchQuery.trim())}`);
      if (resp.ok) setSearchHits(await resp.json());
    } finally {
      setSearching(false);
    }
  };

  const handleCreateSchema = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newSchemaName.trim()) return;
    const fieldsSpec = newSchemaFieldsText
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const [label, key, type, aliases] = line.split('|').map((p) => p.trim());
        return {
          label: label || key || 'Campo',
          key: key || 'campo',
          type: (type as any) || 'text',
          required: false,
          labelAliases: aliases ? aliases.split(',').map((a) => a.trim()) : [],
        };
      });

    const resp = await fetch('/api/schemas', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: newSchemaName.trim(),
        fieldsSpec,
        webhookUrl: newSchemaWebhook.trim() || undefined,
        autoDispatchOnVerified: false,
      }),
    });
    if (resp.ok) {
      setNewSchemaName('');
      setNewSchemaWebhook('');
      await refreshAll();
    }
  };

  const saveSettings = async (patch: Partial<AppSettings>) => {
    const resp = await fetch('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    if (resp.ok) {
      setSettings(await resp.json());
    }
  };

  const toggleFeatureFlag = async (key: keyof FeatureFlags) => {
    if (!featureFlags) return;
    const next = { ...featureFlags, [key]: !featureFlags[key] };
    const resp = await fetch('/api/feature-flags', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(next),
    });
    if (resp.ok) setFeatureFlags(await resp.json());
  };

  const activeTitle = NAV_ITEMS.find((n) => n.id === activeTab)?.label ?? 'Painel';

  return (
    <div className="min-h-screen flex bg-slate-50 text-slate-900">
      {/* Left Workspace Sidebar */}
      <aside className="hidden md:flex md:w-60 md:flex-col border-r border-slate-200 bg-white shrink-0">
        <div className="px-5 py-4 border-b border-slate-200">
          <button
            type="button"
            onClick={() => setActiveTab('dashboard')}
            className="text-lg font-bold tracking-tight text-slate-900 whitespace-nowrap"
          >
            DocScan HTR
          </button>
        </div>

        <nav className="flex-1 px-3 py-4 space-y-1">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            const badge =
              item.id === 'review' && metrics && metrics.conflictCount > 0
                ? metrics.conflictCount
                : null;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveTab(item.id)}
                className={`w-full flex items-center justify-between px-3 py-2 text-sm font-medium rounded-md transition-colors whitespace-nowrap ${
                  active
                    ? 'bg-slate-100 text-blue-800'
                    : 'text-slate-600 hover:bg-slate-50 hover:text-slate-900'
                }`}
              >
                <span className="inline-flex items-center gap-2.5">
                  <Icon className="w-4 h-4 shrink-0" />
                  <span>{item.label}</span>
                </span>
                {badge !== null && (
                  <span className="font-mono text-xs text-amber-700 tabular-nums">{badge}</span>
                )}
              </button>
            );
          })}
        </nav>

        <div className="px-4 py-3 border-t border-slate-200 text-xs text-slate-500 space-y-1">
          <div>Privacidade: {strictOffline ? 'Offline estrito' : 'Recortes mascarados'}</div>
          <div className="font-mono tabular-nums">
            Custo hoje: €{(metrics?.aiCostTodayEur ?? 0).toFixed(4)}
          </div>
        </div>
      </aside>

      {/* Main Column */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* Top Bar Contract */}
        <header className="bg-white border-b border-slate-200 px-4 sm:px-6 py-3.5 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <span className="md:hidden font-bold text-slate-900 whitespace-nowrap">DocScan HTR</span>
            <span className="hidden sm:inline text-sm font-medium text-slate-500 whitespace-nowrap truncate">
              Arquivo / {activeTitle}
            </span>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            <button
              type="button"
              onClick={() => setActiveTab('upload')}
              className="inline-flex items-center gap-1.5 px-3 sm:px-3.5 py-2 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-md transition-colors whitespace-nowrap shrink-0"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Digitalizar</span>
              <span className="hidden sm:inline">Documento</span>
            </button>
          </div>
        </header>

        {/* Mobile Nav Strip */}
        <div className="md:hidden flex items-center gap-1 overflow-x-auto bg-white border-b border-slate-200 px-3 py-2">
          {NAV_ITEMS.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setActiveTab(item.id)}
              className={`px-3 py-1.5 text-xs font-medium rounded-md whitespace-nowrap shrink-0 ${
                activeTab === item.id ? 'bg-slate-900 text-white' : 'text-slate-600'
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>

        {/* Main Viewport */}
        <main className="flex-1 p-6 max-w-[1360px] w-full mx-auto space-y-6">
          {/* 1. DASHBOARD */}
          {activeTab === 'dashboard' && (
            <div className="space-y-6">
              <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
                <div className="bg-white border border-slate-200 rounded-lg p-4">
                  <div className="text-xs text-slate-500">Documentos Processados</div>
                  <div className="text-2xl font-semibold text-slate-900 mt-1 tabular-nums">
                    {metrics?.totalDocuments ?? 0}
                  </div>
                  <div className="text-xs text-slate-500 mt-1 tabular-nums">
                    {metrics?.totalPages ?? 0} páginas · {metrics?.totalLines ?? 0} linhas
                  </div>
                </div>

                <div className="bg-white border border-slate-200 rounded-lg p-4">
                  <div className="text-xs text-slate-500">Automático vs Silver vs Gold</div>
                  <div className="text-2xl font-semibold text-slate-900 mt-1 tabular-nums">
                    {metrics?.autoAcceptedPct ?? 0}%
                  </div>
                  <div className="text-xs text-slate-500 mt-1 tabular-nums">
                    Silver {metrics?.silverPct ?? 0}% · Gold {metrics?.goldPct ?? 0}%
                  </div>
                </div>

                <div className="bg-white border border-slate-200 rounded-lg p-4">
                  <div className="text-xs text-slate-500">Fila de Conflitos</div>
                  <div className="text-2xl font-semibold text-amber-700 mt-1 tabular-nums">
                    {metrics?.conflictCount ?? 0}
                  </div>
                  <div className="text-xs text-slate-500 mt-1 tabular-nums">
                    Tempo médio revisão: {metrics?.avgReviewSeconds ?? 0}s
                  </div>
                </div>

                <div className="bg-white border border-slate-200 rounded-lg p-4">
                  <div className="text-xs text-slate-500">Chamadas IA Externa (Hoje)</div>
                  <div className="text-2xl font-semibold text-slate-900 mt-1 tabular-nums">
                    €{(metrics?.aiCostTodayEur ?? 0).toFixed(4)}
                  </div>
                  <div className="text-xs text-slate-500 mt-1 tabular-nums">
                    {metrics?.aiCallsToday ?? 0} recortes · {metrics?.avgLatencyMs ?? 0} ms
                  </div>
                </div>
              </div>

              {/* Documents List */}
              <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
                <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between">
                  <h2 className="text-sm font-semibold text-slate-900">Documentos Recentes</h2>
                  <button
                    type="button"
                    onClick={() => setActiveTab('upload')}
                    className="text-xs font-medium text-blue-700 hover:underline whitespace-nowrap"
                  >
                    Novo envio
                  </button>
                </div>

                {documents.length === 0 ? (
                  <div className="p-10 text-center space-y-3">
                    <FolderOpen className="w-8 h-8 text-slate-400 mx-auto" />
                    <div className="text-sm font-medium text-slate-800">
                      Ainda não existem documentos digitalizados
                    </div>
                    <p className="text-xs text-slate-500 max-w-md mx-auto">
                      Carrega um PDF/imagem, fotografa uma folha com a câmara móvel ou gera um documento misto de exemplo para ver a reconstrução visual e extração estruturada.
                    </p>
                    <button
                      type="button"
                      onClick={() => setActiveTab('upload')}
                      className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-md"
                    >
                      Começar Agora
                    </button>
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-sm">
                      <thead className="bg-slate-50 border-b border-slate-200 text-xs text-slate-600">
                        <tr>
                          <th className="text-left px-4 py-2.5 font-medium">Documento</th>
                          <th className="text-left px-4 py-2.5 font-medium">Fonte</th>
                          <th className="text-right px-4 py-2.5 font-medium">Páginas</th>
                          <th className="text-left px-4 py-2.5 font-medium">Estado</th>
                          <th className="text-right px-4 py-2.5 font-medium">Ações</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {documents.map((doc) => (
                          <tr key={doc.id} className="hover:bg-slate-50 transition-colors">
                            <td className="px-4 py-2.5 font-medium text-slate-900">
                              <button
                                type="button"
                                onClick={() => openDocument(doc.id)}
                                className="hover:text-blue-700 text-left"
                              >
                                {doc.filename}
                              </button>
                            </td>
                            <td className="px-4 py-2.5 text-xs text-slate-600">
                              {doc.captureSource === 'mobile_camera'
                                ? 'Câmara Móvel'
                                : doc.captureSource === 'scanner'
                                ? 'Scanner'
                                : 'Upload Digital'}
                            </td>
                            <td className="px-4 py-2.5 text-right font-mono text-xs tabular-nums text-slate-700">
                              {doc.pages.length}
                            </td>
                            <td className="px-4 py-2.5 text-xs">
                              <span
                                className={
                                  doc.status === 'verified'
                                    ? 'text-emerald-700 font-medium'
                                    : 'text-amber-700 font-medium'
                                }
                              >
                                {doc.status === 'verified' ? 'Verificado' : 'Requer revisão'}
                              </span>
                            </td>
                            <td className="px-4 py-2.5 text-right space-x-3">
                              <button
                                type="button"
                                onClick={() => openDocument(doc.id)}
                                className="text-xs font-medium text-blue-700 hover:underline"
                              >
                                Abrir Viewer
                              </button>
                              <button
                                type="button"
                                onClick={() => handleDeleteDocument(doc.id)}
                                aria-label="Eliminar documento"
                                className="text-slate-400 hover:text-red-600 inline-flex align-middle"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              {/* AI Calls Audit Log */}
              {aiCalls.length > 0 && (
                <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
                  <div className="px-4 py-3 border-b border-slate-200">
                    <h2 className="text-sm font-semibold text-slate-900">
                      Registo RGPD de Chamadas Externas (Recortes Poligonais)
                    </h2>
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs">
                      <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                        <tr>
                          <th className="text-left px-4 py-2 font-medium">Modelo</th>
                          <th className="text-left px-4 py-2 font-medium">Envio</th>
                          <th className="text-right px-4 py-2 font-medium">Tokens (In/Out)</th>
                          <th className="text-right px-4 py-2 font-medium">Latência</th>
                          <th className="text-right px-4 py-2 font-medium">Custo</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 font-mono tabular-nums">
                        {aiCalls.slice(0, 10).map((c) => (
                          <tr key={c.id}>
                            <td className="px-4 py-2 text-slate-800">{c.model}</td>
                            <td className="px-4 py-2 font-sans text-slate-600">
                              {c.maskedPolygonUsed ? 'Recorte mascarado' : 'Recorte'}
                            </td>
                            <td className="px-4 py-2 text-right text-slate-600">
                              {c.tokensIn} / {c.tokensOut}
                            </td>
                            <td className="px-4 py-2 text-right text-slate-600">{c.latencyMs} ms</td>
                            <td className="px-4 py-2 text-right text-slate-800">
                              €{c.costEur.toFixed(6)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* 2. UPLOAD & MOBILE CAPTURE */}
          {activeTab === 'upload' && (
            <div className="space-y-5">
              {/* Pipeline Configuration Strip */}
              <div className="bg-white border border-slate-200 rounded-lg p-4 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
                <div className="grid grid-cols-2 sm:inline-flex items-center gap-1 p-1 bg-slate-100 rounded-md border border-slate-200 w-full lg:w-auto">
                  <button
                    type="button"
                    onClick={() => setCaptureTab('scanner')}
                    className={`inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap ${
                      captureTab === 'scanner'
                        ? 'bg-white text-slate-900 shadow-sm'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    <Upload className="w-3.5 h-3.5 shrink-0" />
                    <span>Upload PDF / Img</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setCaptureTab('mobile')}
                    className={`inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap ${
                      captureTab === 'mobile'
                        ? 'bg-white text-slate-900 shadow-sm'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    <Camera className="w-3.5 h-3.5 shrink-0" />
                    <span>Câmara Móvel</span>
                  </button>
                </div>

                <div className="flex flex-wrap items-center gap-4 text-xs">
                  <div className="flex items-center gap-2">
                    <span className="text-slate-600">Esquema:</span>
                    <select
                      value={selectedSchemaId}
                      onChange={(e) => setSelectedSchemaId(e.target.value)}
                      className="px-2.5 py-1.5 border border-slate-300 rounded-md bg-white text-slate-800"
                    >
                      <option value="">Extração livre + tabelas</option>
                      {schemas.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name}
                        </option>
                      ))}
                    </select>
                  </div>

                  <label className="inline-flex items-center gap-2 cursor-pointer text-slate-700">
                    <input
                      type="checkbox"
                      checked={strictOffline}
                      onChange={(e) => setStrictOffline(e.target.checked)}
                      className="rounded border-slate-300"
                    />
                    <span>Modo Offline Estrito (sem IA externa)</span>
                  </label>
                </div>
              </div>

              {processingMsg && (
                <div className="p-4 bg-blue-50 border border-blue-200 rounded-lg text-sm text-blue-900 font-medium">
                  {processingMsg}
                </div>
              )}

              {uploadError && (
                <div className="p-4 bg-red-50 border border-red-200 rounded-lg text-sm text-red-800">
                  {uploadError}
                </div>
              )}

              {uploadWarnings.length > 0 && (
                <div className="p-4 bg-amber-50 border border-amber-200 rounded-lg text-xs text-amber-800 space-y-1">
                  <div className="font-semibold">Avisos durante a escalada:</div>
                  {uploadWarnings.map((w, i) => (
                    <div key={i}>{w}</div>
                  ))}
                </div>
              )}

              {captureTab === 'scanner' ? (
                <div className="bg-white border border-slate-200 rounded-lg p-6 space-y-6">
                  <label
                    onDragOver={(e) => e.preventDefault()}
                    onDrop={(e) => {
                      e.preventDefault();
                      handleFileDropOrInput(e.dataTransfer.files);
                    }}
                    className="block border-2 border-dashed border-slate-300 hover:border-blue-500 rounded-lg p-10 text-center cursor-pointer transition-colors bg-slate-50/50"
                  >
                    <Upload className="w-8 h-8 text-slate-400 mx-auto mb-3" />
                    <div className="text-sm font-semibold text-slate-900">
                      Arrasta um PDF (nativo ou digitalizado) ou imagem (PNG/JPG)
                    </div>
                    <p className="text-xs text-slate-500 mt-1">
                      Páginas com texto nativo saltam o OCR automaticamente. Manuscritos são segmentados por polígono de baseline e reconstruídos com tipografia digital.
                    </p>
                    <input
                      type="file"
                      accept=".pdf,image/*"
                      className="hidden"
                      disabled={Boolean(processingMsg)}
                      onChange={(e) => handleFileDropOrInput(e.target.files)}
                    />
                  </label>

                  <div className="border-t border-slate-200 pt-5 space-y-3">
                    <div className="text-xs font-semibold text-slate-700">
                      Ou testar de imediato com documentos mistos (impresso + tabela + caligrafia):
                    </div>
                    <div className="flex flex-wrap gap-3">
                      <button
                        type="button"
                        disabled={Boolean(processingMsg)}
                        onClick={() => handleGenerateSample('ficha')}
                        className="px-4 py-2 text-xs font-medium text-slate-800 bg-white border border-slate-300 hover:bg-slate-50 rounded-md transition-colors"
                      >
                        Gerar &amp; Processar: Ficha de Atendimento Mista
                      </button>
                      <button
                        type="button"
                        disabled={Boolean(processingMsg)}
                        onClick={() => handleGenerateSample('fatura')}
                        className="px-4 py-2 text-xs font-medium text-slate-800 bg-white border border-slate-300 hover:bg-slate-50 rounded-md transition-colors"
                      >
                        Gerar &amp; Processar: Guia de Remessa com Tabela
                      </button>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="bg-white border border-slate-200 rounded-lg p-6">
                  <MobileScanner
                    busy={Boolean(processingMsg)}
                    onCaptureReady={(file, metadata) =>
                      processFile(file, 'mobile_camera', metadata)
                    }
                  />
                </div>
              )}
            </div>
          )}

          {/* 3. DOCUMENT VIEWER */}
          {activeTab === 'document' && (
            <div>
              {selectedDoc ? (
                <DocumentViewer
                  document={selectedDoc}
                  schemas={schemas}
                  goldenPages={goldenPages}
                  settings={settings!}
                  onDocumentUpdated={(updated) => {
                    setSelectedDoc(updated);
                    refreshAll();
                  }}
                  onGoldenChanged={refreshAll}
                />
              ) : (
                <div className="bg-white border border-slate-200 rounded-lg p-10 text-center space-y-3">
                  <div className="text-sm font-medium text-slate-800">
                    Nenhum documento selecionado
                  </div>
                  <p className="text-xs text-slate-500">
                    Seleciona um documento no Painel ou carrega um novo ficheiro em Digitalizar.
                  </p>
                  <button
                    type="button"
                    onClick={() => setActiveTab('upload')}
                    className="px-4 py-2 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-md"
                  >
                    Digitalizar Documento
                  </button>
                </div>
              )}
            </div>
          )}

          {/* 4. REVIEW QUEUE */}
          {activeTab === 'review' && settings && (
            <ReviewQueue
              settings={settings}
              onReviewedDocument={(doc) => {
                if (selectedDoc?.id === doc.id) setSelectedDoc(doc);
                refreshAll();
              }}
              onGoToUpload={() => setActiveTab('upload')}
            />
          )}

          {/* 5. SCHEMAS */}
          {activeTab === 'schemas' && (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
              <div className="lg:col-span-7 space-y-4">
                <div className="bg-white border border-slate-200 rounded-lg divide-y divide-slate-200">
                  <div className="px-4 py-3">
                    <h2 className="text-sm font-semibold text-slate-900">
                      Esquemas de Dados Estruturados
                    </h2>
                  </div>
                  {schemas.map((s) => (
                    <div key={s.id} className="p-4 space-y-2">
                      <div className="flex items-center justify-between">
                        <span className="text-sm font-semibold text-slate-900">{s.name}</span>
                        <span className="text-xs font-mono text-slate-500">v{s.version}</span>
                      </div>
                      <div className="text-xs text-slate-600 flex flex-wrap gap-x-3 gap-y-1">
                        {s.fieldsSpec.map((f) => (
                          <span key={f.key}>
                            {f.label} <span className="font-mono text-slate-400">({f.type})</span>
                          </span>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              <form
                onSubmit={handleCreateSchema}
                className="lg:col-span-5 bg-white border border-slate-200 rounded-lg p-5 space-y-4"
              >
                <h3 className="text-sm font-semibold text-slate-900">Novo Esquema de Extração</h3>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Nome do Esquema
                  </label>
                  <input
                    type="text"
                    required
                    value={newSchemaName}
                    onChange={(e) => setNewSchemaName(e.target.value)}
                    placeholder="Ex.: Auto de Vistoria"
                    className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Campos (Label | key | tipo | sinónimos)
                  </label>
                  <textarea
                    rows={5}
                    value={newSchemaFieldsText}
                    onChange={(e) => setNewSchemaFieldsText(e.target.value)}
                    className="w-full px-3 py-2 text-xs font-mono border border-slate-300 rounded-md"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Webhook de Saída (opcional)
                  </label>
                  <input
                    type="url"
                    value={newSchemaWebhook}
                    onChange={(e) => setNewSchemaWebhook(e.target.value)}
                    placeholder="https://erp.exemplo.pt/api/ingest"
                    className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md"
                  />
                </div>
                <button
                  type="submit"
                  className="w-full px-4 py-2 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-md"
                >
                  Guardar Esquema
                </button>
              </form>
            </div>
          )}

          {/* 6. SEARCH */}
          {activeTab === 'search' && (
            <div className="space-y-4 max-w-4xl">
              <form onSubmit={handleSearch} className="flex gap-2">
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Pesquisar texto completo ou aproximado (tolerante a erros de OCR)..."
                  className="flex-1 px-3.5 py-2.5 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
                <button
                  type="submit"
                  disabled={searching}
                  className="px-5 py-2.5 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-md whitespace-nowrap shrink-0"
                >
                  {searching ? 'A pesquisar...' : 'Pesquisar'}
                </button>
              </form>

              <div className="bg-white border border-slate-200 rounded-lg divide-y divide-slate-100">
                {searchHits.length === 0 ? (
                  <div className="p-8 text-center text-xs text-slate-500">
                    Introduz um termo (ex.: nome, código ou palavra do documento) para pesquisar com índice trigrama.
                  </div>
                ) : (
                  searchHits.map((hit, idx) => (
                    <button
                      key={`${hit.regionId}-${idx}`}
                      type="button"
                      onClick={() => openDocument(hit.documentId)}
                      className="w-full text-left p-4 hover:bg-slate-50 transition-colors space-y-1"
                    >
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-semibold text-blue-700">{hit.filename}</span>
                        <span className="font-mono text-slate-500 tabular-nums">
                          Pág. {hit.pageNo} · Similaridade {(hit.score * 100).toFixed(0)}%
                        </span>
                      </div>
                      <p className="text-sm text-slate-800 line-clamp-2">{hit.snippet}</p>
                    </button>
                  ))
                )}
              </div>
            </div>
          )}

          {/* 7. SETTINGS, MODELS & GOLDEN SET */}
          {activeTab === 'settings' && settings && featureFlags && (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
              <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
                <div className="flex items-center gap-2 border-b border-slate-200 pb-3">
                  <Sliders className="w-4 h-4 text-slate-600" />
                  <h2 className="text-sm font-semibold text-slate-900">
                    Limiares, IA Externa &amp; Reconstrução
                  </h2>
                </div>

                <div className="grid grid-cols-2 gap-4 text-xs">
                  <div className="col-span-2">
                    <label className="block text-slate-600 mb-1" htmlFor="ai-provider">
                      Provedor da IA externa
                    </label>
                    <select
                      id="ai-provider"
                      value={settings.aiProvider}
                      onChange={(e) =>
                        saveSettings({ aiProvider: e.target.value as AppSettings['aiProvider'] })
                      }
                      className="w-full px-3 py-1.5 border border-slate-300 rounded-md bg-white"
                    >
                      <option value="gemini">Google Gemini</option>
                      <option value="nemotron">NVIDIA Nemotron via OpenRouter</option>
                    </select>
                    <p className="mt-1 text-slate-500">
                      A chave do provedor fica apenas no servidor; as chamadas enviam recortes mascarados.
                    </p>
                  </div>
                  <div>
                    <label className="block text-slate-600 mb-1">Limiar Aceitação (T_high)</label>
                    <input
                      type="number"
                      step="0.05"
                      min="0.5"
                      max="0.99"
                      value={settings.tHigh}
                      onChange={(e) => saveSettings({ tHigh: Number(e.target.value) })}
                      className="w-full px-3 py-1.5 font-mono border border-slate-300 rounded-md"
                    />
                  </div>
                  <div>
                    <label className="block text-slate-600 mb-1">Limite Diário IA (€)</label>
                    <input
                      type="number"
                      step="0.5"
                      min="0"
                      value={settings.maxCostPerDayEur}
                      onChange={(e) => saveSettings({ maxCostPerDayEur: Number(e.target.value) })}
                      className="w-full px-3 py-1.5 font-mono border border-slate-300 rounded-md"
                    />
                  </div>
                </div>

                <div className="space-y-2.5 text-xs pt-1">
                  <label className="flex items-center justify-between cursor-pointer">
                    <span className="text-slate-700">Ativar escalada para IA externa (recortes)</span>
                    <input
                      type="checkbox"
                      checked={settings.aiEnabled}
                      onChange={(e) => saveSettings({ aiEnabled: e.target.checked })}
                      className="rounded border-slate-300"
                    />
                  </label>
                  <label className="flex items-center justify-between cursor-pointer">
                    <span className="text-slate-700">Gate local de PII (NIF, IBAN, CC, e-mail)</span>
                    <input
                      type="checkbox"
                      checked={settings.piiGateEnabled}
                      onChange={(e) => saveSettings({ piiGateEnabled: e.target.checked })}
                      className="rounded border-slate-300"
                    />
                  </label>
                  <label className="flex items-center justify-between cursor-pointer">
                    <span className="text-slate-700">
                      Preservar bordas de tabelas e sublinhados na reconstrução
                    </span>
                    <input
                      type="checkbox"
                      checked={settings.preserveMorphologicalLines}
                      onChange={(e) =>
                        saveSettings({ preserveMorphologicalLines: e.target.checked })
                      }
                      className="rounded border-slate-300"
                    />
                  </label>
                </div>

                <div className="border-t border-slate-200 pt-4 space-y-2">
                  <h3 className="text-xs font-semibold text-slate-800">
                    Feature Flags (Módulos de Ablation)
                  </h3>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
                    {(Object.keys(featureFlags) as Array<keyof FeatureFlags>).map((flag) => (
                      <label
                        key={flag}
                        className="flex items-center justify-between p-2 border border-slate-200 rounded cursor-pointer hover:bg-slate-50"
                      >
                        <span className="font-mono text-slate-700">{flag}</span>
                        <input
                          type="checkbox"
                          checked={featureFlags[flag]}
                          onChange={() => toggleFeatureFlag(flag)}
                          className="rounded border-slate-300"
                        />
                      </label>
                    ))}
                  </div>
                </div>
              </div>

              <div className="space-y-6">
                <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-3">
                  <h2 className="text-sm font-semibold text-slate-900">Versões de Modelo</h2>
                  <div className="divide-y divide-slate-100 border border-slate-200 rounded-md">
                    {models.map((m) => (
                      <div key={m.id} className="p-3 flex items-center justify-between gap-3 text-xs">
                        <div>
                          <div className="font-medium text-slate-900">{m.name}</div>
                          <div className="text-slate-500 font-mono mt-0.5">
                            {m.engine} · {m.promoted ? 'Ativo em produção' : 'Arquivo'}
                          </div>
                        </div>
                        {!m.promoted && (
                          <button
                            type="button"
                            onClick={async () => {
                              await fetch(`/api/models/${m.id}/promote`, { method: 'POST' });
                              refreshAll();
                            }}
                            className="px-3 py-1 text-xs font-medium border border-slate-300 rounded hover:bg-slate-50"
                          >
                            Promover
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                </div>

                <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-3">
                  <h2 className="text-sm font-semibold text-slate-900">
                    Golden Set (Isolado do Treino)
                  </h2>
                  {goldenPages.length === 0 ? (
                    <p className="text-xs text-slate-500">
                      Ainda não existem páginas marcadas como Golden Set. Abre um documento e clica em &ldquo;Marcar Golden&rdquo;.
                    </p>
                  ) : (
                    <div className="divide-y divide-slate-100 border border-slate-200 rounded-md text-xs">
                      {goldenPages.map((g) => (
                        <div key={g.id} className="px-3 py-2 flex items-center justify-between">
                          <span className="font-medium text-slate-800">
                            {g.filename} · Pág. {g.pageNo}
                          </span>
                          <span className="font-mono text-slate-500">{g.tier}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
        </main>
      </div>
    </div>
  );
}

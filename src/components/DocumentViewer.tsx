import React, { useMemo, useState } from 'react';
import {
  Bookmark,
  Check,
  Download,
  ExternalLink,
  FileSpreadsheet,
  FileText,
  Layers,
  Send,
  ShieldAlert,
  SplitSquareHorizontal,
} from 'lucide-react';
import type {
  AppSettings,
  DocumentRecord,
  DocumentSchema,
  GoldenPageRecord,
  LineRecord,
  LineState,
} from '../types/docscan';
import {
  exportDocumentPdf,
  exportFullJson,
  exportMarkdown,
  exportStructuredJson,
  exportTablesCsv,
} from '../pipeline/pdfExport';
import { reconstructPageCanvas } from '../pipeline/reconstruct';

interface DocumentViewerProps {
  document: DocumentRecord;
  schemas: DocumentSchema[];
  goldenPages: GoldenPageRecord[];
  settings: AppSettings;
  onDocumentUpdated: (doc: DocumentRecord) => void;
  onGoldenChanged: () => void;
}

type ViewMode = 'reconstructed' | 'original' | 'compare';
type InspectorTab = 'lines' | 'structured' | 'export';

const STATE_META: Record<LineState, { label: string; stroke: string; textCls: string }> = {
  accepted: { label: 'Aceite', stroke: '#15803d', textCls: 'text-emerald-700' },
  silver: { label: 'Silver (IA)', stroke: '#1d4ed8', textCls: 'text-blue-700' },
  conflict: { label: 'Conflito', stroke: '#b45309', textCls: 'text-amber-700' },
  gold: { label: 'Validado', stroke: '#6d28d9', textCls: 'text-violet-700' },
  raw: { label: 'Pendente', stroke: '#64748b', textCls: 'text-slate-600' },
  rejected: { label: 'Rejeitado', stroke: '#b91c1c', textCls: 'text-red-700' },
};

export const DocumentViewer: React.FC<DocumentViewerProps> = ({
  document: doc,
  schemas,
  goldenPages,
  settings,
  onDocumentUpdated,
  onGoldenChanged,
}) => {
  const [pageIdx, setPageIdx] = useState(0);
  const [viewMode, setViewMode] = useState<ViewMode>('reconstructed');
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('lines');
  const [sliderPct, setSliderPct] = useState(50);
  const [selectedLineId, setSelectedLineId] = useState<string | null>(null);
  const [editingText, setEditingText] = useState('');
  const [savingLine, setSavingLine] = useState(false);
  const [webhookStatus, setWebhookStatus] = useState<string | null>(null);
  const [exportBusy, setExportBusy] = useState<string | null>(null);

  const page = doc.pages[pageIdx] ?? doc.pages[0];
  const isGolden = page ? goldenPages.some((g) => g.pageId === page.id) : false;

  const selectedLine: LineRecord | undefined = useMemo(
    () => page?.lines.find((l) => l.id === selectedLineId),
    [page, selectedLineId]
  );

  const handleSelectLine = (line: LineRecord) => {
    setSelectedLineId(line.id);
    setEditingText(line.textFinal || line.textLocal || '');
  };

  const regenerateReconstructedAsset = async (updatedDoc: DocumentRecord, targetPageId: string) => {
    const targetPage = updatedDoc.pages.find((p) => p.id === targetPageId);
    if (!targetPage) return updatedDoc;

    const img = new Image();
    img.crossOrigin = 'anonymous';
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('Falha ao carregar imagem original para reconstrução.'));
      img.src = targetPage.originalImageUrl;
    });

    const canvas = window.document.createElement('canvas');
    canvas.width = targetPage.width;
    canvas.height = targetPage.height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
    ctx.drawImage(img, 0, 0, targetPage.width, targetPage.height);

    const recon = reconstructPageCanvas(
      canvas,
      targetPage.regions,
      targetPage.lines,
      settings.preserveMorphologicalLines
    );
    const dataUrl = recon.toDataURL('image/png');

    const resp = await fetch(`/api/pages/${targetPage.id}/reconstructed`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reconstructedImageDataUrl: dataUrl }),
    });
    if (resp.ok) {
      const { reconstructedImageUrl } = await resp.json();
      targetPage.reconstructedImageUrl = reconstructedImageUrl;
    }
    return { ...updatedDoc };
  };

  const handleSaveLineCorrection = async () => {
    if (!selectedLine || !page) return;
    setSavingLine(true);
    try {
      const resp = await fetch(`/api/lines/${selectedLine.id}/review`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: editingText, seconds: 2.0 }),
      });
      if (resp.ok) {
        const data = await resp.json();
        const syncedDoc = await regenerateReconstructedAsset(data.document, page.id);
        onDocumentUpdated(syncedDoc);
      }
    } finally {
      setSavingLine(false);
    }
  };

  const handleSchemaChange = async (schemaId: string) => {
    const resp = await fetch(`/api/documents/${doc.id}/schema`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ schemaId: schemaId || undefined }),
    });
    if (resp.ok) {
      const updated = (await resp.json()) as DocumentRecord;
      onDocumentUpdated(updated);
    }
  };

  const handleToggleGolden = async () => {
    if (!page) return;
    const resp = await fetch('/api/golden/pages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pageId: page.id,
        documentId: doc.id,
        tier: 'core',
        categoryTags: [doc.captureSource, ...page.regions.map((r) => r.type)],
      }),
    });
    if (resp.ok) onGoldenChanged();
  };

  const handleDispatchWebhook = async () => {
    setWebhookStatus(null);
    const resp = await fetch(`/api/documents/${doc.id}/dispatch-webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    const data = await resp.json();
    if (!resp.ok) {
      setWebhookStatus(data.error || 'Falha no envio');
    } else if (data.previewOnly) {
      setWebhookStatus('Payload JSON estruturado pronto (sem URL de webhook configurado no esquema).');
    } else {
      setWebhookStatus(`Webhook enviado com sucesso (HTTP ${data.status}).`);
    }
  };

  const handlePdfExport = async (mode: 'reconstructed' | 'forensic') => {
    setExportBusy(mode);
    try {
      await exportDocumentPdf(doc, mode);
    } finally {
      setExportBusy(null);
    }
  };

  if (!page) {
    return <div className="p-8 text-sm text-slate-500">Documento sem páginas.</div>;
  }

  const reconstructedSrc = page.reconstructedImageUrl || page.originalImageUrl;

  return (
    <div className="space-y-4">
      {/* Document Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-4 bg-white border border-slate-200 rounded-lg px-4 py-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h2 className="text-base font-semibold text-slate-900 truncate">{doc.filename}</h2>
          </div>
          <div className="text-xs text-slate-500 flex flex-wrap items-center gap-2 mt-0.5 tabular-nums">
            <span>
              {doc.captureSource === 'mobile_camera'
                ? 'Câmara Móvel'
                : doc.captureSource === 'scanner'
                ? 'Scanner'
                : 'Upload Digital'}
            </span>
            <span>·</span>
            <span>{doc.pages.length} página(s)</span>
            <span>·</span>
            <span>{doc.status === 'verified' ? 'Verificado' : 'Requer revisão'}</span>
            {doc.cacheHit && (
              <>
                <span>·</span>
                <span className="text-blue-700 font-medium">Cache SHA-256 instantânea</span>
              </>
            )}
          </div>
        </div>

        {/* 3-Mode View Segmented Control */}
        <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-md border border-slate-200">
          <button
            type="button"
            onClick={() => setViewMode('reconstructed')}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
              viewMode === 'reconstructed'
                ? 'bg-white text-slate-900 shadow-sm'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <Layers className="w-3.5 h-3.5" />
            Digitalizado Reconstruído
          </button>
          <button
            type="button"
            onClick={() => setViewMode('original')}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
              viewMode === 'original'
                ? 'bg-white text-slate-900 shadow-sm'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <FileText className="w-3.5 h-3.5" />
            Original + Caixas
          </button>
          <button
            type="button"
            onClick={() => setViewMode('compare')}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
              viewMode === 'compare'
                ? 'bg-white text-slate-900 shadow-sm'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <SplitSquareHorizontal className="w-3.5 h-3.5" />
            Comparar Slider
          </button>
        </div>

        <button
          type="button"
          onClick={handleToggleGolden}
          className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border rounded-md transition-colors whitespace-nowrap shrink-0 ${
            isGolden
              ? 'bg-amber-50 border-amber-300 text-amber-800'
              : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
          }`}
        >
          <Bookmark className="w-3.5 h-3.5" />
          {isGolden ? 'Página Golden (Bloqueada)' : 'Marcar Golden'}
        </button>
      </div>

      {/* AI Escalation Warning Banner (persists on document so user never misses billing/quota/key issues) */}
      {doc.aiWarnings && doc.aiWarnings.length > 0 && (
        <div className="flex items-start gap-2.5 bg-amber-50 border border-amber-200 rounded-lg px-4 py-3 text-xs text-amber-900">
          <ShieldAlert className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
          <div className="space-y-1">
            <div className="font-semibold">Aviso na escalada IA (transcrição manuscrita)</div>
            {doc.aiWarnings.map((w, i) => (
              <div key={i}>{w}</div>
            ))}
          </div>
        </div>
      )}

      {/* Main Split Workspace */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4 items-start">
        {/* Page Thumbnails (left rail if multi-page) */}
        {doc.pages.length > 1 && (
          <div className="xl:col-span-1 flex xl:flex-col gap-2 overflow-x-auto pb-2">
            {doc.pages.map((p, idx) => (
              <button
                key={p.id}
                type="button"
                onClick={() => {
                  setPageIdx(idx);
                  setSelectedLineId(null);
                }}
                className={`shrink-0 border rounded p-1 bg-white transition-colors ${
                  idx === pageIdx ? 'border-blue-600 ring-1 ring-blue-600' : 'border-slate-200 hover:border-slate-300'
                }`}
              >
                <img
                  src={p.reconstructedImageUrl || p.originalImageUrl}
                  alt={`Página ${p.pageNo}`}
                  className="w-16 h-20 object-cover rounded-sm"
                />
                <div className="text-[11px] font-mono text-slate-600 mt-1 text-center tabular-nums">
                  Pág. {p.pageNo}
                </div>
              </button>
            ))}
          </div>
        )}

        {/* Central Canvas Viewer */}
        <div className={doc.pages.length > 1 ? 'xl:col-span-6' : 'xl:col-span-7'}>
          <div className="bg-white border border-slate-200 rounded-lg p-3 space-y-2">
            {viewMode === 'compare' && (
              <div className="flex items-center justify-between gap-4 px-1 pb-1 text-xs text-slate-600">
                <span>Esquerda: Original manuscrito</span>
                <input
                  type="range"
                  min={5}
                  max={95}
                  value={sliderPct}
                  onChange={(e) => setSliderPct(Number(e.target.value))}
                  aria-label="Comparar original com reconstruído"
                  className="w-48 accent-blue-700"
                />
                <span>Direita: Caligrafia digitalizada</span>
              </div>
            )}

            <div className="relative w-full overflow-hidden border border-slate-200 rounded bg-slate-100">
              {viewMode === 'reconstructed' && (
                <img
                  src={reconstructedSrc}
                  alt="Documento digitalizado reconstruído"
                  className="w-full block"
                />
              )}

              {viewMode === 'original' && (
                <div className="relative">
                  <img src={page.originalImageUrl} alt="Digitalização original" className="w-full block" />
                  <svg
                    viewBox={`0 0 ${page.width} ${page.height}`}
                    className="absolute inset-0 w-full h-full"
                  >
                    {page.lines.map((line) => {
                      const meta = STATE_META[line.state];
                      const active = line.id === selectedLineId;
                      return (
                        <rect
                          key={line.id}
                          x={line.bbox[0]}
                          y={line.bbox[1]}
                          width={Math.max(4, line.bbox[2] - line.bbox[0])}
                          height={Math.max(4, line.bbox[3] - line.bbox[1])}
                          fill={active ? 'rgba(29, 78, 216, 0.16)' : 'rgba(255,255,255,0.01)'}
                          stroke={meta.stroke}
                          strokeWidth={active ? 3.5 : 1.8}
                          className="cursor-pointer"
                          onClick={() => handleSelectLine(line)}
                        />
                      );
                    })}
                  </svg>
                </div>
              )}

              {viewMode === 'compare' && (
                <div className="relative select-none">
                  <img
                    src={reconstructedSrc}
                    alt="Versão digitalizada reconstruída"
                    className="w-full block"
                  />
                  <div
                    className="absolute inset-0 overflow-hidden"
                    style={{ clipPath: `inset(0 ${100 - sliderPct}% 0 0)` }}
                  >
                    <img
                      src={page.originalImageUrl}
                      alt="Original manuscrito"
                      className="w-full block"
                    />
                  </div>
                  <div
                    className="absolute top-0 bottom-0 w-0.5 bg-blue-600 pointer-events-none"
                    style={{ left: `${sliderPct}%` }}
                  />
                </div>
              )}
            </div>

            {viewMode === 'original' && (
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-600 pt-1">
                {(Object.keys(STATE_META) as LineState[]).map((st) => (
                  <span key={st} className="inline-flex items-center gap-1.5">
                    <span
                      className="w-2.5 h-2.5 rounded-sm inline-block"
                      style={{ backgroundColor: STATE_META[st].stroke }}
                    />
                    <span>{STATE_META[st].label}</span>
                  </span>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* Right Inspector: Lines | Structured Data | Export */}
        <div className="xl:col-span-5 bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="flex items-center border-b border-slate-200 bg-slate-50 px-2 pt-2 gap-1">
            {(
              [
                ['lines', `Linhas (${page.lines.length})`],
                ['structured', 'Dados Estruturados'],
                ['export', 'Exportar'],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setInspectorTab(id)}
                className={`px-3 py-2 text-xs font-medium rounded-t-md border-b-2 transition-colors whitespace-nowrap shrink-0 ${
                  inspectorTab === id
                    ? 'border-blue-700 text-blue-800 bg-white'
                    : 'border-transparent text-slate-600 hover:text-slate-900'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="p-4 max-h-[680px] overflow-y-auto">
            {inspectorTab === 'lines' && (
              <div className="space-y-3">
                {selectedLine && (
                  <div className="p-3 bg-slate-50 border border-slate-200 rounded-md space-y-2.5">
                    <div className="flex items-center justify-between text-xs">
                      <span className={`font-semibold ${STATE_META[selectedLine.state].textCls}`}>
                        {STATE_META[selectedLine.state].label}
                      </span>
                      <span className="font-mono text-slate-500 tabular-nums">
                        Confiança: {(selectedLine.confCalibrated * 100).toFixed(0)}%
                        {selectedLine.aiProvider ? ` · IA: ${selectedLine.aiProvider}` : ' · Local'}
                      </span>
                    </div>

                    {selectedLine.imageUrl && (
                      <div className="border border-slate-200 rounded bg-white p-1.5">
                        <img
                          src={selectedLine.imageUrl}
                          alt="Recorte da linha"
                          className="max-h-16 object-contain"
                        />
                      </div>
                    )}

                    {selectedLine.piiBlocked && (
                      <div className="flex items-center gap-1.5 text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded px-2.5 py-1.5">
                        <ShieldAlert className="w-3.5 h-3.5 shrink-0" />
                        <span>
                          RGPD: envio externo bloqueado ({selectedLine.piiReasons?.join(', ')})
                        </span>
                      </div>
                    )}

                    {selectedLine.validationWarning && (
                      <div className="text-xs text-red-700 bg-red-50 border border-red-200 rounded px-2.5 py-1.5">
                        Validação: {selectedLine.validationWarning}
                      </div>
                    )}

                    <input
                      type="text"
                      value={editingText}
                      onChange={(e) => setEditingText(e.target.value)}
                      className="w-full px-3 py-1.5 text-sm border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                    />
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] text-slate-500 truncate">
                        Local: {selectedLine.textLocal || '—'}
                        {selectedLine.textAi ? ` · IA: ${selectedLine.textAi}` : ''}
                      </span>
                      <button
                        type="button"
                        disabled={savingLine}
                        onClick={handleSaveLineCorrection}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-md whitespace-nowrap shrink-0"
                      >
                        <Check className="w-3.5 h-3.5" />
                        {savingLine ? 'A atualizar...' : 'Validar & Reconstruir'}
                      </button>
                    </div>
                  </div>
                )}

                <div className="divide-y divide-slate-100 border border-slate-200 rounded-md">
                  {page.lines.map((line) => {
                    const meta = STATE_META[line.state];
                    const active = line.id === selectedLineId;
                    return (
                      <button
                        key={line.id}
                        type="button"
                        onClick={() => handleSelectLine(line)}
                        className={`w-full text-left px-3 py-2.5 flex items-start justify-between gap-3 hover:bg-slate-50 transition-colors ${
                          active ? 'bg-blue-50/60' : 'bg-white'
                        }`}
                      >
                        <div className="min-w-0">
                          <div className="text-sm text-slate-900 break-words">
                            {line.textFinal || line.textLocal || '[sem leitura local]'}
                          </div>
                          <div className="text-[11px] text-slate-500 mt-0.5 flex items-center gap-2 tabular-nums">
                            <span className={`font-medium ${meta.textCls}`}>{meta.label}</span>
                            <span>·</span>
                            <span>{line.isHandwritten ? 'Manuscrito' : 'Impresso'}</span>
                            <span>·</span>
                            <span className="font-mono">{(line.confCalibrated * 100).toFixed(0)}%</span>
                            {line.piiBlocked && (
                              <>
                                <span>·</span>
                                <span className="text-amber-700">PII bloqueada</span>
                              </>
                            )}
                          </div>
                        </div>
                      </button>
                    );
                  })}
                  {page.lines.length === 0 && (
                    <div className="p-4 text-xs text-slate-500">
                      Página em branco ou sem texto legível detetado.
                    </div>
                  )}
                </div>
              </div>
            )}

            {inspectorTab === 'structured' && (
              <div className="space-y-4">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Esquema de Extração Associado
                  </label>
                  <select
                    value={doc.schemaId ?? ''}
                    onChange={(e) => handleSchemaChange(e.target.value)}
                    className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md bg-white"
                  >
                    <option value="">Sem esquema específico (apenas tabelas)</option>
                    {schemas.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name} (v{s.version})
                      </option>
                    ))}
                  </select>
                </div>

                {doc.extractedFields.length > 0 && (
                  <div className="space-y-2">
                    <h4 className="text-xs font-semibold text-slate-800">Campos Chave-Valor</h4>
                    <div className="border border-slate-200 rounded-md overflow-hidden">
                      <table className="w-full text-xs">
                        <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                          <tr>
                            <th className="text-left px-3 py-2 font-medium">Campo</th>
                            <th className="text-left px-3 py-2 font-medium">Valor Normalizado</th>
                            <th className="text-right px-3 py-2 font-medium">Estado</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {doc.extractedFields.map((f) => (
                            <tr key={f.id}>
                              <td className="px-3 py-2 font-medium text-slate-800">{f.label}</td>
                              <td className="px-3 py-2 font-mono text-slate-900">
                                {f.normalizedValue !== null ? String(f.normalizedValue) : '—'}
                                {!f.validationPassed && f.validationError && (
                                  <div className="text-[11px] font-sans text-red-600 mt-0.5">
                                    {f.validationError}
                                  </div>
                                )}
                              </td>
                              <td className="px-3 py-2 text-right tabular-nums">
                                <span className={STATE_META[f.sourceState].textCls}>
                                  {STATE_META[f.sourceState].label}
                                </span>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}

                {page.tableCells.length > 0 && (
                  <div className="space-y-2">
                    <h4 className="text-xs font-semibold text-slate-800">Tabela Extraída (Página {page.pageNo})</h4>
                    <div className="border border-slate-200 rounded-md overflow-x-auto">
                      <table className="w-full text-xs">
                        <tbody className="divide-y divide-slate-200">
                          {Array.from(
                            new Set(page.tableCells.map((c) => c.rowIdx))
                          )
                            .sort((a, b) => a - b)
                            .map((rIdx) => (
                              <tr key={rIdx} className={rIdx === 0 ? 'bg-slate-50 font-semibold' : 'bg-white'}>
                                {page.tableCells
                                  .filter((c) => c.rowIdx === rIdx)
                                  .sort((a, b) => a.colIdx - b.colIdx)
                                  .map((cell) => (
                                    <td
                                      key={cell.id}
                                      className="px-2.5 py-1.5 border-r last:border-r-0 border-slate-200 text-slate-800"
                                    >
                                      {cell.textValue}
                                    </td>
                                  ))}
                              </tr>
                            ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}

                <div className="pt-2 border-t border-slate-200 space-y-2">
                  <button
                    type="button"
                    onClick={handleDispatchWebhook}
                    className="w-full inline-flex items-center justify-center gap-2 px-3 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-md transition-colors"
                  >
                    <Send className="w-3.5 h-3.5" />
                    Enviar Dados Estruturados (Webhook)
                  </button>
                  {webhookStatus && (
                    <p className="text-xs text-slate-600 bg-slate-50 border border-slate-200 rounded p-2">
                      {webhookStatus}
                    </p>
                  )}
                </div>
              </div>
            )}

            {inspectorTab === 'export' && (
              <div className="space-y-2.5">
                <p className="text-xs text-slate-600 pb-1">
                  Escolhe entre a versão visual reconstruída (caligrafia substituída por tipografia digital) ou o arquivo forense original com camada pesquisável.
                </p>

                <button
                  type="button"
                  disabled={exportBusy !== null}
                  onClick={() => handlePdfExport('reconstructed')}
                  className="w-full flex items-center justify-between px-3.5 py-2.5 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-md transition-colors"
                >
                  <span className="inline-flex items-center gap-2">
                    <Download className="w-4 h-4" />
                    PDF Reconstruído (Caligrafia Digitalizada)
                  </span>
                  <span className="font-mono opacity-80">.pdf</span>
                </button>

                <button
                  type="button"
                  disabled={exportBusy !== null}
                  onClick={() => handlePdfExport('forensic')}
                  className="w-full flex items-center justify-between px-3.5 py-2.5 text-xs font-medium text-slate-800 bg-white border border-slate-300 hover:bg-slate-50 rounded-md transition-colors"
                >
                  <span className="inline-flex items-center gap-2">
                    <Download className="w-4 h-4" />
                    PDF Forense (Original + Camada Pesquisável)
                  </span>
                  <span className="font-mono text-slate-500">.pdf</span>
                </button>

                <button
                  type="button"
                  onClick={() => exportTablesCsv(doc)}
                  className="w-full flex items-center justify-between px-3.5 py-2.5 text-xs font-medium text-slate-800 bg-white border border-slate-300 hover:bg-slate-50 rounded-md transition-colors"
                >
                  <span className="inline-flex items-center gap-2">
                    <FileSpreadsheet className="w-4 h-4" />
                    Tabelas e Campos para Excel
                  </span>
                  <span className="font-mono text-slate-500">.csv</span>
                </button>

                <button
                  type="button"
                  onClick={() => exportStructuredJson(doc)}
                  className="w-full flex items-center justify-between px-3.5 py-2.5 text-xs font-medium text-slate-800 bg-white border border-slate-300 hover:bg-slate-50 rounded-md transition-colors"
                >
                  <span className="inline-flex items-center gap-2">
                    <ExternalLink className="w-4 h-4" />
                    JSON Estruturado (Linhagem + Validação)
                  </span>
                  <span className="font-mono text-slate-500">.json</span>
                </button>

                <button
                  type="button"
                  onClick={() => exportFullJson(doc)}
                  className="w-full flex items-center justify-between px-3.5 py-2.5 text-xs font-medium text-slate-800 bg-white border border-slate-300 hover:bg-slate-50 rounded-md transition-colors"
                >
                  <span className="inline-flex items-center gap-2">
                    <FileText className="w-4 h-4" />
                    JSON Completo (Caixas + Baselines)
                  </span>
                  <span className="font-mono text-slate-500">.json</span>
                </button>

                <button
                  type="button"
                  onClick={() => exportMarkdown(doc)}
                  className="w-full flex items-center justify-between px-3.5 py-2.5 text-xs font-medium text-slate-800 bg-white border border-slate-300 hover:bg-slate-50 rounded-md transition-colors"
                >
                  <span className="inline-flex items-center gap-2">
                    <FileText className="w-4 h-4" />
                    Texto Corrido Markdown
                  </span>
                  <span className="font-mono text-slate-500">.md</span>
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};

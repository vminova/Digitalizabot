import React, { useEffect, useRef, useState } from 'react';
import { Check, Layers, ShieldAlert, SkipForward, Trash2 } from 'lucide-react';
import type { AppSettings, DocumentRecord, LineRecord } from '../types/docscan';
import { reconstructPageCanvas } from '../pipeline/reconstruct';

interface QueueItem {
  line: LineRecord;
  documentId: string;
  filename: string;
  pageNo: number;
  captureSource: string;
  clusterSize: number;
}

interface ReviewQueueProps {
  settings: AppSettings;
  onReviewedDocument: (doc: DocumentRecord) => void;
  onGoToUpload: () => void;
}

export const ReviewQueue: React.FC<ReviewQueueProps> = ({
  settings,
  onReviewedDocument,
  onGoToUpload,
}) => {
  const [items, setItems] = useState<QueueItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [cursor, setCursor] = useState(0);
  const [textValue, setTextValue] = useState('');
  const [applyCluster, setApplyCluster] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [submitting, setSubmitting] = useState(false);

  const startRef = useRef<number>(Date.now());
  const inputRef = useRef<HTMLInputElement | null>(null);

  const loadQueue = async () => {
    setLoading(true);
    try {
      const resp = await fetch('/api/review/next');
      if (resp.ok) {
        const data = (await resp.json()) as QueueItem[];
        setItems(data);
        setCursor(0);
        if (data[0]) {
          setTextValue(data[0].line.textAi || data[0].line.textLocal || '');
          setApplyCluster(data[0].clusterSize > 1);
          startRef.current = Date.now();
          setElapsedSec(0);
        }
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadQueue();
  }, []);

  useEffect(() => {
    const timer = setInterval(() => {
      setElapsedSec(Number(((Date.now() - startRef.current) / 1000).toFixed(1)));
    }, 200);
    return () => clearInterval(timer);
  }, []);

  const current = items[cursor];

  const syncReconstructedPage = async (doc: DocumentRecord, pageId: string) => {
    const targetPage = doc.pages.find((p) => p.id === pageId);
    if (!targetPage) return;

    const img = new Image();
    img.crossOrigin = 'anonymous';
    await new Promise<void>((res, rej) => {
      img.onload = () => res();
      img.onerror = () => rej();
      img.src = targetPage.originalImageUrl;
    }).catch(() => {});

    if (!img.naturalWidth) return;
    const canvas = document.createElement('canvas');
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
    await fetch(`/api/pages/${targetPage.id}/reconstructed`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reconstructedImageDataUrl: recon.toDataURL('image/png') }),
    });
  };

  const advanceToNext = (nextItems: QueueItem[]) => {
    setItems(nextItems);
    const nextIdx = nextItems.length > 0 ? cursor % nextItems.length : 0;
    setCursor(nextIdx);
    const next = nextItems[nextIdx];
    if (next) {
      setTextValue(next.line.textAi || next.line.textLocal || '');
      setApplyCluster(next.clusterSize > 1);
      startRef.current = Date.now();
      setElapsedSec(0);
      setTimeout(() => inputRef.current?.focus(), 30);
    }
  };

  const handleConfirm = async (overrideText?: string) => {
    if (!current || submitting) return;
    setSubmitting(true);
    const finalText = overrideText ?? textValue;
    const seconds = (Date.now() - startRef.current) / 1000;
    try {
      const resp = await fetch(`/api/lines/${current.line.id}/review`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: finalText,
          seconds,
          applyCluster: applyCluster && current.clusterSize > 1,
        }),
      });
      if (resp.ok) {
        const data = await resp.json();
        await syncReconstructedPage(data.document, current.line.pageId);
        onReviewedDocument(data.document);
        const remaining = items.filter((it) =>
          applyCluster && current.clusterSize > 1 && current.line.clusterId
            ? it.line.clusterId !== current.line.clusterId
            : it.line.id !== current.line.id
        );
        advanceToNext(remaining);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleReject = async () => {
    if (!current || submitting) return;
    setSubmitting(true);
    try {
      const resp = await fetch(`/api/lines/${current.line.id}/reject`, {
        method: 'POST',
      });
      if (resp.ok) {
        const data = await resp.json();
        await syncReconstructedPage(data.document, current.line.pageId);
        onReviewedDocument(data.document);
        advanceToNext(items.filter((it) => it.line.id !== current.line.id));
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleSkip = () => {
    if (items.length <= 1) return;
    const nextIdx = (cursor + 1) % items.length;
    setCursor(nextIdx);
    const next = items[nextIdx];
    setTextValue(next.line.textAi || next.line.textLocal || '');
    setApplyCluster(next.clusterSize > 1);
    startRef.current = Date.now();
    setElapsedSec(0);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      handleConfirm();
    } else if (e.key === 'Tab') {
      e.preventDefault();
      handleSkip();
    } else if (e.altKey && e.key.toLowerCase() === 'i') {
      e.preventDefault();
      handleConfirm('[ilegível]');
    } else if (e.altKey && e.key.toLowerCase() === 'r') {
      e.preventDefault();
      handleReject();
    }
  };

  if (loading) {
    return (
      <div className="bg-white border border-slate-200 rounded-lg p-8 text-sm text-slate-500">
        A carregar fila de revisão...
      </div>
    );
  }

  if (!current) {
    return (
      <div className="bg-white border border-slate-200 rounded-lg p-10 text-center space-y-3">
        <h3 className="text-base font-semibold text-slate-900">
          Fila de revisão concluída
        </h3>
        <p className="text-sm text-slate-500 max-w-md mx-auto">
          Não existem linhas em conflito ou pendentes neste momento. Todos os documentos processados estão prontos para exportação e consumo.
        </p>
        <button
          type="button"
          onClick={onGoToUpload}
          className="inline-flex items-center px-4 py-2 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-md"
        >
          Digitalizar Novo Documento
        </button>
      </div>
    );
  }

  return (
    <div className="max-w-4xl space-y-4">
      {/* Queue Status Strip */}
      <div className="flex flex-wrap items-center justify-between gap-4 bg-white border border-slate-200 rounded-lg px-4 py-3 text-xs">
        <div className="flex items-center gap-2 text-slate-600 tabular-nums">
          <span className="font-semibold text-slate-900">
            Linha {cursor + 1} de {items.length}
          </span>
          <span>·</span>
          <span>{current.filename}</span>
          <span>·</span>
          <span>Página {current.pageNo}</span>
          <span>·</span>
          <span>Prioridade {current.line.reviewPriority.toFixed(2)}</span>
        </div>
        <div className="font-mono text-slate-600 tabular-nums">
          Tempo na linha: {elapsedSec.toFixed(1)}s
        </div>
      </div>

      {/* Main Review Workspace Card */}
      <div className="bg-white border border-slate-200 rounded-lg p-6 space-y-5">
        <div className="space-y-2">
          <div className="flex items-center justify-between text-xs text-slate-500">
            <span>Recorte mascarado por polígono de baseline</span>
            {current.clusterSize > 1 && (
              <span className="inline-flex items-center gap-1 text-blue-700 font-medium">
                <Layers className="w-3.5 h-3.5" />
                Cluster com {current.clusterSize} ocorrências semelhantes
              </span>
            )}
          </div>
          <div className="border border-slate-200 rounded-md bg-slate-50 p-4 flex items-center justify-center min-h-[120px]">
            {current.line.imageUrl ? (
              <img
                src={current.line.imageUrl}
                alt="Linha ampliada para revisão"
                className="max-h-36 w-auto object-contain"
              />
            ) : (
              <span className="text-xs text-slate-400">Pré-visualização indisponível</span>
            )}
          </div>
        </div>

        {current.line.piiBlocked && (
          <div className="p-3 text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-md flex items-center gap-2">
            <ShieldAlert className="w-4 h-4 shrink-0" />
            <span>
              Escalamento externo bloqueado pelo Gate PII ({current.line.piiReasons?.join(', ')}). Revisão local obrigatória.
            </span>
          </div>
        )}

        {/* Side-by-side Local vs AI suggestions */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <button
            type="button"
            onClick={() => setTextValue(current.line.textLocal || '')}
            className="text-left p-3 border border-slate-200 rounded-md hover:border-slate-300 bg-slate-50/70 transition-colors"
          >
            <div className="flex items-center justify-between text-xs text-slate-500 mb-1">
              <span>Leitura Local (Tesseract)</span>
              <span className="font-mono tabular-nums">
                {(current.line.confCalibrated * 100).toFixed(0)}%
              </span>
            </div>
            <div className="text-sm text-slate-900 font-medium break-words">
              {current.line.textLocal || '[sem leitura local]'}
            </div>
          </button>

          <button
            type="button"
            onClick={() => current.line.textAi && setTextValue(current.line.textAi)}
            disabled={!current.line.textAi}
            className="text-left p-3 border border-slate-200 rounded-md hover:border-slate-300 bg-slate-50/70 disabled:opacity-60 transition-colors"
          >
            <div className="flex items-center justify-between text-xs text-slate-500 mb-1">
              <span>Sugestão IA ({current.line.aiProvider || 'Desativada'})</span>
              <span className="font-mono tabular-nums">
                {current.line.confAi ? `${(current.line.confAi * 100).toFixed(0)}%` : '—'}
              </span>
            </div>
            <div className="text-sm text-slate-900 font-medium break-words">
              {current.line.textAi || 'Sem sugestão externa'}
            </div>
          </button>
        </div>

        {/* Editable Gold Transcription */}
        <div className="space-y-2">
          <label className="block text-xs font-medium text-slate-700">
            Transcrição Final (Gold)
          </label>
          <input
            ref={inputRef}
            type="text"
            autoFocus
            value={textValue}
            onChange={(e) => setTextValue(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="Escreve ou corrige o texto exato desta linha..."
            className="w-full px-3.5 py-2.5 text-base border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
          />

          {current.clusterSize > 1 && (
            <label className="inline-flex items-center gap-2 text-xs text-slate-700 cursor-pointer pt-1">
              <input
                type="checkbox"
                checked={applyCluster}
                onChange={(e) => setApplyCluster(e.target.checked)}
                className="rounded border-slate-300"
              />
              <span>Aplicar esta validação em lote às {current.clusterSize} linhas do cluster</span>
            </label>
          )}
        </div>

        {/* Actions */}
        <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-slate-200">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={submitting}
              onClick={() => handleConfirm()}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-md transition-colors whitespace-nowrap shrink-0"
            >
              <Check className="w-3.5 h-3.5" />
              Confirmar (Enter)
            </button>
            <button
              type="button"
              onClick={handleSkip}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 rounded-md whitespace-nowrap shrink-0"
            >
              <SkipForward className="w-3.5 h-3.5" />
              Próxima (Tab)
            </button>
            <button
              type="button"
              disabled={submitting}
              onClick={() => handleConfirm('[ilegível]')}
              className="px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 rounded-md whitespace-nowrap shrink-0"
            >
              Marcar [ilegível] (Alt+I)
            </button>
          </div>

          <button
            type="button"
            disabled={submitting}
            onClick={handleReject}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-red-700 bg-white border border-red-200 hover:bg-red-50 rounded-md whitespace-nowrap shrink-0"
          >
            <Trash2 className="w-3.5 h-3.5" />
            Rejeitar Ruído (Alt+R)
          </button>
        </div>
      </div>
    </div>
  );
};

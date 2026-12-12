import React, { useEffect, useRef, useState } from 'react';
import { Camera, CheckCircle2, AlertTriangle, RotateCcw, Upload, Sparkles } from 'lucide-react';
import type { CaptureMetadata } from '../types/docscan';
import {
  detectDocumentCorners,
  evaluateImageQuality,
  type Point2D,
  type QualityMetrics,
  warpAndNormalizeDocument,
} from '../pipeline/mobileVision';

interface MobileScannerProps {
  onCaptureReady: (file: File, metadata: CaptureMetadata) => void;
  busy?: boolean;
}

export const MobileScanner: React.FC<MobileScannerProps> = ({ onCaptureReady, busy }) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const overlayRef = useRef<HTMLDivElement | null>(null);

  const [cameraActive, setCameraActive] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [rawCanvas, setRawCanvas] = useState<HTMLCanvasElement | null>(null);
  const [rawDataUrl, setRawDataUrl] = useState<string | null>(null);
  const [corners, setCorners] = useState<[Point2D, Point2D, Point2D, Point2D] | null>(null);
  const [quality, setQuality] = useState<QualityMetrics | null>(null);
  const [warpedPreviewUrl, setWarpedPreviewUrl] = useState<string | null>(null);
  const [warpedMeta, setWarpedMeta] = useState<CaptureMetadata | null>(null);
  const [warpedCanvas, setWarpedCanvas] = useState<HTMLCanvasElement | null>(null);
  const [normalizeLight, setNormalizeLight] = useState(true);
  const [draggingIdx, setDraggingIdx] = useState<number | null>(null);

  const stopCamera = () => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    setCameraActive(false);
  };

  useEffect(() => {
    return () => stopCamera();
  }, []);

  const startCamera = async () => {
    setCameraError(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
        audio: false,
      });
      streamRef.current = stream;
      setCameraActive(true);
      setTimeout(() => {
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          videoRef.current.play().catch(() => {});
        }
      }, 50);
    } catch (err) {
      setCameraError(
        err instanceof Error
          ? `Câmara indisponível (${err.message}). Podes carregar uma fotografia de telemóvel abaixo.`
          : 'Não foi possível aceder à câmara. Carrega uma fotografia diretamente.'
      );
    }
  };

  const loadSourceCanvas = (canvas: HTMLCanvasElement) => {
    const detected = detectDocumentCorners(canvas);
    const q = evaluateImageQuality(canvas, detected);
    setRawCanvas(canvas);
    setRawDataUrl(canvas.toDataURL('image/jpeg', 0.92));
    setCorners(detected);
    setQuality(q);
    setWarpedPreviewUrl(null);
    setWarpedCanvas(null);
    setWarpedMeta(null);
  };

  const captureFromVideo = () => {
    const video = videoRef.current;
    if (!video || !video.videoWidth) return;
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
    ctx.drawImage(video, 0, 0);
    stopCamera();
    loadSourceCanvas(canvas);
  };

  const handlePhotoFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const url = URL.createObjectURL(file);
    try {
      const img = await new Promise<HTMLImageElement>((res, rej) => {
        const el = new Image();
        el.onload = () => res(el);
        el.onerror = rej;
        el.src = url;
      });
      const scale = img.naturalWidth > 1600 ? 1600 / img.naturalWidth : 1;
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(img.naturalWidth * scale);
      canvas.height = Math.round(img.naturalHeight * scale);
      const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      loadSourceCanvas(canvas);
    } finally {
      URL.revokeObjectURL(url);
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (draggingIdx === null || !corners || !rawCanvas || !overlayRef.current) return;
    const rect = overlayRef.current.getBoundingClientRect();
    const nx = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const ny = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    const next: [Point2D, Point2D, Point2D, Point2D] = [...corners] as any;
    next[draggingIdx] = [Math.round(nx * rawCanvas.width), Math.round(ny * rawCanvas.height)];
    setCorners(next);
    setQuality(evaluateImageQuality(rawCanvas, next));
  };

  const runWarp = () => {
    if (!rawCanvas || !corners) return;
    const { canvas, metadata } = warpAndNormalizeDocument(rawCanvas, corners, normalizeLight);
    setWarpedCanvas(canvas);
    setWarpedPreviewUrl(canvas.toDataURL('image/png'));
    setWarpedMeta(metadata);
  };

  const submitWarped = () => {
    if (!warpedCanvas || !warpedMeta) return;
    warpedCanvas.toBlob((blob) => {
      if (!blob) return;
      const file = new File([blob], `captura_movel_${Date.now()}.png`, { type: 'image/png' });
      onCaptureReady(file, warpedMeta);
    }, 'image/png');
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 pb-3">
        <div>
          <h3 className="text-base font-semibold text-slate-900">
            Captura Móvel Assistida (WebGL2 Edge)
          </h3>
          <p className="text-xs text-slate-500">
            Quality gate de nitidez/reflexo e retificação perspética não-destrutiva (RGB 8-bit) antes do envio ao servidor.
          </p>
        </div>
        <div className="flex items-center gap-2">
          {!cameraActive ? (
            <button
              type="button"
              onClick={startCamera}
              className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-md transition-colors whitespace-nowrap shrink-0"
            >
              <Camera className="w-3.5 h-3.5" />
              Abrir Câmara
            </button>
          ) : (
            <button
              type="button"
              onClick={captureFromVideo}
              className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium text-white bg-emerald-700 hover:bg-emerald-800 rounded-md transition-colors whitespace-nowrap shrink-0"
            >
              Fotografar Folha
            </button>
          )}
          <label className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 rounded-md cursor-pointer transition-colors whitespace-nowrap shrink-0">
            <Upload className="w-3.5 h-3.5" />
            Carregar Foto
            <input type="file" accept="image/*" className="hidden" onChange={handlePhotoFile} />
          </label>
        </div>
      </div>

      {cameraError && (
        <div className="p-3 text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-md">
          {cameraError}
        </div>
      )}

      {cameraActive && (
        <div className="relative bg-slate-950 rounded-md overflow-hidden border border-slate-800">
          <video ref={videoRef} playsInline muted className="w-full max-h-[420px] object-contain mx-auto" />
          <div className="absolute inset-6 border-2 border-dashed border-blue-400/70 pointer-events-none rounded-sm" />
        </div>
      )}

      {rawDataUrl && rawCanvas && corners && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 items-start">
          <div className="space-y-3">
            <div className="flex items-center justify-between text-xs text-slate-600">
              <span className="font-medium text-slate-800">1. Ajustar os 4 cantos da folha</span>
              <label className="inline-flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={normalizeLight}
                  onChange={(e) => setNormalizeLight(e.target.checked)}
                  className="rounded border-slate-300"
                />
                <span>Suavizar sombras (RGB)</span>
              </label>
            </div>

            <div
              ref={overlayRef}
              onPointerMove={handlePointerMove}
              onPointerUp={() => setDraggingIdx(null)}
              onPointerLeave={() => setDraggingIdx(null)}
              className="relative select-none border border-slate-200 rounded-md overflow-hidden bg-slate-900 touch-none"
            >
              <img src={rawDataUrl} alt="Captura original" className="w-full block pointer-events-none" />
              <svg
                viewBox={`0 0 ${rawCanvas.width} ${rawCanvas.height}`}
                className="absolute inset-0 w-full h-full pointer-events-none"
              >
                <polygon
                  points={corners.map((c) => `${c[0]},${c[1]}`).join(' ')}
                  fill="rgba(29, 78, 216, 0.14)"
                  stroke="#2563eb"
                  strokeWidth={Math.max(3, rawCanvas.width * 0.004)}
                />
              </svg>
              {corners.map((c, idx) => (
                <button
                  key={idx}
                  type="button"
                  aria-label={`Ajustar canto ${idx + 1}`}
                  onPointerDown={(e) => {
                    e.currentTarget.setPointerCapture(e.pointerId);
                    setDraggingIdx(idx);
                  }}
                  style={{
                    left: `${(c[0] / rawCanvas.width) * 100}%`,
                    top: `${(c[1] / rawCanvas.height) * 100}%`,
                  }}
                  className="absolute -translate-x-1/2 -translate-y-1/2 w-7 h-7 rounded-full bg-blue-600 border-2 border-white shadow cursor-grab active:cursor-grabbing"
                />
              ))}
            </div>

            {quality && (
              <div className="p-3 bg-slate-50 border border-slate-200 rounded-md space-y-2">
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs tabular-nums">
                  <span className={quality.passedBlur ? 'text-emerald-700 font-medium' : 'text-amber-700 font-medium'}>
                    {quality.passedBlur ? 'Nitidez OK' : 'Possível desfoque'} ({quality.blurScore})
                  </span>
                  <span className="text-slate-300">·</span>
                  <span className={quality.passedGlare ? 'text-emerald-700 font-medium' : 'text-amber-700 font-medium'}>
                    Reflexo {quality.glarePct}%
                  </span>
                  <span className="text-slate-300">·</span>
                  <span className={quality.passedPpi ? 'text-emerald-700 font-medium' : 'text-amber-700 font-medium'}>
                    Resolução {quality.effectivePpi} PPI
                  </span>
                  <span className="text-slate-300">·</span>
                  <span className="font-mono text-slate-600">
                    {quality.gpuAccelerated ? 'GPU WebGL2 ativa' : 'Modo CPU'}
                  </span>
                </div>
                {(!quality.passedBlur || !quality.passedGlare || !quality.passedPpi) && (
                  <p className="text-xs text-amber-700 flex items-center gap-1.5">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                    Quality gate recomenda nova captura com melhor iluminação ou menor distância.
                  </p>
                )}
              </div>
            )}

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={runWarp}
                className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-md transition-colors whitespace-nowrap shrink-0"
              >
                <Sparkles className="w-3.5 h-3.5" />
                Retificar Perspetiva
              </button>
              <button
                type="button"
                onClick={() => {
                  setRawCanvas(null);
                  setRawDataUrl(null);
                  setWarpedPreviewUrl(null);
                }}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-600 hover:text-slate-900 border border-slate-200 rounded-md"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                Limpar
              </button>
            </div>
          </div>

          <div className="space-y-3">
            <div className="text-xs font-medium text-slate-800">
              2. Pré-visualização retificada (não-destrutiva)
            </div>
            {warpedPreviewUrl ? (
              <div className="space-y-3">
                <div className="border border-slate-200 rounded-md overflow-hidden bg-white">
                  <img src={warpedPreviewUrl} alt="Documento retificado" className="w-full block" />
                </div>
                {warpedMeta && (
                  <div className="text-xs text-slate-500 font-mono tabular-nums">
                    Inclinação corrigida: {warpedMeta.skewDeg}° · Motor:{' '}
                    {warpedMeta.gpuAccelerated ? 'WebGL2 GPU Shader' : 'Homografia CPU'}
                  </div>
                )}
                <button
                  type="button"
                  disabled={busy}
                  onClick={submitWarped}
                  className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-medium text-white bg-blue-700 hover:bg-blue-800 disabled:opacity-50 rounded-md transition-colors"
                >
                  <CheckCircle2 className="w-4 h-4" />
                  {busy ? 'A processar documento...' : 'Enviar Folha Retificada para Digitalização'}
                </button>
              </div>
            ) : (
              <div className="h-64 flex items-center justify-center border border-dashed border-slate-300 rounded-md text-xs text-slate-500 bg-slate-50 px-6 text-center">
                Ajusta os 4 cantos à esquerda e clica em &ldquo;Retificar Perspetiva&rdquo; para validar o resultado antes do OCR/HTR.
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

import type { LineTranscriptionResponse } from './gemini.js';

const MODEL = 'nvidia/nemotron-3.5-super-vl:free';
const USD_TO_EUR = 0.92;

function getApiKey(): string {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) {
    throw Object.assign(new Error('OPENROUTER_API_KEY não configurada nas Secrets do servidor.'), {
      status: 503,
    });
  }
  return apiKey;
}

const LINE_TRANSCRIPTION_PROMPT =
  'Transcreve fielmente o texto manuscrito ou impresso desta linha em português (PT-PT). ' +
  'Preserva a ortografia original, números, pontuações e abreviaturas visíveis sem corrigir nem expandir. ' +
  'Se a linha estiver completamente ilegível, devolve legible=false e text="[ilegível]". ' +
  'Não inventes palavras que não estejam visíveis na imagem. Devolve apenas JSON com text, legible e confidence.';

export async function transcribeLineCropWithNemotron(
  imageDataUrl: string,
  hintContext?: string
): Promise<LineTranscriptionResponse> {
  if (!/^data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+$/.test(imageDataUrl)) {
    throw new Error('Formato de recorte de linha inválido (esperado Data URL de imagem).');
  }

  const promptText = hintContext
    ? `${LINE_TRANSCRIPTION_PROMPT}\nContexto do rótulo adjacente (apenas referência semântica): ${hintContext}`
    : LINE_TRANSCRIPTION_PROMPT;

  const startedAt = Date.now();
  const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${getApiKey()}`,
      'Content-Type': 'application/json',
      'X-OpenRouter-Title': 'Digitalizabot',
    },
    signal: AbortSignal.timeout(45_000),
    body: JSON.stringify({
      model: MODEL,
      temperature: 0.1,
      max_tokens: 512,
      response_format: {
        type: 'json_schema',
        json_schema: {
          name: 'line_transcription',
          strict: true,
          schema: {
            type: 'object',
            properties: {
              text: { type: 'string' },
              legible: { type: 'boolean' },
              confidence: { type: 'number' },
            },
            required: ['text', 'legible', 'confidence'],
            additionalProperties: false,
          },
        },
      },
      messages: [
        {
          role: 'system',
          content:
            'És um motor rigoroso de transcrição documental HTR/OCR para português europeu. ' +
            'Transcreve apenas o que está visível e responde exclusivamente com JSON válido.',
        },
        {
          role: 'user',
          content: [
            { type: 'image_url', image_url: { url: imageDataUrl, detail: 'high' } },
            { type: 'text', text: promptText },
          ],
        },
      ],
    }),
  });

  const payload = (await response.json().catch(() => ({}))) as {
    error?: { message?: string; code?: number | string };
    choices?: Array<{ message?: { content?: string | Array<{ text?: string }> } }>;
    usage?: { prompt_tokens?: number; completion_tokens?: number; cost?: number };
    model?: string;
  };

  if (!response.ok) {
    const message = payload.error?.message || `OpenRouter respondeu HTTP ${response.status}.`;
    throw Object.assign(new Error(message), { status: response.status });
  }

  const content = payload.choices?.[0]?.message?.content;
  const rawText = Array.isArray(content)
    ? content.map((part) => part.text ?? '').join('').trim()
    : (content ?? '').trim();
  let parsed: { text?: string; legible?: boolean; confidence?: number };
  try {
    parsed = JSON.parse(rawText || '{}');
  } catch {
    parsed = { text: rawText || '[ilegível]', legible: Boolean(rawText), confidence: 0.72 };
  }

  const tokensIn = payload.usage?.prompt_tokens ?? 0;
  const tokensOut = payload.usage?.completion_tokens ?? 0;
  const costUsd = payload.usage?.cost ?? 0;
  const cleanText = (parsed.text ?? '').trim() || '[ilegível]';
  const legible = parsed.legible ?? cleanText !== '[ilegível]';
  const confidence = Math.max(0.05, Math.min(0.99, Number(parsed.confidence ?? (legible ? 0.88 : 0.25))));

  return {
    text: legible ? cleanText : '[ilegível]',
    legible,
    confidence,
    tokensIn,
    tokensOut,
    costEur: Number((costUsd * USD_TO_EUR).toFixed(6)),
    latencyMs: Date.now() - startedAt,
    model: payload.model ?? MODEL,
  };
}

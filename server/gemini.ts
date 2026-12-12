import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';

export interface LineTranscriptionResponse {
  text: string;
  legible: boolean;
  confidence: number;
  tokensIn: number;
  tokensOut: number;
  costEur: number;
  latencyMs: number;
  model: string;
}

let cachedClient: GoogleGenAI | null = null;

function getClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY não configurada no ambiente do servidor.');
  }
  if (!cachedClient) {
    cachedClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }
  return cachedClient;
}

const LINE_TRANSCRIPTION_PROMPT =
  'Transcreve fielmente o texto manuscrito ou impresso desta linha em português (PT-PT). ' +
  'Preserva a ortografia original, números, pontuações e abreviaturas visíveis sem corrigir nem expandir. ' +
  'Se a linha estiver completamente ilegível, devolve legible=false e text="[ilegível]". ' +
  'Não inventes palavras que não estejam visíveis na imagem.';

export async function transcribeLineCropWithGemini(
  imageDataUrl: string,
  hintContext?: string
): Promise<LineTranscriptionResponse> {
  const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/.exec(imageDataUrl);
  if (!match) {
    throw new Error('Formato de recorte de linha inválido (esperado Data URL de imagem).');
  }

  const mimeType = match[1];
  const base64Data = match[2];
  const model = 'gemini-4-hydrogen';
  const ai = getClient();

  const promptText = hintContext
    ? `${LINE_TRANSCRIPTION_PROMPT}\nContexto do rótulo adjacente (apenas referência semântica): ${hintContext}`
    : LINE_TRANSCRIPTION_PROMPT;

  const startedAt = Date.now();
  const response = await ai.models.generateContent({
    model,
    contents: {
      parts: [
        {
          inlineData: {
            mimeType,
            data: base64Data,
          },
        },
        { text: promptText },
      ],
    },
    config: {
      systemInstruction:
        'És um motor rigoroso de transcrição documental HTR/OCR para português europeu. Responde apenas no esquema JSON pedido.',
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          text: {
            type: Type.STRING,
            description: 'Transcrição exata da linha ou [ilegível].',
          },
          legible: {
            type: Type.BOOLEAN,
            description: 'Verdadeiro se a linha puder ser lida com segurança.',
          },
          confidence: {
            type: Type.NUMBER,
            description: 'Confiança estimada entre 0.0 e 1.0.',
          },
        },
        required: ['text', 'legible', 'confidence'],
      },
      thinkingConfig: {
        thinkingLevel: ThinkingLevel.LOW,
      },
    },
  });

  const latencyMs = Date.now() - startedAt;
  const rawJson = (response.text ?? '{}').trim();
  let parsed: { text?: string; legible?: boolean; confidence?: number } = {};
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    parsed = { text: rawJson || '[ilegível]', legible: Boolean(rawJson), confidence: 0.72 };
  }

  const tokensIn = response.usageMetadata?.promptTokenCount ?? 260;
  const tokensOut = response.usageMetadata?.candidatesTokenCount ?? 24;
  // Approximate Flash-tier pricing converted to EUR
  const costEur = Number(((tokensIn * 0.0000001 + tokensOut * 0.0000004) * 0.92).toFixed(6));

  const cleanText = (parsed.text ?? '').trim() || '[ilegível]';
  const legible = parsed.legible ?? cleanText !== '[ilegível]';
  const confidence = Math.max(0.05, Math.min(0.99, Number(parsed.confidence ?? (legible ? 0.88 : 0.25))));

  return {
    text: legible ? cleanText : '[ilegível]',
    legible,
    confidence,
    tokensIn,
    tokensOut,
    costEur,
    latencyMs,
    model,
  };
}

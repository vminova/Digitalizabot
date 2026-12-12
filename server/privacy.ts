export interface PIICheckResult {
  blocked: boolean;
  reasons: string[];
}

export function isValidPortugueseNIF(raw: string): boolean {
  const digits = raw.replace(/\D/g, '');
  if (!/^\d{9}$/.test(digits)) return false;
  const first = digits[0];
  if (!['1', '2', '3', '5', '6', '8', '9'].includes(first)) return false;
  let total = 0;
  for (let i = 0; i < 8; i++) {
    total += Number(digits[i]) * (9 - i);
  }
  const rem = total % 11;
  const check = rem < 2 ? 0 : 11 - rem;
  return check === Number(digits[8]);
}

export function isValidPortugueseIBAN(raw: string): boolean {
  const cleaned = raw.replace(/\s+/g, '').toUpperCase();
  if (!/^PT50\d{21}$/.test(cleaned)) return false;
  const rearranged = cleaned.slice(4) + cleaned.slice(0, 4);
  let numeric = '';
  for (const ch of rearranged) {
    const code = ch.charCodeAt(0);
    numeric += code >= 65 && code <= 90 ? String(code - 55) : ch;
  }
  let mod = 0;
  for (let i = 0; i < numeric.length; i++) {
    mod = (mod * 10 + Number(numeric[i])) % 97;
  }
  return mod === 1;
}

export function inspectPII(textCandidates: string[], enabled: boolean): PIICheckResult {
  if (!enabled) return { blocked: false, reasons: [] };
  const combined = textCandidates.filter(Boolean).join(' ').trim();
  if (!combined) return { blocked: false, reasons: [] };

  const reasons: string[] = [];

  // Portuguese IBAN
  if (/\bPT\s*50(?:\s*\d){15,21}\b/i.test(combined)) {
    reasons.push('IBAN detetado');
  }

  // Email address
  if (/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i.test(combined)) {
    reasons.push('Endereço de e-mail detetado');
  }

  // Portuguese NIF / NISS candidates (9 or 11 digits)
  const nineDigitMatches = combined.match(/\b\d{9}\b/g) ?? [];
  for (const m of nineDigitMatches) {
    if (isValidPortugueseNIF(m)) {
      reasons.push('NIF português válido detetado');
      break;
    }
  }
  if (/\b[12]\d{10}\b/.test(combined)) {
    reasons.push('Possível NISS detetado');
  }

  // Cartão de Cidadão pattern (e.g., 12345678 9 ZZ0)
  if (/\b\d{8}\s*\d\s*[A-Z]{2}\d\b/i.test(combined)) {
    reasons.push('Cartão de Cidadão detetado');
  }

  return {
    blocked: reasons.length > 0,
    reasons,
  };
}

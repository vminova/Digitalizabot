/**
 * Generates realistic mixed (printed + handwritten) Portuguese documents on Canvas
 * so users can immediately test local printed OCR, Gemini handwritten escalation,
 * morphological grid preservation, in-place visual reconstruction, and schema validation.
 */
function drawHandwrittenText(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  size = 25,
  slant = -0.14,
  inkColor = '#1d3b7a'
): void {
  ctx.save();
  ctx.translate(x, y);
  ctx.transform(1, 0, slant, 1, 0, 0);
  ctx.font = `italic 500 ${size}px "Segoe Script", "Bradley Hand", "Comic Sans MS", cursive`;
  ctx.fillStyle = inkColor;

  let cursorX = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const jitterY = Math.sin(i * 1.7) * 1.4;
    ctx.fillText(ch, cursorX, jitterY);
    cursorX += ctx.measureText(ch).width * 0.96;
  }
  ctx.restore();
}

export async function createMixedSampleDocumentFile(
  kind: 'ficha' | 'fatura'
): Promise<File> {
  const w = 1100;
  const h = 1480;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d')!;

  // Warm natural scanned paper background
  ctx.fillStyle = '#fcfbf7';
  ctx.fillRect(0, 0, w, h);

  // Subtle paper border frame
  ctx.strokeStyle = '#334155';
  ctx.lineWidth = 2;
  ctx.strokeRect(56, 56, w - 112, h - 112);

  if (kind === 'ficha') {
    // Printed Header
    ctx.fillStyle = '#0f172a';
    ctx.font = 'bold 28px Arial, sans-serif';
    ctx.fillText('FICHA DE REGISTO E ATENDIMENTO', 92, 120);

    ctx.font = '18px Arial, sans-serif';
    ctx.fillStyle = '#475569';
    ctx.fillText('Serviços Administrativos · Arquivo Municipal do Porto', 92, 152);

    ctx.strokeStyle = '#1e293b';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(92, 176);
    ctx.lineTo(w - 92, 176);
    ctx.stroke();

    // Printed form labels + underlined fill zones + handwritten values
    const fields: Array<{ label: string; value: string; y: number; ink?: string }> = [
      { label: 'Nome Completo:', value: 'António Manuel Ferreira da Silva', y: 245 },
      { label: 'Data de Registo:', value: '14/10/2026', y: 315 },
      { label: 'Localidade:', value: 'Matosinhos, Rua Brito Capelo 42', y: 385 },
      { label: 'Valor Total:', value: '148,50 EUR', y: 455 },
    ];

    for (const f of fields) {
      ctx.fillStyle = '#0f172a';
      ctx.font = 'bold 21px Arial, sans-serif';
      ctx.fillText(f.label, 92, f.y);

      ctx.strokeStyle = '#64748b';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(295, f.y + 8);
      ctx.lineTo(w - 92, f.y + 8);
      ctx.stroke();

      drawHandwrittenText(ctx, f.value, 312, f.y - 2, 26, -0.15, f.ink || '#1d3b7a');
    }

    // Printed Table Grid with Handwritten Entries
    ctx.fillStyle = '#0f172a';
    ctx.font = 'bold 21px Arial, sans-serif';
    ctx.fillText('Registo de Diligências Efetuadas:', 92, 540);

    const tableTop = 568;
    const rowH = 68;
    const cols = [92, 240, 760, w - 92];

    ctx.strokeStyle = '#1e293b';
    ctx.lineWidth = 2;
    for (let r = 0; r <= 4; r++) {
      ctx.beginPath();
      ctx.moveTo(cols[0], tableTop + r * rowH);
      ctx.lineTo(cols[3], tableTop + r * rowH);
      ctx.stroke();
    }
    for (const cx of cols) {
      ctx.beginPath();
      ctx.moveTo(cx, tableTop);
      ctx.lineTo(cx, tableTop + 4 * rowH);
      ctx.stroke();
    }

    ctx.font = 'bold 19px Arial, sans-serif';
    ctx.fillStyle = '#0f172a';
    ctx.fillText('Código', 110, tableTop + 42);
    ctx.fillText('Descrição da Ocorrência', 260, tableTop + 42);
    ctx.fillText('Estado', 785, tableTop + 42);

    const tableRows = [
      ['DOC-01', 'Entrega de certidão predial autenticada', 'Concluído'],
      ['DOC-02', 'Verificação de assinatura presencial', 'Validado'],
      ['DOC-03', 'Arquivo complementar em pasta física', 'Pendente'],
    ];

    tableRows.forEach((row, idx) => {
      const y = tableTop + (idx + 1) * rowH + 44;
      drawHandwrittenText(ctx, row[0], 108, y, 22, -0.1);
      drawHandwrittenText(ctx, row[1], 256, y, 23, -0.13);
      drawHandwrittenText(ctx, row[2], 780, y, 23, -0.12);
    });

    // Handwritten Notes Block
    ctx.fillStyle = '#0f172a';
    ctx.font = 'bold 21px Arial, sans-serif';
    ctx.fillText('Observações Manuscritas:', 92, 920);

    drawHandwrittenText(
      ctx,
      'Documento conferido pelo balcão central sem rasuras.',
      100,
      975,
      26,
      -0.15,
      '#1e293b'
    );
    drawHandwrittenText(
      ctx,
      'Solicitada cópia digitalizada para arquivo histórico.',
      100,
      1030,
      26,
      -0.14,
      '#1e293b'
    );

    const blob = await new Promise<Blob>((res) => canvas.toBlob((b) => res(b!), 'image/png'));
    return new File([blob], 'Ficha_Atendimento_Mista.png', { type: 'image/png' });
  }

  // Sample 2: Fatura / Guia de Remessa Mista
  ctx.fillStyle = '#0f172a';
  ctx.font = 'bold 28px Arial, sans-serif';
  ctx.fillText('GUIA DE REMESSA E RECEÇÃO N.º 2026/084', 92, 120);

  ctx.font = '18px Arial, sans-serif';
  ctx.fillStyle = '#475569';
  ctx.fillText('Armazém Central · Logística Norte, Lda.', 92, 152);

  ctx.fillStyle = '#0f172a';
  ctx.font = 'bold 20px Arial, sans-serif';
  ctx.fillText('Entidade:', 92, 230);
  drawHandwrittenText(ctx, 'Oficina Gráfica do Douro, Lda.', 230, 228, 25, -0.14);

  ctx.fillText('Data:', 92, 295);
  drawHandwrittenText(ctx, '11/12/2026', 230, 293, 25, -0.12);

  ctx.fillText('Total (€):', 92, 360);
  drawHandwrittenText(ctx, '425,80', 230, 358, 25, -0.12);

  const tTop = 430;
  const rH = 68;
  const tCols = [92, 620, 800, w - 92];
  ctx.strokeStyle = '#1e293b';
  ctx.lineWidth = 2;
  for (let r = 0; r <= 4; r++) {
    ctx.beginPath();
    ctx.moveTo(tCols[0], tTop + r * rH);
    ctx.lineTo(tCols[3], tTop + r * rH);
    ctx.stroke();
  }
  for (const cx of tCols) {
    ctx.beginPath();
    ctx.moveTo(cx, tTop);
    ctx.lineTo(cx, tTop + 4 * rH);
    ctx.stroke();
  }

  ctx.font = 'bold 19px Arial, sans-serif';
  ctx.fillText('Artigo / Material', 110, tTop + 42);
  ctx.fillText('Qtd.', 640, tTop + 42);
  ctx.fillText('Subtotal', 820, tTop + 42);

  const items = [
    ['Resmas Papel Arquivo A4 90g', '12', '186,00'],
    ['Caixas Conservação Sem Ácido', '08', '159,80'],
    ['Marcadores Tinta Permanente', '10', '80,00'],
  ];
  items.forEach((row, i) => {
    const y = tTop + (i + 1) * rH + 44;
    drawHandwrittenText(ctx, row[0], 110, y, 23, -0.13);
    drawHandwrittenText(ctx, row[1], 650, y, 23, -0.1);
    drawHandwrittenText(ctx, row[2], 825, y, 23, -0.1);
  });

  const blob = await new Promise<Blob>((res) => canvas.toBlob((b) => res(b!), 'image/png'));
  return new File([blob], 'Guia_Remessa_Mista.png', { type: 'image/png' });
}

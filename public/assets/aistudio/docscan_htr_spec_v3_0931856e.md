# DocScan HTR v3 — Especificação Técnica (modular, validada por ablation)

> Usa este ficheiro como prompt/especificação principal para um agente de código gerar a aplicação completa.
> Idioma da UI: português (PT-PT). Código, identificadores e comentários em inglês.
> **Mudança principal da v3:** todos os módulos avançados são **opcionais e ativados por feature flag**. Só ficam ativos por defeito os que provarem ganho no golden set (secção 11, *ablation*).

---

## 1. Objetivo

Aplicação web **self-hosted**, **CPU-first**, para digitalização de documentos com texto **impresso e manuscrito** (misto na mesma página), vindos de:

- **Scanners** (PDF multi-página, TIFF/PNG/JPEG, 200–600 DPI).
- **Câmara de telemóvel** (PWA com controlo de qualidade e retificação geométrica no dispositivo).

O sistema:

1. Lê com modelos locais e calibra a incerteza por fonte (`scanner` vs `mobile_camera`).
2. Escala para **IA externa** só nas linhas duvidosas e livres de PII bloqueada.
3. Encaminha conflitos para **revisão humana** priorizada por valor de informação (incerteza + diversidade + custo).
4. **Aprende continuamente** com correções humanas (`gold`) e exemplos `silver` **filtrados por ruído de rótulo**, com replay e promoção validada estatisticamente.
5. Produz PDF pesquisável (camada de texto alinhada às baselines), JSON e Markdown, com pesquisa fuzzy.

## 2. Princípios

- **Simplicidade primeiro:** o MVP corre a linha de base (secção 11.1). Cada módulo extra tem de justificar o seu custo de CPU e manutenção.
- **Medir antes de ligar:** nenhum módulo entra em produção sem ablation no golden set.
- **Edge vs servidor:** o telemóvel faz só quality gate, 4 cantos, retificação perspética e normalização suave de luz em RGB/cinzento. **Proibido** enviar binarização 1-bit como fonte única ou usar OCR nativo do SO como transcrição canónica.
- **RGPD por desenho:** à IA externa vão só recortes mascarados por polígono de baseline; gate local de PII; modo `strict_no_external_ai` por documento/pasta; auditoria em `ai_calls`.
- **Reprodutibilidade:** cada linha regista `model_version_id`, `calibration_profile_id`, `capture_source`, `writer_id` (se conhecido).
- **Rótulos são ruidosos:** `silver` nunca é tratado como verdade. Passa por filtro de ruído antes de treinar.

## 3. Stack

| Camada | Tecnologia | Notas |
|---|---|---|
| API | Python 3.11+, FastAPI, Pydantic v2 | Async I/O |
| Filas | Celery + Redis | Filas por motor (layout, printed, htr, ai, train) |
| BD | PostgreSQL 16 (`pg_trgm`, `unaccent`, FTS `portuguese`) + SQLAlchemy + Alembic | SQLite só em testes |
| Armazenamento | MinIO ou FS sharded (`ab/cd/sha.webp`) | Recortes WebP lossless; originais preservados |
| Frontend | React + Vite + TS + Tailwind + OpenCV.js (WASM) | Viewer SVG/Canvas; PWA de captura |
| PDF/imagem | `pypdfium2`, `pikepdf`, OpenCV headless, Pillow | Render em `/dev/shm` |
| Layout | Docling (`do_ocr=False`) + Kraken BLLA | Dewarp opcional (ONNX) |
| Classificador de região | Baseline: heurística de confiança. **Opcional:** SWT + micro-CNN ONNX INT8 | Interface `RegionClassifier` |
| OCR impresso | RapidOCR (ONNX Runtime / OpenVINO) | Threads por núcleo físico |
| HTR | Kraken (ONNX/TorchScript) + PyLaia opcional | Width bucketing |
| Modelo de linguagem | **Opcional:** KenLM 5-gramas de caracteres PT | Shallow fusion + perplexidade |
| Fusão | **Opcional:** MBR decoding; ROVER protegido | Interface `EnsembleDecoder` |
| Calibração | Temperature scaling; **opcional:** predição conformal | Perfis por fonte |
| Filtro de ruído | **Novo:** confident learning (validação cruzada + poda) | Aplicado ao `silver` |
| Seleção de revisão | **Novo:** score incerteza × diversidade ÷ custo, em lote | K-Means sobre candidatos incertos |
| Adaptação por escritor | **Opcional/experimental:** LoRA por escritor ou in-context | Só se `writer_id` recorrente |
| Treino | `ketos train --load` + (opcional) LwF/SWA | Job isolado |
| Avaliação | `jiwer`/`rapidfuzz` + paired bootstrap com intervalos de confiança | Golden set vivo |
| Observabilidade | Prometheus, Grafana, OpenTelemetry | Inclui deteção de deriva |
| Deploy | Docker Compose (api, worker-layout, worker-printed, worker-htr, worker-ai, worker-train, redis, postgres, minio, frontend, nginx) | `mem_limit`, `OMP_NUM_THREADS` |

## 4. Arquitetura

```
Scanner / pasta vigiada          Câmara móvel (PWA / WASM)
   (PDF/TIFF/PNG)                 quality gate + 4 cantos + normalização
          └──────────────┬─────────────────┘
                         ▼
        [Ingestão] SHA-256 + dHash/pHash (dedup)
                         ▼
        [Triagem] texto nativo? ──sim──► extração direta
                         │não
                         ▼
        [Pré-processamento] EXIF, deskew, dewarp residual (mobile)
                         ▼
        [Layout + classificação de região]
            printed ─► RapidOCR      handwritten ─► Kraken
                         ▼
        [Confiança calibrada por fonte (+ KenLM opcional)]
                         │
        ┌────────────────┼──────────────────────┐
     confiança alta   zona cinzenta         baixa / desacordo
     (accepted)     [TTA + fusão opcional]        │
                         │ concorda               │
                      accepted ──────┐            ▼
                                     │      [Gate PII/RGPD]
                                     │       ├─ bloqueado ─► revisão
                                     │       └─ ok ─► IA externa (polígono mascarado)
                                     │                    │
                                     │      concordam ────┴──── discordam
                                     │         silver            conflict
                                     │           │                   │
                                     │   [Filtro de ruído]    [Revisão em lote
                                     │   (confident learning)  com seleção ativa]
                                     │           │                   │
                                     └──► Dataset ◄──── gold ◄───────┘
                                              ▼
                      [Retreino: core-set replay + (opcional) LwF/SWA]
                                              ▼
                  [Golden set vivo + bootstrap com IC95] ─► promove ou rollback
                                              ▼
                      [Monitorização de deriva] ─► recalibra / pausa auto-aceitação
```

## 5. Modelo de dados (PostgreSQL)

```sql
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS unaccent;

documents(
  id UUID PRIMARY KEY, filename TEXT NOT NULL, sha256 CHAR(64) NOT NULL,
  capture_source TEXT NOT NULL CHECK (capture_source IN ('scanner','mobile_camera','digital_upload')),
  writer_id UUID,                          -- opcional, para adaptação por escritor
  strict_offline BOOL NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL, owner_id UUID REFERENCES users(id),
  created_at TIMESTAMPTZ DEFAULT now()
);

pages(
  id UUID PRIMARY KEY, document_id UUID REFERENCES documents(id) ON DELETE CASCADE,
  page_no INT NOT NULL, sha256 CHAR(64) NOT NULL, phash BIGINT,
  kind TEXT NOT NULL CHECK (kind IN ('native','scanned')),
  width INT NOT NULL, height INT NOT NULL,
  capture_metadata JSONB DEFAULT '{}',     -- blur_score, glare_pct, effective_dpi, skew_deg
  status TEXT NOT NULL
);

regions(
  id UUID PRIMARY KEY, page_id UUID REFERENCES pages(id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK (type IN ('printed','handwritten','table','figure')),
  classifier_conf REAL, bbox JSONB NOT NULL, polygon JSONB,
  reading_order INT NOT NULL, text_normalized TEXT,
  search_vector tsvector GENERATED ALWAYS AS (to_tsvector('portuguese', coalesce(text_normalized,''))) STORED
);

lines(
  id UUID PRIMARY KEY, region_id UUID REFERENCES regions(id) ON DELETE CASCADE,
  page_id UUID REFERENCES pages(id) ON DELETE CASCADE,
  bbox JSONB NOT NULL, baseline JSONB, boundary_polygon JSONB,
  image_path TEXT NOT NULL, image_sha256 CHAR(64) NOT NULL, image_phash BIGINT,
  ink_density REAL,
  text_local TEXT, conf_raw REAL, conf_calibrated REAL,
  ctc_entropy REAL, beam_margin REAL, lm_perplexity REAL,
  text_ai TEXT, conf_ai REAL, text_final TEXT,
  state TEXT NOT NULL CHECK (state IN ('raw','accepted','silver','conflict','gold','rejected')),
  is_informative_silver BOOL DEFAULT FALSE,
  label_noise_score REAL,                  -- NOVO: prob. de rótulo errado (confident learning)
  noise_filtered BOOL DEFAULT FALSE,       -- NOVO: excluída do treino por ruído
  review_priority REAL,                    -- NOVO: score de seleção ativa
  cluster_id UUID,
  model_version_id UUID REFERENCES model_versions(id),
  calibration_profile_id UUID REFERENCES calibration_profiles(id),
  ai_provider TEXT, pii_blocked BOOL DEFAULT FALSE,
  created_at TIMESTAMPTZ DEFAULT now(), updated_at TIMESTAMPTZ DEFAULT now()
);

line_variants(
  id UUID PRIMARY KEY, line_id UUID REFERENCES lines(id) ON DELETE CASCADE,
  variant TEXT NOT NULL,                   -- original | clahe | sauvola_soft | shear_p2 | shear_m2
  text TEXT NOT NULL, conf_calibrated REAL NOT NULL, beam_hypotheses JSONB
);

calibration_profiles(
  id UUID PRIMARY KEY, model_version_id UUID NOT NULL,
  capture_source TEXT NOT NULL, temperature REAL NOT NULL DEFAULT 1.0,
  method TEXT NOT NULL DEFAULT 'temperature',   -- temperature | conformal
  conformal_alpha REAL, q_hat_high REAL NOT NULL, q_hat_low REAL NOT NULL,
  calibrated_on_lines INT NOT NULL,
  observed_audit_error REAL,               -- NOVO: erro real medido na auditoria
  created_at TIMESTAMPTZ DEFAULT now()
);

model_versions(
  id UUID PRIMARY KEY, name TEXT NOT NULL, engine TEXT NOT NULL,
  parent_id UUID REFERENCES model_versions(id), artifact_path TEXT NOT NULL,
  cer_golden_overall REAL, cer_by_type JSONB, bootstrap_ci95 JSONB,
  trained_on_lines INT, writer_id UUID,    -- NOVO: adaptador por escritor
  promoted BOOL DEFAULT FALSE, created_at TIMESTAMPTZ DEFAULT now()
);

training_runs(
  id UUID PRIMARY KEY, base_model_id UUID REFERENCES model_versions(id),
  new_model_id UUID REFERENCES model_versions(id),
  n_gold INT, n_silver_used INT, n_silver_filtered INT, n_replay_coreset INT,
  params JSONB, bootstrap_p_value REAL, bootstrap_ci95 JSONB,
  status TEXT NOT NULL, started_at TIMESTAMPTZ DEFAULT now(), finished_at TIMESTAMPTZ
);

golden_pages(
  id UUID PRIMARY KEY, page_id UUID UNIQUE REFERENCES pages(id) ON DELETE CASCADE,
  split_group TEXT NOT NULL, category_tags TEXT[],
  origin TEXT NOT NULL DEFAULT 'manual'    -- manual | audit_sample (golden set vivo)
);

audit_samples(                              -- NOVO: deteção de deriva
  id UUID PRIMARY KEY, line_id UUID REFERENCES lines(id),
  capture_source TEXT, model_version_id UUID, text_auto TEXT, text_human TEXT,
  cer REAL, created_at TIMESTAMPTZ DEFAULT now()
);

ai_calls(
  id UUID PRIMARY KEY, line_id UUID REFERENCES lines(id), provider TEXT NOT NULL,
  model TEXT NOT NULL, batched_sprite BOOL DEFAULT FALSE,
  tokens_in INT, tokens_out INT, cost_eur NUMERIC(10,6), latency_ms INT,
  created_at TIMESTAMPTZ DEFAULT now()
);

reviews(
  id UUID PRIMARY KEY, line_id UUID REFERENCES lines(id), cluster_id UUID,
  user_id UUID REFERENCES users(id), text_before TEXT, text_after TEXT,
  bulk_applied_count INT DEFAULT 1, seconds REAL, created_at TIMESTAMPTZ DEFAULT now()
);

feature_flags(key TEXT PRIMARY KEY, enabled BOOL NOT NULL, ablation_result JSONB);  -- NOVO
settings(key TEXT PRIMARY KEY, value JSONB NOT NULL);

CREATE INDEX idx_lines_review_queue ON lines(review_priority DESC) WHERE state IN ('conflict','raw');
CREATE INDEX idx_lines_cache ON lines(image_sha256, model_version_id);
CREATE INDEX idx_lines_phash ON lines(image_phash) WHERE image_phash IS NOT NULL;
CREATE INDEX idx_pages_sha256 ON pages(sha256);
CREATE INDEX idx_regions_fts ON regions USING GIN (search_vector);
CREATE INDEX idx_regions_trgm ON regions USING GIN (text_normalized gin_trgm_ops);
```

Restrição obrigatória: nenhuma linha de páginas em `golden_pages` pode ser usada em treino, validação ou calibração (constraint/trigger + teste automático). Linhas `audit_samples` promovidas ao golden set saem imediatamente do dataset de treino.

## 6. Pipeline

### 6.1 Captura móvel (edge)
Quando `capture_source == 'mobile_camera'`, o frontend executa antes do upload:
1. **Quality gate:** variância do Laplaciano normalizada, fração de píxeis saturados (`V>250` e `S<15`) abaixo de `max_glare_ratio`, resolução efetiva ≥ 200 PPI equivalente A4.
2. **Retificação:** deteção dos 4 cantos, `warpPerspective`, orientação EXIF.
3. **Normalização de luz** (divisão gaussiana/closing) mantendo RGB ou cinzento 8-bit.
4. Upload com metadados. Qualquer OCR rápido local só preenche `mobile_draft_hint` (nome sugerido), nunca `text_local`.

### 6.2 Ingestão e cache
- Render de PDF com `pypdfium2` para NumPy em `/dev/shm`.
- Página com texto nativo válido (validar camada OCR antiga por perplexidade, se KenLM ativo) → extração direta.
- `sha256` + `dHash`. Regiões impressas repetidas (cabeçalhos, carimbos) com Hamming ≤ 2 e razão de aspeto ±2% reutilizam resultado em cache.
- Dewarp polinomial/ONNX só se houver curvatura residual significativa e a flag estiver ativa.

### 6.3 Classificação de regiões
Interface `RegionClassifier` (classe abstrata com `classify(region_crop) -> (type, conf)`).
- **Baseline:** heurística (RapidOCR de baixa confiança ou texto sem sentido → manuscrito).
- **Opcional (`flag: swt_classifier`):** SWT (razão σ/μ da largura de traço, regularidade de altura) + micro-CNN ONNX INT8.
- Páginas com > 30% de regiões manuscritas usam Kraken BLLA para baselines e polígonos.

### 6.4 Reconhecimento
```python
@dataclass
class RecognitionResult:
    text: str
    conf_raw: float
    ctc_entropy: float
    beam_margin: float
    beam_hypotheses: list[tuple[str, float]]

class Recognizer(ABC):
    @abstractmethod
    def recognize_batch(self, line_images: list[np.ndarray]) -> list[RecognitionResult]: ...
```
- **Width bucketing** (`[256,512,1024,2048]`) para lotes em ONNX/OpenVINO.
- **Shallow fusion KenLM** (`flag: kenlm`): `log P_CTC + λ log P_LM`. Ativar só se o ablation mostrar ganho; avaliar também o custo de CPU do beam search.

### 6.5 Calibração e decisão
- **Baseline:** temperature scaling por `capture_source`, com limiares `t_high`/`t_low` escolhidos numa partição de calibração (nunca no golden set).
- **Opcional (`flag: conformal`):** predição conformal para obter `q_hat_high`/`q_hat_low`.
- **Aviso crítico:** a garantia conformal só vale com amostras de calibração e produção trocáveis. Com documentos novos ou câmara móvel há *distribution shift*, por isso o sistema trata a garantia como **indicador**, e mede o erro real nas amostras de auditoria (`observed_audit_error`). Se divergir do `alpha` alvo, recalibra ou pausa a auto-aceitação.
- **Zona cinzenta:** TTA alinhado à baseline (`original, clahe, sauvola_soft, shear_p2, shear_m2`, sem rotações arbitrárias) + fusão (`mbr` ou `protected_rover`, configurável). Se as variantes divergem, escala.

### 6.6 IA externa e privacidade
- Verificar `strict_offline` e orçamento diário.
- `PIIGate` local (NIF, NISS, IBAN, CC, e-mail, termos configuráveis). Se bloqueado → `pii_blocked=True` → fallback local pesado opcional ou `conflict`.
- `PolygonMasker`: pixels fora do `boundary_polygon` substituídos pela cor mediana do fundo.
- Temperatura 0, saída JSON:
  > "Transcreve fielmente a linha manuscrita em português. Preserva a ortografia original e abreviaturas visíveis sem corrigir nem expandir. Se ilegível, devolve `legible: false`. Responde só JSON: `{"text": "...", "legible": true|false}`."
- **Sprite-sheet** (`flag: ai_sprite_batch`, desativado por defeito): só ativar após teste de precisão no golden set, porque agrupar linhas de documentos diferentes numa chamada pode degradar a leitura.
- Pós-IA: concordância (`norm_edit_dist <= agree_edit_distance`) → `silver`; discordância → `conflict`. `is_informative_silver=True` só se a confiança local estava na zona cinzenta.

### 6.7 Filtro de ruído no silver (NOVO)
Motivação: local e IA podem concordar e estar errados do mesmo modo (erro correlacionado). O `silver` é um rótulo ruidoso.

1. Antes de cada retreino, dividir as linhas `gold`+`silver` em K folds por documento.
2. Treinar/avaliar em validação cruzada e calcular, para cada linha `silver`, a verosimilhança do texto-rótulo sob o modelo que **não a viu**.
3. Estimar `label_noise_score` por limiar de confiança por classe de comprimento/tipo (princípio *prune, count, rank* do confident learning): linhas com rótulo improvável sob o modelo fora da fold ficam marcadas `noise_filtered=True`.
4. Treinar só com `gold` + `silver` não filtrado. Reponderar por qualidade estimada.
5. Reportar em `training_runs` quantas linhas foram filtradas (`n_silver_filtered`).
6. **Opcional (`flag: co_teaching`):** dois modelos (ex.: Kraken e PyLaia) escolhem as amostras de menor perda e treinam-se mutuamente. Custa uma segunda CPU de treino, por isso só se o filtro simples não chegar.

### 6.8 Revisão humana com seleção ativa (NOVO)
- **Score:** `review_priority = (incerteza · diversidade · valor_do_cluster) / custo_estimado`, onde o custo estima o tempo de revisão (comprimento da linha, legibilidade, `ink_density`).
- **Seleção em lote com diversidade:** pré-filtrar as N linhas mais incertas, agrupar por K-Means (embeddings visuais + lexicais) e escolher representantes de cada cluster, evitando quase duplicados.
- Excluir borrões ilegíveis (`ink_density < min_ink_threshold`) do topo da fila.
- **Revisão em lote por cluster:** corrigir o centroide e aplicar ao cluster, com confirmação individual disponível.
- **Auditoria:** 3% das `accepted` e 5% das `silver`, guardadas em `audit_samples`. Servem para medir erro real, detetar deriva e alimentar o golden set vivo.

### 6.9 Adaptação por escritor (opcional, experimental)
`flag: writer_adaptation`. Só para documentos com `writer_id` recorrente e dados suficientes.
- **Opção A:** adaptador LoRA/fine-tuning leve por escritor sobre o modelo global, guardado como `model_versions.writer_id`.
- **Opção B (investigação recente, validar antes de integrar):** adaptação em inferência por contexto, com poucos exemplos do escritor e sem atualizar pesos.
- Comparar sempre contra o modelo global no golden set por escritor. Usar apenas onde ganha. Estilos bem cobertos no pré-treino beneficiam menos.

### 6.10 Exportação
- PDF pesquisável com texto invisível (`3 Tr`) via `pikepdf`, alinhado às baselines.
- JSON e Markdown com `capture_source`, confiança calibrada, estado e versão do modelo.
- Pesquisa: FTS `portuguese` + `pg_trgm`, com des-hifenização de quebras de linha.

## 7. Aprendizagem contínua

1. **Gatilho:** N novas linhas úteis (`gold` + `informative_silver` não filtrado, ex.: 500) ou agenda semanal.
2. **Dataset:** isolamento por documento; golden set e `audit_samples` promovidos excluídos; **core-set replay** (25–30%) com diversidade entre `printed`, `handwritten`, `scanner`, `mobile_camera`; pesos `gold=3`, `silver=1`.
3. **Filtro de ruído** (6.7) antes do treino.
4. **Treino:** `ketos train --load <modelo_promovido> --resize union` com Albumentations suave (inclui iluminação/perspetiva leves). Opcional: LwF e SWA nos últimos 3 checkpoints. **Verificar sempre a sintaxe do `ketos` instalado**, porque opções e formatos de modelo mudam entre versões.
5. **Avaliação:** golden set estratificado, CER por categoria, bootstrap pareado por página (1000 reamostragens) com **intervalos de confiança de 95%**.
6. **Promoção exige:** redução relativa do CER global ≥ `min_relative_gain`; o IC95 da diferença não inclui zero (ou p < 0,05); nenhuma categoria piora mais de `max_category_regression`. Com golden set pequeno, o teste tem pouco poder: reportar o IC e não bloquear só por p-valor quando o IC for muito largo, marcando como "inconclusivo" e acumulando mais dados.
7. **Golden set vivo:** `audit_samples` confirmados por humano entram gradualmente (etiquetados `origin=audit_sample`), aumentando o poder estatístico.
8. **Recalibrar** os perfis `scanner` e `mobile_camera` após cada promoção.
9. **Paragem e rollback:** 2 ciclos consecutivos sem ganho, ou piora do CER, pausam o auto-treino e alertam. Rollback em 1 clique.

## 8. Deteção de deriva (NOVO)

- Métricas por `capture_source` e versão: erro real nas `audit_samples`, distribuição de `conf_calibrated`, % de linhas escaladas, taxa de rejeição móvel.
- Alerta se `observed_audit_error` > `drift_tolerance` × `alpha` durante uma janela móvel.
- Ação automática: reduzir a auto-aceitação (subir `t_high`), forçar recalibração e notificar o admin.

## 9. Configuração (`config.yaml` v3)

```yaml
features:                       # todas desligadas até passarem no ablation
  kenlm: false
  conformal: false
  mbr_fusion: false
  swt_classifier: false
  confident_learning: true      # baixo custo, recomendado desde o início
  active_selection: true
  co_teaching: false
  writer_adaptation: false
  ai_sprite_batch: false
  lwf_swa: false

capture:
  mobile_edge:
    min_laplacian_var: 110.0
    max_glare_ratio: 0.03
    min_effective_ppi: 200
    allow_destructive_binarization: false
    enable_draft_hint_only: true

ocr:
  printed_engine: rapidocr
  handwriting_engine: kraken
  base_model: "<caminho_ou_nome_do_modelo_kraken>"
  kenlm_model: "/models/pt_char_5gram.binary"
  kenlm_alpha: 0.35
  max_ood_perplexity: 18.0

calibration:
  method: temperature           # temperature | conformal
  conformal_alpha: 0.05
  fallback_t_high: 0.90
  fallback_t_low: 0.60
  agree_edit_distance: 0.10
  drift_tolerance: 2.0

tta:
  enabled: true
  variants: [original, clahe, sauvola_soft, shear_p2, shear_m2]
  fusion_method: protected_rover   # protected_rover | mbr
  rover_max_edit_distance: 0.20

ai:
  enabled: true
  provider: gemini                 # gemini | openai | anthropic
  send: polygon_masked_line_only
  pii_gate_enabled: true
  max_cost_per_day_eur: 5.0

active_learning:
  candidate_pool: 2000
  n_clusters: 50
  min_ink_threshold: 0.02
  weights: {uncertainty: 1.0, diversity: 0.7, cost: 0.5}

noise_filter:
  folds: 5
  prune_fraction_max: 0.30
  split_by: document

training:
  trigger_new_lines: 500
  replay_strategy: coreset_diversity
  replay_ratio: 0.25
  weight_gold: 3
  weight_silver: 1
  only_informative_silver: true
  min_relative_gain: 0.03
  bootstrap_resamples: 1000
  bootstrap_alpha: 0.05
  max_category_regression: 0.05

performance:
  queues: {layout_workers: 1, printed_workers: 2, htr_workers: 2, ai_workers: 2}
  onnx_intra_op_threads: 2
  kraken_width_buckets: [256, 512, 1024, 2048]
  quantize_linear_int8: false
  use_shm_preprocessing: true
  phash_dedup_max_hamming: 2
  audit_sample_rate_accepted: 0.03
  audit_sample_rate_silver: 0.05
```

## 10. Estrutura do repositório

```
docscan-htr/
├── docker-compose.yml
├── config.yaml
├── backend/
│   ├── app/
│   │   ├── main.py
│   │   ├── api/                  # routers + WS /api/events + POST /api/mobile/capture
│   │   ├── core/                 # config, security, feature_flags, metrics
│   │   ├── db/                   # models, migrations
│   │   ├── pipeline/
│   │   │   ├── ingest.py  mobile_prep.py  layout.py  classifier.py
│   │   │   ├── printed.py  handwritten.py  calibrate.py  tta.py  fusion.py
│   │   │   ├── privacy.py  router.py  export.py
│   │   │   └── ai_clients/       # gemini.py openai.py anthropic.py (+ sprite batcher opcional)
│   │   ├── learning/
│   │   │   ├── dataset.py        # core-set replay + isolamento golden
│   │   │   ├── noise_filter.py   # NOVO: confident learning
│   │   │   ├── selection.py      # NOVO: seleção ativa em lote
│   │   │   ├── writer.py         # NOVO: adaptação por escritor (opcional)
│   │   │   ├── train.py  evaluate.py  promote.py
│   │   │   └── drift.py          # NOVO: deteção de deriva
│   │   ├── ablation/             # NOVO: runner de ablation
│   │   └── workers/
│   └── tests/
├── frontend/src/
│   ├── components/MobileScanner/ # OpenCV.js WASM
│   └── pages/ (Dashboard, Upload, MobileCapture, Document, ReviewCluster, Golden, Models, Ablation, Drift, Settings, Search)
├── scripts/ (fetch_base_model.sh, build_kenlm.sh, export_kraken_onnx.py, remote_train.sh)
└── docs/
```

## 11. Ablation e validação (NOVO)

### 11.1 Linha de base (MVP)
Docling + RapidOCR + Kraken (modelo público afinado) + temperature scaling + limiares fixos + IA externa + revisão simples. Mede CER por categoria, segundos/página, % escalada e custo.

### 11.2 Procedimento
1. Fecha o golden set (≥ 30 a 50 páginas, estratificado por impresso/manuscrito/scanner/mobile). Faz crescer com `audit_samples`.
2. Executa a linha de base e regista métricas.
3. Liga **um módulo de cada vez** (KenLM, MBR, conformal, SWT, filtro de ruído, seleção ativa, sprite, adaptação por escritor...) e regista a variação de CER, CPU, RAM, latência e custo da IA.
4. Mantém só os módulos com ganho relevante e IC95 favorável. Guarda o resultado em `feature_flags.ablation_result`.
5. Repete o ablation após mudanças grandes de dados ou de modelo base.

### 11.3 Para a seleção ativa
Comparar contra seleção aleatória com o mesmo orçamento de linhas revistas. Se a incerteza pura não ganhar, usar mais diversidade. A literatura indica que a amostragem por incerteza pode falhar em certos conjuntos, por isso mede-se.

## 12. API (resumo)

```
POST /api/auth/login
POST /api/documents                   POST /api/mobile/capture
GET  /api/documents[/{id}]            GET  /api/documents/{id}/export?format=pdf|json|md|txt
GET  /api/pages/{id}
GET  /api/review/next?strategy=active
POST /api/lines/{id}/review           POST /api/clusters/{id}/review
POST /api/lines/{id}/reject
GET  /api/search?q=
GET  /api/models                      POST /api/models/{id}/promote   POST /api/models/{id}/rollback
POST /api/training/run                GET  /api/training/runs
POST /api/ablation/run                GET  /api/ablation/results
GET  /api/drift/status
GET  /api/metrics/summary
GET/PUT /api/settings                 GET/PUT /api/feature-flags
POST /api/golden/pages
WS   /api/events
```

## 13. Ecrãs

Dashboard (automático vs IA vs humano, CER por versão, custo IA, fila), Upload, Captura móvel, Documento (caixas por estado), Revisão por clusters (atalhos: Enter confirma, Tab seguinte, `i` ilegível, `r` rejeitar), Golden set, Modelos (versões, CER, IC95, promover/rollback), **Ablation** (resultado por módulo), **Deriva** (erro de auditoria por fonte), Definições, Pesquisa.

## 14. Critérios de aceitação

- [ ] Linha de base corre ponta a ponta numa máquina só com CPU via `docker compose up`.
- [ ] Captura móvel bloqueia fotos desfocadas ou com reflexo e nunca envia só binarização 1-bit.
- [ ] Páginas com texto nativo válido não passam por OCR.
- [ ] Cache por hash torna o reprocessamento idêntico instantâneo.
- [ ] `PolygonMasker` e `PIIGate` funcionam; `strict_offline` impede qualquer chamada externa.
- [ ] Filtro de ruído exclui linhas `silver` suspeitas e regista `n_silver_filtered`.
- [ ] Fila de revisão usa seleção em lote com diversidade e custo, e é comparada com seleção aleatória.
- [ ] Revisão por clusters permite corrigir o centroide e aplicar ao grupo.
- [ ] Promoção de modelo exige ganho relativo mínimo, IC95 favorável e sem regressão por categoria; resultado "inconclusivo" não promove.
- [ ] Golden set é isolado por documento e nunca entra em treino nem calibração (teste automático, incluindo páginas móveis e `audit_samples` promovidas).
- [ ] Deteção de deriva dispara recalibração ou pausa da auto-aceitação.
- [ ] Cada módulo opcional tem feature flag e relatório de ablation.
- [ ] Desligar a IA externa não quebra o pipeline: tudo o que escalaria vai para revisão.
- [ ] Pesquisa encontra termos partidos por hífen no fim da linha e tolera erros leves via `pg_trgm`.

## 15. Fases de entrega

1. **MVP:** linha de base (secção 11.1), upload, viewer, exportação.
2. **Escalada e privacidade:** IA externa, PIIGate, PolygonMasker, `ai_calls`.
3. **Qualidade:** golden set, CER, calibração, auditoria e deriva.
4. **Aprendizagem:** dataset com replay, filtro de ruído, treino, promoção com IC95, rollback.
5. **Revisão inteligente:** clusters e seleção ativa, comparados com aleatório.
6. **Ablation de módulos opcionais:** KenLM, MBR, conformal, SWT, sprite, adaptação por escritor.
7. **Produção:** autenticação, pasta vigiada, backups, alertas, documentação.

## 16. Instruções para o agente de código

- Implementa por fases, com testes e um `README.md` de instalação. Cada fase deve correr de ponta a ponta antes da seguinte.
- Todos os módulos opcionais ficam atrás de feature flags e de interfaces abstratas (`Recognizer`, `RegionClassifier`, `EnsembleDecoder`, `AIClient`, `NoiseFilter`, `SelectionStrategy`).
- Não inventes DOIs nem nomes de modelos: deixa `base_model` configurável e documenta como obter com `kraken list` e `kraken get`.
- Verifica as opções do `ketos`/`kraken` na documentação da versão instalada.
- Implementa o teste automático que garante a ausência de fuga do golden set.
- Escreve o runner de ablation antes de implementar os módulos opcionais.
- Itens experimentais (adaptação por escritor, co-teaching, conformal sob *shift*) devem vir marcados como experimentais na UI e na documentação, com o respetivo aviso.

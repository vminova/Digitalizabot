# DocScan HTR — Especificação para gerar a app web de digitalização de documentos

> Usa este ficheiro como prompt/especificação para um agente de código (Claude Code, Cursor, Codex, etc.) gerar a aplicação completa. Idioma da UI: português (PT-PT). Código e comentários em inglês.

## 1. Objetivo

Aplicação web **self-hosted**, a correr em **CPU (sem GPU)**, que:

1. Recebe PDFs/imagens (upload, pasta vigiada, e-mail opcional).
2. Extrai texto de documentos **impressos e manuscritos** (mistos no mesmo PDF).
3. Escala para uma **IA externa** apenas quando há dúvida.
4. Encaminha para **revisão humana** apenas o que continua em conflito.
5. **Aprende continuamente** com as respostas da IA e com as validações humanas, evoluindo a partir de um modelo pré-treinado.
6. Produz PDF pesquisável + JSON/Markdown e permite exportar/pesquisar.

## 2. Requisitos não funcionais

- Self-hosted, Docker Compose, sem dependências cloud obrigatórias.
- CPU-only; otimizado para lotes noturnos.
- RGPD: à IA externa só se enviam **recortes de linha** (nunca páginas inteiras por defeito); registo de todas as chamadas externas; opção para desativar a IA externa.
- Reprodutível: cada linha guarda a versão do modelo que a leu.
- Tudo configurável por `config.yaml` e variáveis de ambiente.

## 3. Stack

| Camada | Tecnologia |
|---|---|
| Backend API | Python 3.11+, FastAPI, Pydantic |
| Fila/Workers | Celery + Redis (ou RQ) |
| Base de dados | PostgreSQL (SQLite em modo dev) + SQLAlchemy + Alembic |
| Armazenamento | Sistema de ficheiros / MinIO (S3-compatível) |
| Frontend | React + Vite + TypeScript + Tailwind; viewer com canvas/SVG para caixas de linha |
| PDF/layout | Docling, pypdfium2, OCRmyPDF |
| OCR impresso | RapidOCR (ONNX Runtime) com fallback Tesseract |
| HTR manuscrito | Kraken (segmentação + reconhecimento), modelo base público afinado |
| Ensemble | ROVER protegido (módulo próprio) |
| IA externa | Adaptadores: Gemini, OpenAI, Anthropic (configurável) |
| Treino | `ketos train --load` (job separado, CPU ou GPU alugada) |
| Avaliação | CER/WER com `jiwer` ou `editdistance` |
| Auth | Utilizadores locais + JWT; papéis: admin, revisor, leitor |
| Deploy | Docker Compose: api, worker, redis, postgres, frontend, nginx |

## 4. Arquitetura

```
Upload / pasta vigiada
        │
        ▼
 [Ingestão] hash do ficheiro → cache? ──sim──► devolve resultado
        │não
        ▼
 [Classificação de página]  texto nativo | digitalizada
        │                        │
   texto nativo            [Layout + regiões] (Docling)
   (extração direta)        │            │
                       impresso      manuscrito
                      (RapidOCR)   (Kraken, linha a linha)
                            │            │
                            └─────┬──────┘
                                  ▼
                    [Confiança por linha + TTA/ROVER nas duvidosas]
                                  │
             alta ◄───────────────┼───────────────► baixa/média
              │                                         │
        aceita (auto)                         [IA externa: recorte da linha]
                                                        │
                                   concordam ───────────┴─────────── discordam
                                      │                                  │
                                   silver                           conflict
                                      │                                  │
                                      │                       [Revisão humana]
                                      │                                  │
                                      └────────────► dataset ◄─── gold ──┘
                                                        │
                                       [Retreino contínuo com replay]
                                                        │
                              avaliação no golden set → promove versão se CER baixar
```

## 5. Modelo de dados (PostgreSQL)

```sql
documents(id, filename, sha256, status, created_at, owner_id)
pages(id, document_id, page_no, sha256, kind, width, height, status)
-- kind: native | scanned
regions(id, page_id, type, bbox, reading_order)
-- type: printed | handwritten | table | figure
lines(id, region_id, page_id, bbox, baseline, image_path, image_sha256,
      text_local, conf_local, text_ai, conf_ai, text_final,
      state, model_version_id, ai_provider, created_at, updated_at)
-- state: raw | accepted | silver | conflict | gold | rejected
line_variants(id, line_id, variant, text, conf)
-- variant: original | binarized | contrast | rotated
model_versions(id, name, parent_id, path, cer_golden, cer_by_type JSONB,
               trained_on_lines INT, created_at, promoted BOOL)
training_runs(id, base_model_id, new_model_id, n_gold, n_silver, n_replay,
              params JSONB, status, started_at, finished_at)
golden_pages(id, page_id)           -- nunca entra no treino
ai_calls(id, line_id, provider, model, tokens_in, tokens_out, cost, latency_ms, created_at)
reviews(id, line_id, user_id, text_before, text_after, seconds, created_at)
settings(key, value JSONB)
```

Índices: `lines(state)`, `lines(image_sha256, model_version_id)`, `pages(sha256)`.

## 6. Pipeline detalhado

### 6.1 Ingestão e cache
- Calcular `sha256` do ficheiro e de cada página. Se já processado com a mesma versão do modelo, reutilizar.
- Se o modelo mudou, reprocessar só linhas `conflict`, `raw` ou com confiança baixa.

### 6.2 Classificação e layout
- Página com texto nativo suficiente → extração direta (sem OCR).
- Página digitalizada → Docling para layout, tabelas e regiões.
- Classificar cada região como `printed` ou `handwritten`. Começar por heurística de confiança: correr RapidOCR; regiões com confiança baixa ou texto sem sentido vão para Kraken. Deixar interface `RegionClassifier` para trocar por classificador treinado mais tarde.

### 6.3 Reconhecimento
- Impresso: RapidOCR (ONNX Runtime, threads configuráveis).
- Manuscrito: Kraken (segmentação `-bl`, reconhecimento por linha).
- Guardar texto e confiança por linha.

### 6.4 Linhas duvidosas
- Confiança `>= T_high` → `accepted`.
- Entre `T_low` e `T_high` → TTA (3 a 5 variantes da mesma imagem: original, binarizada, contraste, rotação ±1–2°) + ROVER protegido.
- ROVER protegido: só funde se as saídas estiverem a menos de 20% de distância de edição; rejeitar fusões que mudem o comprimento mais de 2 caracteres ou o nº de palavras mais de 1; nesses casos usar o modelo principal.
- Desacordo entre variantes = sinal de dúvida.
- Abaixo de `T_low` ou desacordo → IA externa.

### 6.5 IA externa
- Enviar **só o recorte da linha**. Temperatura 0. Prompt:
  > "Transcreve fielmente o texto manuscrito desta linha, em português. Mantém a ortografia original. Usa [ilegível] quando não conseguires ler. Não inventes nem corrijas. Responde apenas com o texto."
- Registar em `ai_calls`. Limite diário de custo configurável (`max_ai_cost_per_day`).
- Local e IA concordam (distância de edição ≤ limiar) → `silver`. Discordam → `conflict`.

### 6.6 Revisão humana
- Fila ordenada por incerteza e frequência.
- Correção do revisor → `gold` (+ registo em `reviews`).
- Amostragem de 2–5% das linhas `accepted` para auditoria.

### 6.7 Saída
- PDF pesquisável (OCRmyPDF ou camada de texto própria), JSON (com caixas, confiança e estado) e Markdown.

## 7. Aprendizagem contínua

1. **Gatilho:** N novas linhas `silver`+`gold` (config, ex.: 500) ou agendamento semanal.
2. **Dataset de treino:** novas linhas + **buffer de replay** de dados antigos (20–30%, escolhidos por diversidade). Peso de `gold` > `silver`. Excluir `golden_pages` e `conflict`/`rejected`.
3. **Treino:** `ketos train --load <última_versão_promovida> --resize union --augment [--freeze-backbone N]`. Job isolado; CPU ou GPU alugada (script de exportação do dataset + import do modelo).
4. **Avaliação:** `ketos test` no golden set, CER global e por tipo (impresso, manuscrito, antigo).
5. **Promoção:** só promove se o CER global baixar **e** nenhuma categoria piorar mais de X%.
6. **Rollback** por UI. Guardar todas as versões.
7. **Paragem:** se o ganho entre ciclos for < 2–3% ou o CER no golden set piorar, suspender auto-treino e alertar.
8. **Aprendizagem a partir de variantes:** `--augment` + Albumentations suave; dados sintéticos opcionais no arranque.
9. **Partição:** treino/validação/golden separados **por página/documento** antes de gerar variantes (evitar fuga de dados).

## 8. Modelo base e ensemble

- Arranque com modelo público do Kraken (repositório central / HTRMoPo / Zenodo), configurável em `config.yaml`. Testar 2–3 candidatos no golden set e escolher o de menor CER.
- Ensemble opcional: vários modelos (Kraken base, versões afinadas, PyLaia/TrOCR para linhas difíceis) combinados por ROVER protegido. Interface `Recognizer` com adaptadores por motor.
- Média de pesos só entre versões do mesmo Kraken afinadas da mesma base, e só se melhorar no golden set.

## 9. Otimização de processamento

- Cache por hash (ficheiro, página, linha + versão do modelo).
- Cascata do mais barato ao mais caro: texto nativo → RapidOCR → Kraken → TTA/ROVER → IA externa.
- ONNX Runtime/OpenVINO para RapidOCR; threads e streams configuráveis; quantização INT8 só se o CER no golden set não piorar.
- Paralelismo por página (um processo por núcleo físico), lotes de linhas dentro do processo.
- Pré-processamento (deskew, binarização, recortes) feito uma vez e reutilizado pelas variantes.
- TTA e ensemble apenas nas linhas de confiança média/baixa.
- Métricas Prometheus: segundos/página, % linhas escaladas, custo IA, CER golden, tamanho da fila.

## 10. API (FastAPI)

```
POST   /api/auth/login
POST   /api/documents                 (multipart; devolve id)
GET    /api/documents                 (filtros: estado, data, texto)
GET    /api/documents/{id}
GET    /api/documents/{id}/export?format=pdf|json|md|txt
GET    /api/pages/{id}                (regiões, linhas, caixas)
GET    /api/review/next?types=conflict,low_conf
POST   /api/lines/{id}/review         {text}
POST   /api/lines/{id}/reject
GET    /api/search?q=
GET    /api/models                    (versões, CER, estado)
POST   /api/models/{id}/promote
POST   /api/models/{id}/rollback
POST   /api/training/run              (manual)
GET    /api/training/runs
GET    /api/metrics/summary
GET    /api/settings    PUT /api/settings
POST   /api/golden/pages              (marcar/desmarcar página golden)
WS     /api/events                    (progresso em tempo real)
```

## 11. Interface (ecrãs)

1. **Painel:** documentos em processamento, % automático vs IA vs humano, CER do golden set ao longo das versões, custo da IA, fila de revisão.
2. **Upload:** drag & drop, pasta vigiada, estado em tempo real.
3. **Documento:** miniaturas, viewer com caixas coloridas por estado (verde accepted, azul silver, laranja conflict, roxo gold), texto ao lado, exportação.
4. **Revisão:** imagem da linha ampliada, sugestão local e da IA lado a lado, campo editável, atalhos de teclado (Enter = confirmar, Tab = próxima, `i` = ilegível, `r` = rejeitar), contador e tempo por linha.
5. **Golden set:** marcar páginas, transcrever, bloquear para treino.
6. **Modelos:** versões, CER global e por tipo, gráficos, promover/rollback, lançar treino.
7. **Definições:** limiares, IA externa (provider, chave, limite de custo), pastas vigiadas, privacidade (enviar só recortes), utilizadores.
8. **Pesquisa:** texto completo (PostgreSQL FTS ou Meilisearch).

## 12. Configuração (`config.yaml`)

```yaml
ocr:
  printed_engine: rapidocr
  handwriting_engine: kraken
  base_model: "<doi_ou_caminho_do_modelo_kraken>"
thresholds:
  t_high: 0.90
  t_low: 0.60
  agree_edit_distance: 0.10
  rover_max_edit_distance: 0.20
tta:
  enabled: true
  variants: [original, binarized, contrast, rotate_pm2]
ai:
  enabled: true
  provider: gemini        # gemini | openai | anthropic
  send: line_crops_only
  max_cost_per_day_eur: 5
training:
  trigger_new_lines: 500
  replay_ratio: 0.25
  weight_gold: 3
  weight_silver: 1
  augment: true
  min_gain_to_continue: 0.02
  max_category_regression: 0.05
performance:
  workers: 4
  onnx_threads: 2
  quantize_int8: false
audit_sample_rate: 0.03
```

## 13. Estrutura do repositório

```
docscan-htr/
├── docker-compose.yml
├── config.yaml
├── backend/
│   ├── app/
│   │   ├── main.py
│   │   ├── api/            # routers
│   │   ├── core/           # config, security, logging
│   │   ├── db/             # models, migrations
│   │   ├── pipeline/
│   │   │   ├── ingest.py
│   │   │   ├── layout.py          # Docling
│   │   │   ├── printed.py         # RapidOCR
│   │   │   ├── handwritten.py     # Kraken
│   │   │   ├── tta.py             # variantes
│   │   │   ├── rover.py           # ROVER protegido
│   │   │   ├── router.py          # confiança, escalada, estados
│   │   │   ├── ai_clients/        # gemini.py, openai.py, anthropic.py
│   │   │   └── export.py          # PDF pesquisável, JSON, MD
│   │   ├── learning/
│   │   │   ├── dataset.py         # export com replay e pesos
│   │   │   ├── train.py           # ketos train --load
│   │   │   ├── evaluate.py        # CER golden
│   │   │   └── promote.py
│   │   └── workers/        # tarefas Celery
│   └── tests/
├── frontend/
│   └── src/ (pages: Dashboard, Upload, Document, Review, Golden, Models, Settings, Search)
├── scripts/
│   ├── fetch_base_model.sh
│   ├── export_training_set.py
│   └── remote_train.sh     # treino em GPU alugada (opcional)
└── docs/
```

## 14. Critérios de aceitação

- [ ] Upload de PDF misto (impresso + manuscrito) gera PDF pesquisável e JSON.
- [ ] Páginas com texto nativo não passam por OCR.
- [ ] Reprocessar o mesmo ficheiro com o mesmo modelo é instantâneo (cache).
- [ ] Linhas de confiança alta são aceites sem IA nem humano.
- [ ] Linhas duvidosas disparam TTA/ROVER; persistindo a dúvida, chamam a IA com recorte de linha e registo em `ai_calls`.
- [ ] Concordância local+IA gera `silver`; discordância gera `conflict` na fila.
- [ ] Revisão por teclado, com tempo medido por linha.
- [ ] O retreino usa replay, exclui o golden set e só promove se o CER baixar sem regressões por categoria.
- [ ] Rollback de modelo funciona pela UI.
- [ ] Dashboard mostra a evolução do CER, a % de linhas escaladas e o custo da IA.
- [ ] Desligar a IA externa nas definições não quebra o pipeline (tudo vai para revisão).
- [ ] `docker compose up` arranca tudo numa máquina só com CPU.
- [ ] Testes: unitários (rover, router, dataset), integração (pipeline ponta a ponta com 3 PDFs de exemplo).

## 15. Plano de entrega por fases

1. **MVP:** upload, Docling + RapidOCR + Kraken, estados de linha, viewer, exportação.
2. **Escalada:** limiares, adaptadores de IA, `ai_calls`, fila de revisão.
3. **Qualidade:** golden set, CER, TTA, ROVER protegido, métricas.
4. **Aprendizagem:** dataset com replay, treino, avaliação, promoção e rollback.
5. **Otimização:** cache, ONNX/threads, quantização opcional, paralelismo.
6. **Produção:** autenticação, pasta vigiada, backups, alertas, documentação.

## 16. Instruções para o agente de código

- Gera o projeto completo seguindo esta especificação, fase a fase, com testes e um `README.md` de instalação.
- Cria `docker-compose.yml` funcional e dados de exemplo para teste.
- Implementa `rover.py` com as regras de guarda descritas na secção 6.4.
- Mantém as interfaces `Recognizer`, `RegionClassifier` e `AIClient` abstratas para trocar motores.
- Nunca incluas o golden set no treino; valida isto com um teste automático.
- Verifica as opções exatas de `ketos` e `kraken` na documentação da versão instalada, porque a sintaxe e o formato dos modelos (`.mlmodel` vs `.safetensors`) mudam entre versões.
- Não inventes DOIs de modelos: deixa `base_model` configurável e documenta como descarregar com `kraken list` / `kraken get`.

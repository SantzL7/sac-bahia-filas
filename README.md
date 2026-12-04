# SAC Bahia — Filas Distribuídas

[![CI](https://github.com/SantzL7/sac-bahia-filas/actions/workflows/ci.yml/badge.svg)](https://github.com/SantzL7/sac-bahia-filas/actions/workflows/ci.yml)

Protótipo de **Sistemas Distribuídos** (TDE — Parte 2, UNIFAN 2026.2) para emissão e chamada de senhas em postos de atendimento, inspirado no SAC Bahia.

> **Protótipo acadêmico com dados simulados.** Não tem vínculo nem integração com o SAC Bahia oficial.

**Em uma frase:** um cliente Python emite e acompanha senhas por **REST** e **WebSocket**; duas réplicas de uma API Node.js, atrás de um gateway **Traefik**, gravam tudo de forma transacional no **PostgreSQL**; um **Worker** publica os eventos no **RabbitMQ**, que avisa as réplicas em tempo real, **sem polling**.

## Sumário

1. [Arquitetura](#1-arquitetura)
2. [Caminho de uma senha pelo sistema](#2-caminho-de-uma-senha-pelo-sistema)
3. [Como executar](#3-como-executar)
4. [Usando o cliente](#4-usando-o-cliente)
5. [API REST](#5-api-rest)
6. [Testes](#6-testes)
7. [Como o projeto atende ao barema](#7-como-o-projeto-atende-ao-barema)
8. [AWS Secrets Manager](#8-aws-secrets-manager)
9. [Estrutura do repositório](#9-estrutura-do-repositório)
10. [Limitações conhecidas](#10-limitações-conhecidas)

---

## 1. Arquitetura

```mermaid
flowchart LR
  C["Cliente Python<br/>(CLI)"] -->|"HTTPS REST / WSS"| T["Traefik<br/>gateway TLS + descoberta"]
  T --> A1["API Node.js<br/>réplica 1"]
  T --> A2["API Node.js<br/>réplica 2"]
  A1 -->|"SQL (transação)"| P[("PostgreSQL<br/>fonte da verdade")]
  A2 -->|"SQL (transação)"| P
  P -->|"outbox: eventos pendentes"| W["Worker Node.js"]
  W <-->|"AMQP"| R[("RabbitMQ<br/>eventos, retry, DLQ")]
  R -.->|"fanout de notificações"| A1
  R -.->|"fanout de notificações"| A2
  A1 -.->|"WebSocket"| C
  A2 -.->|"WebSocket"| C
```

São **sete processos independentes** (duas APIs e dois Workers), que só conversam pela rede:

| Componente | Tecnologia | Papel |
|---|---|---|
| Cliente | Python 3 (`requests`, `websocket-client`) | Linha de comando para cidadão e atendente |
| Gateway | Traefik v3 | Termina TLS, descobre as réplicas da API pelo Docker e balanceia a carga |
| API (×2) | Node.js 22 + Express + `ws` | Regras de negócio REST, autenticação JWT e envio de eventos via WebSocket |
| Banco | PostgreSQL 16 | Senhas, filas, guichês e tabela de eventos (*outbox*) |
| Worker (×2) | Node.js 22 | Publica a outbox no RabbitMQ, processa eventos, faz retry/DLQ e tem Circuit Breaker. As duas instâncias competem pelo trabalho sem duplicar |
| Broker | RabbitMQ 3.13 | Filas duráveis, fila de retentativa, fila de mensagens mortas (DLQ) e fanout |

**Redes:** `public` (gateway ↔ API) e `backend` (API/Worker ↔ banco/broker). A rede `backend` é **interna**: banco e broker não ficam acessíveis de fora. Os serviços se encontram pelo **DNS interno do Docker** (`postgres`, `rabbitmq`); não há IP fixo no código.

Detalhes de consistência, falhas e decisões: [`docs/ARQUITETURA.md`](docs/ARQUITETURA.md).

## 2. Caminho de uma senha pelo sistema

```mermaid
sequenceDiagram
  autonumber
  participant C as Cliente Python
  participant T as Traefik
  participant A as API (réplica 1 ou 2)
  participant DB as PostgreSQL
  participant W as Worker
  participant MQ as RabbitMQ
  C->>T: POST /api/v1/postos/1/senhas (HTTPS + Idempotency-Key)
  T->>A: encaminha para uma réplica saudável
  A->>DB: BEGIN · trava a fila (FOR UPDATE) · grava senha + evento · COMMIT
  A-->>C: 201 Created (número da senha + token do cidadão)
  W->>DB: lê eventos pendentes (FOR UPDATE SKIP LOCKED)
  W->>MQ: publica com confirmação (publisher confirm)
  W->>DB: marca o evento como publicado
  MQ->>W: entrega o evento · Worker registra como processado
  W->>MQ: notificação no exchange fanout
  MQ-->>A: as duas réplicas recebem a notificação
  A-->>C: WebSocket: FILA_ATUALIZADA
  C->>T: GET /api/v1/senhas/{id} (estado oficial vem do banco)
```

Ideias principais:

- **Consistência forte no banco:** a emissão e a chamada travam a linha da fila; restrições `UNIQUE` impedem números duplicados mesmo com duas réplicas.
- **Idempotência:** repetir a mesma `Idempotency-Key` devolve a mesma senha; a mesma chave com outro conteúdo retorna `409`.
- **Padrão Outbox:** senha e evento são gravados na **mesma transação**. Se o RabbitMQ cair, o evento espera no banco e é publicado quando o broker volta.
- **Consistência eventual nas notificações:** o WebSocket só avisa que algo mudou; o cliente confirma o estado pela API REST.
- **Correlation ID:** cada requisição recebe um `X-Correlation-ID`, que passa pela API, pelo evento, pelo Worker e pelas duas réplicas.
- **Detector de falhas por heartbeat:** cada nó publica um batimento a cada 5 s no RabbitMQ. Se um nó fica 15 s sem bater, os outros registram `node_lost`; quando ele volta, registram `node_joined`.

## 3. Como executar

**Pré-requisitos:** Docker Desktop (Compose v2) e Python 3.10+. A primeira execução baixa imagens e pacotes e precisa de internet. Nenhuma conta de nuvem é necessária.

**1. Gerar as credenciais locais** (cria um `.env` com senhas aleatórias e mostra a senha do atendente; se o `.env` já existir, só acrescenta as chaves que faltam):

```powershell
py scripts/setup_env.py
```

**2. Subir o sistema com duas réplicas da API:**

```powershell
docker compose up -d --build --scale api=2
docker compose ps
```

**3. (Opcional) Abrir o painel de logs centralizados (Dozzle):**

```powershell
docker compose --profile observabilidade up -d logs
```

**4. Instalar o cliente Python:**

```powershell
py -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r cliente-python/requirements.txt
```

No Linux/macOS, use `python3` no lugar de `py` e `.venv/bin/python` no lugar de `.\.venv\Scripts\python.exe`.

| Endereço | O que é |
|---|---|
| `https://localhost:8443` | Gateway HTTPS/WSS (API e WebSocket) |
| `https://localhost:8443/health/ready` | Saúde da réplica que respondeu |
| `http://localhost:8081` | Dozzle: logs de todos os contêineres (opcional) |
| `http://localhost:15672` | Painel do RabbitMQ (usuário `sac`, senha no `.env`) |

> O certificado TLS local é autoassinado, por isso o cliente usa `--inseguro`. Essa opção existe **só para localhost**.

**Desligar** (preservando os dados): `docker compose down`. O comando `docker compose down -v` também **apaga** o banco simulado.

## 4. Usando o cliente

Para encurtar os comandos, crie um alias no PowerShell:

```powershell
function sac { .\.venv\Scripts\python.exe cliente-python/main.py --inseguro @args }
```

**Cidadão:**

```powershell
sac postos                                   # lista os postos simulados
sac fila --posto 1                           # pessoas na fila e tempo estimado
sac emitir --posto 1 --categoria NORMAL      # retorna senha_id e token
```

Guarde o token numa variável de ambiente para não colá-lo em todo comando:

```powershell
$env:SAC_TOKEN = "TOKEN_DO_CIDADAO"
sac consultar --senha-id "UUID_DA_SENHA"
sac acompanhar --posto 1 --senha-id "UUID_DA_SENHA"   # painel com posição e espera em tempo real
```

O `acompanhar` abre o **painel do cidadão**, redesenhado a cada evento recebido pelo WebSocket:

```text
┌───────── SAC Bahia · Posto 1 ──────────┐
│ Sua senha:   N042 (normal)             │
│ Posição:     3º na fila                │
│ Espera:      ~12 min                   │
│ Status:      AGUARDANDO                │
│ Atualizado:  21:40:12 · via WebSocket  │
│ Último evento: senha chamada no guichê │
└────────────────────────────────────────┘
```

A cada senha chamada, a posição cai na hora. Quando chega a vez, o painel mostra **"SUA VEZ! Dirija-se ao guichê N"**. Use `--bruto` para ver os eventos em JSON.

**Atendente** (em outro terminal; a senha é pedida sem aparecer na tela):

```powershell
sac login --posto 1
$env:SAC_TOKEN = "TOKEN_DO_ATENDENTE"
sac chamar --guiche 1
sac finalizar --senha-id "UUID_DA_SENHA_CHAMADA"
```

No terminal do `acompanhar`, as mensagens `FILA_ATUALIZADA` aparecem **na hora**, sem consultas repetidas ao servidor.

## 5. API REST

Contrato completo em OpenAPI 3: [`openapi.yaml`](openapi.yaml), validado na CI.

| Método | Rota | Acesso | Descrição |
|---|---|---|---|
| GET | `/health/live` | público | Processo HTTP vivo |
| GET | `/health/ready` | público | Réplica conectada ao banco (usado pelo Traefik) |
| GET | `/api/v1/postos` | público | Lista os postos |
| GET | `/api/v1/postos/{id}/fila` | público | Tamanho da fila e `tempo_espera_minutos` |
| POST | `/api/v1/postos/{id}/senhas` | público + `Idempotency-Key` | Emite uma senha e devolve o token do cidadão |
| POST | `/api/v1/auth/atendente` | usuário/senha | Gera o JWT do atendente para um posto |
| GET | `/api/v1/senhas/{id}` | JWT cidadão (a própria) ou atendente (do posto) | Consulta a senha |
| POST | `/api/v1/guiches/{id}/chamar` | JWT atendente do posto | Chama a próxima senha (prioritárias primeiro, depois FIFO) |
| POST | `/api/v1/senhas/{id}/finalizar` | JWT atendente do posto | Finaliza uma senha chamada |
| GET | `/ws` | JWT no handshake | WebSocket com eventos do posto |

Códigos de erro: `400` (entrada inválida), `401` (sem token ou token inválido), `403` (fora do escopo), `404`, `409` (conflito de idempotência ou de estado) e `503` (dependência indisponível). Toda resposta traz `X-Correlation-ID`.

## 6. Testes

**Sem Docker** (rodam na CI, etapa `validar`):

```powershell
npm ci
npm run test:all                     # sintaxe dos serviços + testes unitários do núcleo
npm run lint                         # análise estática (ESLint)
py -m compileall -q cliente-python scripts
ruff check cliente-python scripts    # análise estática Python (pip install ruff)
```

**Testes de bancada** (com o sistema rodando e `--scale api=2`). Cada script termina com `PASS` ou `FAIL` e altera apenas os dados simulados. A CI também roda a maioria deles na etapa `ponta-a-ponta`, que sobe o sistema completo no runner do GitHub.

| Script | O que comprova |
|---|---|
| `smoke.py` | Fluxo completo: emitir, consultar, chamar, finalizar, idempotência e RBAC |
| `burst.py [N]` | N emissões simultâneas (padrão 60; use 100) sem número ou ID duplicado, mostrando quantas cada réplica atendeu |
| `rajada_k6.js` | A mesma rajada com k6 (100 usuários virtuais), cada requisição com sua `Idempotency-Key` |
| `concurrent_calls.py` | Dois guichês chamando ao mesmo tempo nunca pegam a mesma senha |
| `consistency_test.py` | Idempotência sob requisições paralelas |
| `balancing.py` | DNS do Docker e distribuição entre as duas réplicas |
| `websocket_test.py` / `ws_flow_test.py` | Eventos chegam por WebSocket às duas réplicas |
| `ws_reconnect_test.py` | Cliente reconecta em outra réplica quando a sua cai |
| `chaos.py` | Derruba uma réplica da API; o sistema continua atendendo e depois se recupera |
| `broker_chaos.py` | Derruba o RabbitMQ; a senha é salva e o evento é publicado quando o broker volta |
| `circuit_breaker_test.py` | Circuit Breaker do Worker: OPEN → HALF_OPEN → CLOSED |
| `dlq.py` | Mensagem inválida: duas retentativas e depois DLQ |
| `tracing.py` | Mesmo Correlation ID na API, no Worker e nas duas réplicas |
| `security_test.py` | 401/403, JWT adulterado/expirado/`alg=none`, escopo de posto, WSS e TLS |
| `privilege_test.py` | Menor privilégio: API e Worker barrados no que não precisam (apagar, ler tabelas alheias, publicar eventos, painel do RabbitMQ) |
| `secrets_check.py` | Nenhum segredo em arquivos versionados nem nos logs |
| `telemetry_test.py` | Dozzle mostrando os logs de todos os serviços |

Exemplo: `.\.venv\Scripts\python.exe scripts/burst.py 100`. Resultados registrados e roteiro dos testes de caos: [`docs/TESTES.md`](docs/TESTES.md).

> **Rajada com outra ferramenta (Postman, k6, autocannon):** a emissão exige o cabeçalho `Idempotency-Key`, com 8 a 128 caracteres `[A-Za-z0-9_-]` e **um valor diferente por requisição**. Sem ele, a API responde `400` de propósito. Repetir a mesma chave devolve a mesma senha, e é isso que impede duplicação quando o cliente reenvia. Exemplo com k6 pelo Docker:
> ```powershell
> Get-Content scripts/rajada_k6.js | docker run --rm -i -e SAC_URL=https://host.docker.internal:8443 grafana/k6:0.55.0 run -
> ```

## 7. Como o projeto atende ao barema

| Critério | Como é atendido | Onde ver |
|---|---|---|
| **C1** Comunicação | REST com contrato OpenAPI (Python ↔ Node), mensageria AMQP (RabbitMQ) e WebSocket no lugar de polling; timeouts e reconexão automática | `openapi.yaml`, `worker/src/worker.js`, `websocket_test.py` |
| **C2** Concorrência e carga | 2 réplicas da API balanceadas pelo Traefik e 2 Workers competindo pela fila (`SKIP LOCKED` + deduplicação), pool de conexões, trava transacional + `UNIQUE` + idempotência | `burst.py 100`, `concurrent_calls.py`, `balancing.py` |
| **C3** Tolerância a falhas | Outbox, **retry com recuo exponencial e jitter**, DLQ, **Circuit Breaker**, retry no gateway, **detector de falhas por heartbeat**, health checks em todos os serviços; consistência forte no banco e eventual nas notificações | `chaos.py`, `broker_chaos.py`, `dlq.py`, `circuit_breaker_test.py` |
| **C4** Nomes e roteamento | DNS do Docker; Traefik descobre as réplicas dinamicamente pelas labels e roteia por caminho (`/api`, `/health`, `/ws`) | `compose.yaml`, `balancing.py` |
| **C5** Segurança | TLS 1.3, JWT + RBAC por posto, rede interna isolada, segredos fora do Git e no **AWS Secrets Manager**, **usuários restritos por serviço** no PostgreSQL e no RabbitMQ, contêineres sem privilégios | [`SECURITY.md`](SECURITY.md), `security_test.py`, `privilege_test.py` |
| **C6** Observabilidade | Logs JSON com nível, serviço e `correlation_id` propagado ponta a ponta; logs centralizados no Dozzle; access log JSON do Traefik | `tracing.py`, `telemetry_test.py` |
| **C7** DevOps | Um comando para subir tudo, CI em duas etapas (validação estática e **testes de ponta a ponta com o sistema inteiro no ar**), Terraform do Secrets Manager e Dependabot | `.github/`, `infra/terraform/` |
| **C8** Demonstração | Roteiro da apresentação e dos testes de caos | [`docs/APRESENTACAO.md`](docs/APRESENTACAO.md) |

### Resposta ao feedback da Parte 1 (Equipe 4)

| Ponto levantado na avaliação da Parte 1 | Como foi resolvido | Prova |
|---|---|---|
| Substituir a leitura de filas por polling HTTP por eventos em tempo real | Padrão Outbox → RabbitMQ → exchange fanout → WebSocket. O cliente só consulta a API quando recebe um evento ou reconecta | `scripts/websocket_test.py`, `scripts/ws_flow_test.py`, comando `acompanhar` |
| Integração multiplataforma Python/Node.js | Cliente Python (`requests` + `websocket-client`) consumindo a API Node.js pelo contrato OpenAPI, validado na CI | `openapi.yaml`, `cliente-python/main.py`, `scripts/smoke.py` |
| Isolamento seguro de credenciais (Secrets Manager) | Segredo no AWS Secrets Manager criado por Terraform, usuário IAM de menor privilégio e leitura pela API na inicialização. Fora da nuvem, `.env` gerado localmente e nunca versionado | [Seção 8](#8-aws-secrets-manager), `docs/TESTES.md` |

## 8. AWS Secrets Manager

As credenciais da aplicação (`JWT_SECRET` e `STAFF_PASSWORD`) podem ser lidas do **AWS Secrets Manager** em vez do `.env`. Isso foi **validado com uma conta AWS real** (região `sa-east-1`): as duas réplicas registram `aws_secrets_loaded` ao iniciar (ver [`docs/TESTES.md`](docs/TESTES.md#aws-secrets-manager)). A demonstração local continua funcionando sem AWS.

Como reproduzir:

0. Crie um usuário IAM sem acesso ao console, anexe a política de menor privilégio [`infra/terraform/iam-terraform-policy.json`](infra/terraform/iam-terraform-policy.json) e configure-o com `aws configure --profile sac-admin`.
1. Em `infra/terraform/`, rode `terraform init` e `terraform plan`. Só rode `terraform apply` depois de conferir custo e permissões. Isso cria o segredo e uma política IAM que só permite `GetSecretValue` nesse segredo.
2. No console da AWS, grave no segredo um JSON com `JWT_SECRET` e `STAFF_PASSWORD`. **Não** coloque esse valor em arquivos versionados.
3. No `.env`, defina `AWS_SECRET_ID=<ARN do segredo>`, `AWS_PROFILE=sac-admin` e `AWS_CONFIG_DIR=<sua pasta .aws>`. Depois suba com:
   ```powershell
   docker compose -f compose.yaml -f compose.aws.yaml up -d --build --scale api=2
   ```
4. Confira nos logs da API o evento `aws_secrets_loaded`. Ao terminar, remova os recursos com `terraform destroy`.

## 9. Estrutura do repositório

```text
api/src/            API REST + WebSocket (server.js, security.js, rabbit.js)
worker/src/         Worker: relay da outbox, consumidor, retry/DLQ e Circuit Breaker
shared/             Regras de negócio puras e logger JSON
cliente-python/     Cliente de linha de comando
database/           Esquema SQL, dados simulados e papéis restritos (03-roles.sql)
scripts/            Testes de bancada (carga, caos, tracing, segurança)
tests/              Testes unitários
infra/terraform/    Secrets Manager + política IAM mínima
infra/rabbitmq/     Criação dos usuários restritos do RabbitMQ
docs/               Arquitetura, requisitos, testes e roteiro da apresentação
openapi.yaml        Contrato da API
compose.yaml        Orquestração local (compose.aws.yaml para o modo AWS)
```

## 10. Limitações conhecidas

Limitações assumidas de propósito para manter o protótipo enxuto:

- PostgreSQL e Traefik têm uma instância só e são pontos únicos de falha. Se o banco cair, a API responde com erro controlado (`503`) em vez de travar; se o Traefik cair, o Docker o reinicia automaticamente.
- A escala é horizontal mas **manual** (`--scale api=N`); não há autoescala por uso de CPU.
- Não há mTLS entre os serviços internos; eles se comunicam por uma rede privada do Docker.
- Os logs são centralizados e correlacionados, mas não há tracing com spans (OpenTelemetry) nem métricas Prometheus.
- O WebSocket não reenvia eventos perdidos; ao reconectar, o cliente busca o estado pela API REST.

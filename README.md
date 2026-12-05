# SAC Bahia — Filas Distribuídas

[![CI](https://github.com/SantzL7/sac-bahia-filas/actions/workflows/ci.yml/badge.svg)](https://github.com/SantzL7/sac-bahia-filas/actions/workflows/ci.yml)

Protótipo de **Sistemas Distribuídos** (TDE — Parte 2, UNIFAN 2026.2) para emissão e chamada de senhas em postos de atendimento, inspirado no SAC Bahia.

> **Protótipo acadêmico com dados simulados.** Não tem vínculo nem integração com o SAC Bahia oficial.

**Abra no navegador e use o sistema:** emita uma senha, acompanhe a posição, faça o atendimento e mostre os componentes da arquitetura. O frontend usa a API real por **HTTPS** e recebe atualizações por **WebSocket seguro**. Duas APIs Node.js, dois Workers, PostgreSQL, RabbitMQ e Traefik mantêm o fluxo distribuído. O cliente Python continua disponível para demonstrar a integração entre linguagens.

**Windows:** com o Docker Desktop instalado, dê dois cliques em [`iniciar.bat`](iniciar.bat). O inicializador abre o Docker quando necessário, gera as credenciais locais que faltam, constrói os serviços e abre [https://localhost:8443](https://localhost:8443). Para mostrar o acesso de atendimento no seu console, execute `.\iniciar.bat -MostrarCredenciais` na raiz do projeto.

![Interface do cidadão com senha real emitida no ambiente local de demonstração](docs/imagens/interface-cidadao.png)

O [painel de chamadas](docs/imagens/interface-painel.png) e a bancada técnica ficam em **Apresentação**. Para gravar os três pontos de vista em abas separadas, abra [`Cidadão`](https://localhost:8443/cidadao), [`Atendimento`](https://localhost:8443/atendente) e [`Painel`](https://localhost:8443/painel).

> Na primeira visita, o navegador pode pedir uma exceção para o certificado **autoassinado de desenvolvimento** em `localhost`. Confirme-a manualmente somente nesse endereço. O inicializador não instala certificados, não altera a confiança do Windows e não abre uma versão HTTP da aplicação.

## Sumário

1. [Arquitetura](#1-arquitetura)
2. [Caminho de uma senha pelo sistema](#2-caminho-de-uma-senha-pelo-sistema)
3. [Como executar](#3-como-executar)
4. [Usando a interface e o cliente Python](#4-usando-a-interface-e-o-cliente-python)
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
  C["Navegador ou cliente Python<br/>(interfaces reais)"] -->|"HTTPS REST / WSS"| T["Traefik<br/>gateway TLS + descoberta"]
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

O núcleo tem **sete contêineres persistentes**: duas APIs, dois Workers, PostgreSQL, RabbitMQ e Traefik. Navegador e cliente Python são clientes opcionais, fora dessa contagem. O Dozzle adiciona um contêiner para logs. `db-init` e `rabbit-init` são tarefas de inicialização que encerram com sucesso depois de configurar os acessos.

| Componente | Tecnologia | Papel |
|---|---|---|
| Frontend | HTML, CSS e JavaScript | Cidadão, Atendimento e Apresentação no navegador, servido pelas próprias APIs |
| Cliente Python (opcional) | Python 3 (`requests`, `websocket-client`) | Os mesmos fluxos por linha de comando, demonstrando interoperabilidade |
| Gateway | Traefik v3 | Termina TLS, descobre as réplicas da API pelo Docker e balanceia a carga |
| API (×2) | Node.js 22 + Express + `ws` | Regras de negócio REST, autenticação JWT e envio de eventos via WebSocket |
| Banco | PostgreSQL 16 | Senhas, filas, guichês e tabela de eventos (*outbox*) |
| Worker (×2) | Node.js 22 | Publica a outbox no RabbitMQ, processa eventos, faz retry/DLQ e tem Circuit Breaker. As duas instâncias competem pelo trabalho sem duplicar |
| Broker | RabbitMQ 3.13 | Filas duráveis, fila de retentativa, fila de mensagens mortas (DLQ) e fanout |

**Redes:** `public` (gateway ↔ API) e `backend` (API/Worker ↔ banco/broker). A rede `backend` é **interna**. As portas de banco e AMQP não são publicadas no host; o painel de administração do RabbitMQ é publicado somente em `127.0.0.1:15672`. Os serviços se encontram pelo **DNS interno do Docker** (`postgres`, `rabbitmq`); não há IP fixo no código. Interface, REST e WebSocket usam a mesma origem HTTPS em `localhost:8443`.

Detalhes de consistência, falhas e decisões: [`docs/ARQUITETURA.md`](docs/ARQUITETURA.md).

## 2. Caminho de uma senha pelo sistema

```mermaid
sequenceDiagram
  autonumber
  participant C as Navegador ou Python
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

### Windows: um clique ou um comando

**Pré-requisito:** Docker Desktop instalado, com Compose v2 e contêineres Linux disponíveis. O frontend não exige Python, Node.js ou npm instalados no Windows. A primeira construção baixa imagens e pacotes e precisa de internet. Nenhuma conta de nuvem é necessária.

Baixe o repositório ou faça o clone, abra a pasta e dê dois cliques em `iniciar.bat`. Pelo PowerShell, na raiz do projeto, o comando equivalente é:

```powershell
.\iniciar.bat
```

O inicializador procura o Docker no PATH e nas instalações padrão por usuário ou por máquina. Se o motor ainda não estiver pronto, tenta abrir o Docker Desktop e espera por até três minutos. Depois cria ou completa o `.env` com valores aleatórios, preservando as chaves existentes, e executa:

```powershell
docker compose --profile observabilidade up -d --build --scale api=2 --wait --wait-timeout 180
```

Após os serviços iniciarem, ele abre o navegador. Não é preciso executar o script como administrador. A instalação ou configuração inicial do próprio Docker pode exigir etapas do sistema operacional.

**Primeiro acesso de Atendimento:** para consultar o usuário e a senha gerados, execute no seu terminal local:

```powershell
.\iniciar.bat -MostrarCredenciais
```

Esse parâmetro só mostra as credenciais em um console interativo. Não grave nem compartilhe essa parte da tela. Sem o parâmetro, a senha não é impressa. O `.env` fica fora do Git. Não copie os valores `CHANGE_ME` de `.env.example` para iniciar o ambiente.

O certificado TLS de `localhost` é autoassinado. Na primeira visita a [https://localhost:8443](https://localhost:8443), use a opção do navegador para continuar nesse ambiente de desenvolvimento, se ela estiver disponível. O script não aceita o aviso automaticamente e não instala uma autoridade certificadora. Interface, REST e WebSocket continuam usando HTTPS/WSS.

Para iniciar sem abrir uma aba, use o script diretamente:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\iniciar.ps1 -SemAbrirNavegador
```

O parâmetro `-ExecutionPolicy Bypass` vale apenas para esse processo do PowerShell. O inicializador não altera a política persistente do Windows.

### Inicialização manual ou Linux/macOS

Com Docker/Compose e Python 3.10+ disponíveis, a alternativa manual é:

```shell
python3 scripts/setup_env.py
docker compose --profile observabilidade up -d --build --scale api=2 --wait --wait-timeout 180
```

No Windows, use `py` no lugar de `python3`. Abra o endereço HTTPS abaixo. Para gerar o `.env` sem imprimir a senha, acrescente `--quiet` ao comando Python. O cliente Python é opcional e só precisa ser instalado se vocês forem usá-lo.

| Endereço | O que é |
|---|---|
| `https://localhost:8443` | Interface web: Cidadão, Atendimento e Apresentação |
| `https://localhost:8443/health/ready` | Saúde da réplica que respondeu |
| `https://localhost:8443/openapi.yaml` | Contrato OpenAPI para consulta ou importação no Postman |
| `http://localhost:8081` | Dozzle: logs dos contêineres, iniciado pelo atalho Windows |
| `http://localhost:15672` | Painel do RabbitMQ (usuário `sac`, senha no `.env`) |

Os dois painéis administrativos HTTP são publicados apenas no loopback. Eles não substituem o acesso HTTPS da aplicação.

**Desligar preservando as filas:** `docker compose down`. Volte a usar `iniciar.bat` para continuar. O inicializador não apaga volumes nem reinicia os dados de negócio. Evite `docker compose down -v`, que remove o banco e os dados simulados.

Se o Docker não ficar pronto, abra o Docker Desktop, espere o motor iniciar e rode o atalho novamente. Mais detalhes da interface, autenticação e solução de problemas estão em [`docs/FRONTEND.md`](docs/FRONTEND.md).

## 4. Usando a interface e o cliente Python

### Interface web

Abra [https://localhost:8443](https://localhost:8443). As três áreas usam os serviços reais do projeto:

| Área | Uso |
|---|---|
| **Cidadão** | Escolher o posto e a categoria, emitir uma senha e acompanhar posição, estimativa e guichê |
| **Atendimento** | Entrar com o acesso local, escolher posto e guichê, chamar a próxima senha e finalizar o atendimento |
| **Apresentação** | Alternar entre **Painel de chamadas**, para exibir o atendimento, e **Bancada técnica**, para explicar a arquitetura e acompanhar evidências da API |

Use duas abas ou janelas para a demonstração: mantenha o cidadão acompanhando a senha e faça a chamada no Atendimento. As mudanças chegam por WSS. O cliente consulta o estado após um evento ou uma reconexão; não executa polling periódico da fila. A emissão e as operações do atendente passam pelo mesmo contrato REST usado pelo Python.

### Cliente Python opcional

O cliente de terminal permanece disponível para a prova de interoperabilidade Python/Node.js. Instale-o apenas se for utilizá-lo:

```powershell
py -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r cliente-python/requirements.txt
```

No Linux/macOS, use `python3` no lugar de `py` e `.venv/bin/python` no lugar de `.\.venv\Scripts\python.exe`. A opção `--inseguro` abaixo é exclusiva do certificado autoassinado local; não deve ser usada em produção.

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
| GET | `/api/v1/postos/{id}/guiches` | JWT atendente do posto | Lista os guichês reais cadastrados |
| GET | `/api/v1/postos/{id}/atendimentos` | JWT atendente do posto | Recupera os atendimentos ainda não finalizados |
| GET | `/api/v1/postos/{id}/painel` | público | Chamadas do posto e token de leitura restrito ao painel |
| POST | `/api/v1/postos/{id}/senhas` | público + `Idempotency-Key` | Emite uma senha e devolve o token do cidadão |
| POST | `/api/v1/auth/atendente` | usuário/senha | Gera o JWT do atendente para um posto |
| GET | `/api/v1/senhas/{id}` | JWT cidadão (a própria) ou atendente (do posto) | Consulta a senha |
| POST | `/api/v1/guiches/{id}/chamar` | JWT atendente do posto | Chama a próxima senha (prioritárias primeiro, depois FIFO) |
| POST | `/api/v1/senhas/{id}/finalizar` | JWT atendente do posto | Finaliza uma senha chamada |
| GET | `/ws` | JWT no handshake | WebSocket com eventos do posto, no navegador ou no Python |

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

O QA opcional do frontend usa Playwright contra o ambiente real: fluxo completo, telas móveis, bancada e recuperação de respostas perdidas. Sem `--run`, os scripts `frontend_e2e.cjs` e `frontend_recovery_e2e.cjs` apenas exibem o plano, sem requisições. Pré-requisitos, comandos `--run`, `--lab-only` e `--burst`, efeitos nos dados e relatórios estão no [guia de QA da interface](docs/FRONTEND.md#qa-do-frontend-no-navegador).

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
| **C1** Comunicação | Navegador e Python usam REST com contrato OpenAPI, AMQP (RabbitMQ) e WebSocket no lugar de polling; timeouts e reconexão automática | `frontend/`, `openapi.yaml`, `worker/src/worker.js`, `websocket_test.py` |
| **C2** Concorrência e carga | 2 réplicas da API balanceadas pelo Traefik e 2 Workers competindo pela fila (`SKIP LOCKED` + deduplicação), pool de conexões, trava transacional + `UNIQUE` + idempotência | `burst.py 100`, `concurrent_calls.py`, `balancing.py` |
| **C3** Tolerância a falhas | Outbox, **retry com recuo exponencial e jitter**, DLQ, **Circuit Breaker**, retry no gateway, **detector de falhas por heartbeat**, health checks em todos os serviços; consistência forte no banco e eventual nas notificações | `chaos.py`, `broker_chaos.py`, `dlq.py`, `circuit_breaker_test.py` |
| **C4** Nomes e roteamento | DNS do Docker; Traefik descobre as réplicas pelas labels e entrega interface, API e WebSocket pela mesma origem HTTPS | `compose.yaml`, `balancing.py` |
| **C5** Segurança | TLS 1.3, JWT + RBAC por posto, rede interna isolada, segredos fora do Git e no **AWS Secrets Manager**, **usuários restritos por serviço** no PostgreSQL e no RabbitMQ, contêineres sem privilégios | [`SECURITY.md`](SECURITY.md), `security_test.py`, `privilege_test.py` |
| **C6** Observabilidade | Logs JSON com nível, serviço e `correlation_id` propagado ponta a ponta; logs centralizados no Dozzle; access log JSON do Traefik | `tracing.py`, `telemetry_test.py` |
| **C7** DevOps | Inicializador Windows e Compose, CI em duas etapas (validação estática e **testes de ponta a ponta com o sistema inteiro no ar**), Terraform do Secrets Manager e Dependabot | `iniciar.bat`, `scripts/iniciar.ps1`, `.github/`, `infra/terraform/` |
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
frontend/           Interface web de Cidadão, Atendimento e Apresentação
worker/src/         Worker: relay da outbox, consumidor, retry/DLQ e Circuit Breaker
shared/             Regras de negócio puras e logger JSON
cliente-python/     Cliente de linha de comando
database/           Esquema SQL, dados simulados e papéis restritos (03-roles.sql)
scripts/            Inicialização Windows e testes de bancada
tests/              Testes unitários
infra/terraform/    Secrets Manager + política IAM mínima
infra/rabbitmq/     Criação dos usuários restritos do RabbitMQ
docs/               Arquitetura, requisitos, testes e roteiro da apresentação
openapi.yaml        Contrato da API
compose.yaml        Orquestração local (compose.aws.yaml para o modo AWS)
iniciar.bat         Atalho Windows para construir, iniciar e abrir a interface
```

## 10. Limitações conhecidas

Limitações assumidas de propósito para manter o protótipo enxuto:

- PostgreSQL e Traefik têm uma instância só e são pontos únicos de falha. Se o banco cair, a API responde com erro controlado (`503`) em vez de travar; se o Traefik cair, o Docker o reinicia automaticamente.
- A escala é horizontal mas **manual** (`--scale api=N`); não há autoescala por uso de CPU.
- Não há mTLS entre os serviços internos; eles se comunicam por uma rede privada do Docker.
- Os logs são centralizados e correlacionados, mas não há tracing com spans (OpenTelemetry) nem métricas Prometheus.
- O WebSocket não reenvia eventos perdidos; ao reconectar, o cliente busca o estado pela API REST.

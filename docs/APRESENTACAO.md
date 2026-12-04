# Roteiro da apresentação

Duração sugerida: 10 a 15 minutos de demonstração, mais a arguição.

## Preparação (antes de entrar na sala)

```powershell
docker compose up -d --build --scale api=2
docker compose --profile observabilidade up -d logs
docker compose ps        # 2 APIs, worker, postgres, rabbitmq, traefik e logs
function sac { .\.venv\Scripts\python.exe cliente-python/main.py --inseguro @args }
```

Abra três terminais (cidadão, atendente e scripts) e o Dozzle em `http://localhost:8081`. A demonstração funciona sem internet, desde que as imagens já estejam construídas.

## Demonstração

| # | O que mostrar | Comando | O que explicar |
|---|---|---|---|
| 1 | Processos independentes | `docker compose ps` | 6 processos que só se comunicam pela rede; 2 réplicas da API |
| 2 | Contrato e cliente Python | `sac postos`, `sac fila --posto 1` | REST + OpenAPI entre Python e Node |
| 3 | Fluxo em tempo real | Terminal 1: `sac emitir` e `sac acompanhar`; terminal 2: `sac login`, `sac chamar`, `sac finalizar` | Evento via Outbox → RabbitMQ → fanout → WebSocket, sem polling |
| 4 | Rastreamento | `py scripts/tracing.py` e busca do ID no Dozzle | O mesmo Correlation ID na API, no Worker e nas duas réplicas |
| 5 | Carga e concorrência | `py scripts/burst.py`, `py scripts/concurrent_calls.py` | Trava transacional, `UNIQUE` e idempotência: nenhum número duplicado |
| 6 | Queda de nó | `py scripts/chaos.py` | O Traefik tira a réplica morta; senha emitida durante a queda |
| 7 | Queda do broker | `py scripts/circuit_breaker_test.py` | Outbox segura o evento; Circuit Breaker OPEN → HALF_OPEN → CLOSED |
| 8 | DLQ | `py scripts/dlq.py` | Retry limitado e mensagem envenenada isolada |
| 9 | Segurança | `py scripts/security_test.py` | TLS, JWT, RBAC por posto, 401/403 |

## Testes de caos que o professor pode pedir

### Queda de nó (Chaos Node Kill)

```powershell
docker compose ps api                         # anote o nome de uma réplica
docker stop sac-bahia-api-1
sac fila --posto 1                            # continua respondendo pela outra réplica
sac emitir --posto 1
docker start sac-bahia-api-1                  # a réplica volta para o balanceamento
```

Também vale derrubar o broker (`docker compose stop rabbitmq`): a emissão continua funcionando, o Worker registra `circuit_opened` e, depois de `docker compose start rabbitmq`, publica os eventos pendentes.

### Rajada concorrente (Burst Load Test)

```powershell
py scripts/burst.py               # 60 requisições simultâneas
docker compose logs --tail=40 api # as duas réplicas aparecem nos logs
```

O script confere no próprio resultado que todos os números e IDs são únicos.

### Rastreamento ponta a ponta (Tracing Audit)

Requisição anômala com um ID conhecido:

```powershell
$id = [guid]::NewGuid().ToString()
curl.exe -k -s -H "X-Correlation-ID: $id" https://localhost:8443/api/v1/postos/999/fila
docker compose logs api traefik | Select-String $id
```

A resposta (`404`) e os logs da API e do Traefik trazem o mesmo ID. Uma requisição inválida para na API, porque nem chega a gerar evento. Para mostrar o ID atravessando **todos** os nós (API → Worker → duas réplicas), use uma emissão válida: `py scripts/tracing.py`. No Dozzle, basta colar o ID na busca.

## Divisão de responsabilidades

| Integrante | Tema principal |
|---|---|
| 1 | API REST, OpenAPI e integração Python ↔ Node |
| 2 | Banco: transações, travas, idempotência e consistência |
| 3 | Eventos: Outbox, Worker, RabbitMQ, retry, DLQ e WebSocket |
| 4 | Infraestrutura: Compose, Traefik, DNS, CI e testes de carga/caos |
| 5 | Segurança, observabilidade e Secrets Manager |

Todos devem conseguir explicar o caminho completo de uma senha, porque a arguição é individual.

## Perguntas técnicas frequentes

**Por que Python no cliente e Node.js na API?** Para mostrar interoperabilidade por um contrato neutro (REST + OpenAPI). Nenhum lado depende da linguagem do outro.

**Por que RabbitMQ e não Kafka?** O problema precisa de filas de trabalho com retry, DLQ e fanout, não de um log de eventos com reprocessamento histórico. O RabbitMQ entrega isso com menos infraestrutura.

**Por que existe a Outbox?** Para não depender de gravar no banco e publicar no broker "ao mesmo tempo". O evento entra na mesma transação da senha e é publicado depois. Se o broker cair, nada se perde.

**A entrega é exactly-once?** Não. É *at-least-once* com deduplicação: o Worker registra cada evento processado e ignora repetições.

**Qual o modelo de consistência?** Forte para as senhas (transação no PostgreSQL) e eventual para as notificações (broker + WebSocket).

**Como duas réplicas não geram o mesmo número?** A transação trava a linha da fila (`SELECT ... FOR UPDATE`) e há `UNIQUE(fila_id, numero)` como segunda barreira.

**Como os serviços se encontram?** Pelo DNS do Docker (`postgres`, `rabbitmq`) e pela descoberta do Traefik, que lê as labels dos contêineres e adiciona ou remove réplicas sozinho.

**O que acontece se o banco cair?** A API responde `503` com Correlation ID, sem travar. O banco é um ponto único de falha assumido; a solução seria replicação (por exemplo, primário + réplica com failover).

**Como funciona o Circuit Breaker?** Depois de 3 falhas seguidas ao publicar, o Worker para de tentar por 6 s (OPEN), faz uma tentativa de teste (HALF_OPEN) e volta ao normal se der certo (CLOSED). Isso evita martelar um broker que está fora.

**Como o acesso é controlado?** JWT assinado com expiração de 2 h. O token do cidadão só consulta a própria senha; o do atendente só opera guichês do seu posto. O TLS termina no Traefik.

**Onde ficam as senhas do sistema?** Num `.env` gerado localmente e fora do Git ou, opcionalmente, no AWS Secrets Manager.

**O que vocês fariam para produção?** Replicação do banco, gateway redundante, autoescala (Kubernetes/HPA), mTLS entre serviços, certificado de CA confiável e tracing com OpenTelemetry.

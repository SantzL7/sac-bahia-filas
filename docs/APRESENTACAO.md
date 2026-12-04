# Roteiro da apresentação

Duração sugerida: 10 a 15 minutos de demonstração, mais a arguição.

## Preparação (antes de entrar na sala)

```powershell
docker compose up -d --build --scale api=2
docker compose --profile observabilidade up -d logs
docker compose ps        # 2 APIs, 2 workers, postgres, rabbitmq, traefik e logs (todos healthy)
function sac { .\.venv\Scripts\python.exe cliente-python/main.py --inseguro @args }
```

Abra três terminais (cidadão, atendente e scripts) e o Dozzle em `http://localhost:8081`. A demonstração funciona sem internet, desde que as imagens já estejam construídas.

## Demonstração

| # | O que mostrar | Comando | O que explicar |
|---|---|---|---|
| 1 | Processos independentes | `docker compose ps` | 7 processos que só se comunicam pela rede: 2 APIs e 2 Workers |
| 2 | Contrato e cliente Python | `sac postos`, `sac fila --posto 1` | REST + OpenAPI entre Python e Node |
| 3 | Cidadão acompanhando a fila | Terminal 1: `sac emitir --posto 1`, depois `sac acompanhar --posto 1 --senha-id ...`; terminal 2: `sac login --posto 1` e `sac chamar --guiche 1` várias vezes | O painel mostra a posição caindo (3º → 2º → 1º) e "SUA VEZ! Dirija-se ao guichê 1": Outbox → RabbitMQ → fanout → WebSocket, sem polling |
| 4 | Rastreamento | `py scripts/tracing.py` e busca do ID no Dozzle | O mesmo Correlation ID na API, no Worker e nas duas réplicas |
| 5 | Carga e concorrência | `py scripts/burst.py 100`, `py scripts/concurrent_calls.py` | Trava transacional, `UNIQUE` e idempotência: nenhum número duplicado; o script mostra quantas requisições cada réplica atendeu |
| 6 | Queda de nó | `py scripts/chaos.py` | O Traefik tira a réplica morta; senha emitida durante a queda |
| 7 | Queda do broker | `py scripts/circuit_breaker_test.py` | Outbox segura o evento; Circuit Breaker OPEN → HALF_OPEN → CLOSED |
| 8 | DLQ | `py scripts/dlq.py` | Retry limitado e mensagem envenenada isolada |
| 9 | Segurança | `py scripts/security_test.py` | TLS, JWT, RBAC por posto, 401/403 |

## Testes de caos que o professor pode pedir

### Queda de nó (Chaos Node Kill)

```powershell
docker stop sac-bahia-api-1
sac fila --posto 1                            # continua respondendo pela outra réplica
sac emitir --posto 1
docker compose logs --since 1m api worker | Select-String node_lost   # perda detectada em ~15 s
docker start sac-bahia-api-1                  # volta ao balanceamento; os outros registram node_joined
```

Se o professor derrubar o **nó de processamento** (Worker):

```powershell
docker stop sac-bahia-worker-1
sac emitir --posto 1                          # o painel do cidadão continua atualizando
docker compose logs --since 1m worker | Select-String "event_processed|node_lost"   # worker-2 assumiu
docker start sac-bahia-worker-1
```

Também vale derrubar o broker (`docker compose stop rabbitmq`): a emissão continua funcionando, o Worker registra `circuit_opened` e, depois de `docker compose start rabbitmq`, publica os eventos pendentes.

### Rajada concorrente (Burst Load Test)

```powershell
py scripts/burst.py 100           # 100 requisições simultâneas + divisão por réplica
```

O script confere que todos os números e IDs são únicos e mostra quantas requisições cada réplica atendeu (no último teste, 50/50).

Se o professor quiser usar a **própria ferramenta**, avise antes: cada POST de emissão precisa de um `Idempotency-Key` diferente (8 a 128 caracteres `[A-Za-z0-9_-]`). Sem esse cabeçalho a API responde `400`, e isso é proposital: é o mecanismo que impede senha duplicada quando um cliente reenvia. Com k6, sem instalar nada:

```powershell
Get-Content scripts/rajada_k6.js | docker run --rm -i -e SAC_URL=https://host.docker.internal:8443 grafana/k6:0.55.0 run -
```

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

**Como o sistema percebe que um nó caiu?** Por dois mecanismos. O Traefik consulta `/health/ready` de cada réplica a cada 5 s e tira do tráfego quem não responde. Além disso, cada API e Worker publica um batimento (heartbeat) a cada 5 s no RabbitMQ; quem fica 15 s sem bater é registrado como `node_lost` pelos outros. É um detector por timeout: um nó só lento pode ser suspeito por engano, por isso ele só registra e não toma decisões.

**O que é o recuo exponencial com jitter?** Depois de cada falha, a espera antes de tentar de novo dobra (0,5 s, 1 s, 2 s...) até um limite, com um sorteio entre a metade e o total. Isso evita martelar um serviço que está fora e impede que todas as réplicas reconectem no mesmo instante quando ele volta.

**Como funciona o Circuit Breaker?** Depois de 3 falhas seguidas ao publicar, o Worker para de tentar por 6 s (OPEN), faz uma tentativa de teste (HALF_OPEN) e volta ao normal se der certo (CLOSED). Isso evita martelar um broker que está fora.

**Como o acesso é controlado?** JWT assinado com expiração de 2 h. O token do cidadão só consulta a própria senha; o do atendente só opera guichês do seu posto. O TLS termina no Traefik.

**Onde ficam as senhas do sistema?** Num `.env` gerado localmente e fora do Git ou, opcionalmente, no AWS Secrets Manager.

**O que vocês fariam para produção?** Replicação do banco, gateway redundante, autoescala (Kubernetes/HPA), mTLS entre serviços, certificado de CA confiável e tracing com OpenTelemetry.

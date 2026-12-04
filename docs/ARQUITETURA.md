# Arquitetura e decisões técnicas

O diagrama geral e o caminho de uma senha estão no [README](../README.md#1-arquitetura). Este documento explica **por que** o sistema é assim e **como ele se comporta quando algo falha**.

## 1. Decisões e trade-offs

| Decisão | Motivo | Custo aceito |
|---|---|---|
| **REST + OpenAPI** entre Python e Node | Contrato explícito e independente de linguagem; fácil de testar e validar na CI | Mais verboso que gRPC |
| **WebSocket** para atualizações | Elimina o polling HTTP: o servidor avisa quando a fila muda | Não guarda eventos perdidos; o cliente reconcilia via REST |
| **RabbitMQ** como broker | Um só componente oferece fila durável, retry por TTL, DLQ e fanout | Mais um serviço para operar |
| **PostgreSQL** como fonte da verdade | Transações, `SELECT ... FOR UPDATE`, `UNIQUE` e pool de conexões compartilhados pelas réplicas | Instância única (ponto único de falha) |
| **Padrão Outbox** no Worker | O evento é gravado na mesma transação da senha; nada se perde se o broker cair | Entrega *at-least-once*, então o consumidor precisa deduplicar |
| **Traefik** como gateway | TLS, descoberta automática das réplicas pelo Docker e balanceamento sem configuração manual | Escala manual (`--scale`), sem autoescala |
| **Secrets Manager** opcional | Mostra o isolamento de credenciais num gerenciador real sem prender a demo à nuvem | Exige conta AWS para a prova completa |

## 2. Comunicação

| De → Para | Protocolo | Tipo |
|---|---|---|
| Cliente → Traefik → API | HTTPS (REST/JSON) | Síncrono, requisição/resposta |
| Cliente ↔ API | WSS (WebSocket) | Assíncrono, servidor → cliente |
| API/Worker → PostgreSQL | Protocolo PostgreSQL, pool de conexões | Síncrono, transacional |
| Worker ↔ RabbitMQ | AMQP 0-9-1 com *publisher confirms* | Assíncrono, durável |
| RabbitMQ → API | AMQP, exchange fanout `sac.notifications` | Assíncrono, broadcast para todas as réplicas |

Filas e exchanges no RabbitMQ:

- `sac.events` (topic) → fila `sac.events.processing`: processamento dos eventos.
- `sac.events.retry`: mensagens que falharam esperam 3 s (TTL) e voltam para o processamento.
- `sac.dead` → `sac.events.dlq`: depois de 3 tentativas, a mensagem vai para a DLQ.
- `sac.notifications` (fanout): cada réplica da API tem uma fila exclusiva e repassa o aviso aos seus clientes WebSocket.

Timeouts: conexão AMQP em 3 s, confirmação de publicação em 2,5 s e conexão com o banco em 8 s. A API e o cliente reconectam sozinhos ao RabbitMQ e ao WebSocket, respectivamente.

## 3. Nomes e roteamento

- Dentro da rede `backend`, os serviços se acham pelo **DNS do Docker** (`postgres`, `rabbitmq`). Nenhum IP é fixado no código.
- O **Traefik** lê as labels dos contêineres pelo socket do Docker. Quando uma réplica da API sobe ou cai, ela entra ou sai do balanceamento sem reconfiguração.
- Rotas: `/api/*`, `/health/*` e `/ws`, todas por HTTPS na porta 8443. O balanceamento é round-robin entre réplicas que passam no health check `/health/ready` (a cada 5 s).

## 4. Concorrência e consistência

- **Emissão:** a transação trava a linha da fila (`FOR UPDATE`), incrementa `proximo_numero`, grava a senha e o evento. Duas réplicas emitindo ao mesmo tempo são serializadas pelo banco.
- **Chamada:** a mesma trava garante que dois guichês nunca peguem a mesma senha. A ordem é: prioritárias primeiro, FIFO dentro de cada categoria.
- **Defesa extra:** `UNIQUE(fila_id, numero)` e `UNIQUE(fila_id, idempotency_key)`.
- **Idempotência:** a mesma `Idempotency-Key` com o mesmo conteúdo devolve a senha existente; com outro conteúdo, devolve `409`.
- **Modelo de consistência:** **forte** para senhas (banco transacional) e **eventual** para notificações (broker + WebSocket). O cliente sempre confirma pela API REST.
- **Deduplicação:** o Worker registra cada evento em `eventos_processados`; uma mensagem repetida gera `duplicate_ignored` e não é reprocessada.

## 5. Comportamento em falhas

| Falha | O que acontece | Como provar |
|---|---|---|
| Uma réplica da API cai | O Traefik a retira do balanceamento; a outra continua atendendo. Clientes WebSocket dessa réplica reconectam na outra | `scripts/chaos.py`, `scripts/ws_reconnect_test.py` |
| RabbitMQ cai | A emissão continua funcionando (o evento fica pendente na outbox). O **Circuit Breaker** do Worker abre após 3 falhas, tenta de novo após 6 s (HALF_OPEN) e fecha quando o broker volta | `scripts/broker_chaos.py`, `scripts/circuit_breaker_test.py` |
| Mensagem inválida | 3 tentativas com espera de 3 s entre elas e depois DLQ, sem travar a fila | `scripts/dlq.py` |
| Worker cai | Eventos esperam na outbox; ao reiniciar, o Worker publica os pendentes | `docker compose stop worker` / `start worker` |
| PostgreSQL cai | A API responde `503` com Correlation ID, sem travar indefinidamente | `docker compose stop postgres` |
| Traefik cai | Ponto único de falha: o acesso externo para até ele voltar | Limitação declarada |

Todos os serviços têm `restart: unless-stopped`; API, PostgreSQL e RabbitMQ têm health check.

## 6. Observabilidade

- Logs **JSON** em stdout com `timestamp`, `level`, `service`, `instance` (contêiner), `message` e `correlation_id`.
- `X-Correlation-ID`: a API aceita um UUID enviado pelo cliente ou gera um novo, devolve-o na resposta, grava-o no evento e o Worker e as réplicas o registram nos seus logs.
- O access log do Traefik também sai em JSON e inclui o cabeçalho `X-Correlation-Id`.
- **Dozzle** (`--profile observabilidade`) junta os logs de todos os contêineres numa única tela com busca.

## 7. Segurança

Resumo em [`SECURITY.md`](../SECURITY.md). Pontos principais: TLS 1.3 no gateway, JWT com papéis `CIDADAO` e `ATENDENTE` limitados por senha e por posto, rede `backend` interna, segredos fora do Git (com opção de AWS Secrets Manager) e contêineres sem privilégios.

## 8. Custos e nuvem

A demonstração roda 100% local. A única integração com a nuvem é o Secrets Manager, criado por Terraform (segredo + política IAM só de leitura). Não há VPC, RDS, balanceador ou autoescala na AWS neste protótipo.

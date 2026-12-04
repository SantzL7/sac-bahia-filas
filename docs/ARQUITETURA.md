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
- `sac.events.retry`: mensagens que falharam esperam um tempo crescente com jitter (cerca de 0,5–1 s na 1ª falha e 1–2 s na 2ª, limitado ao TTL de 3 s da fila) e voltam para o processamento.
- `sac.heartbeat` (fanout, não durável): batimentos dos nós para o detector de falhas.
- `sac.dead` → `sac.events.dlq`: depois de 3 tentativas, a mensagem vai para a DLQ.
- `sac.notifications` (fanout): cada réplica da API tem uma fila exclusiva e repassa o aviso aos seus clientes WebSocket.

Timeouts: conexão AMQP em 3 s, confirmação de publicação em 2,5 s, conexão com o banco em 8 s e requisições do cliente em 6 s.

Reconexões usam **recuo exponencial com jitter** (`backoffMs` em `shared/core.js`): a espera dobra a cada falha (0,5 s, 1 s, 2 s, 4 s...) até um limite (5 s no relay do Worker, 8 s na API, 15 s no cliente), sempre com um valor aleatório entre a metade e o total. O jitter evita que todas as réplicas reconectem no mesmo instante quando o broker volta.

## 3. Nomes e roteamento

- Dentro da rede `backend`, os serviços se acham pelo **DNS do Docker** (`postgres`, `rabbitmq`). Nenhum IP é fixado no código.
- O **Traefik** lê as labels dos contêineres pelo socket do Docker. Quando uma réplica da API sobe ou cai, ela entra ou sai do balanceamento sem reconfiguração.
- Rotas: `/api/*`, `/health/*` e `/ws`, todas por HTTPS na porta 8443. O balanceamento é round-robin entre réplicas que passam no health check `/health/ready` (a cada 5 s).
- **Retry no gateway:** se a réplica escolhida falhar na conexão, o Traefik repete a requisição em outra (até 3 tentativas). Isso é seguro porque a emissão é idempotente.

## 4. Concorrência e consistência

- **Emissão:** a transação trava a linha da fila (`FOR UPDATE`), incrementa `proximo_numero`, grava a senha e o evento. Duas réplicas emitindo ao mesmo tempo são serializadas pelo banco.
- **Chamada:** a mesma trava garante que dois guichês nunca peguem a mesma senha. A ordem é: prioritárias primeiro, FIFO dentro de cada categoria.
- **Defesa extra:** `UNIQUE(fila_id, numero)` e `UNIQUE(fila_id, idempotency_key)`.
- **Idempotência:** a mesma `Idempotency-Key` com o mesmo conteúdo devolve a senha existente; com outro conteúdo, devolve `409`.
- **Modelo de consistência:** **forte** para senhas (banco transacional) e **eventual** para notificações (broker + WebSocket). O cliente sempre confirma pela API REST.
- **Deduplicação:** o Worker registra cada evento em `eventos_processados`; uma mensagem repetida gera `duplicate_ignored` e não é reprocessada.
- **Dois Workers:** competem pela outbox com `FOR UPDATE SKIP LOCKED` (cada evento é pego por um só) e pela fila do RabbitMQ (consumidores concorrentes). A inserção em `eventos_processados` com `ON CONFLICT DO NOTHING` garante um único processamento mesmo se a mesma mensagem chegar aos dois. A ordem das notificações pode variar entre Workers, o que não afeta a consistência, porque o cliente sempre lê o estado pela API REST.

## 5. Comportamento em falhas

| Falha | O que acontece | Como provar |
|---|---|---|
| Uma réplica da API cai | O Traefik a retira do balanceamento; a outra continua atendendo. Clientes WebSocket dessa réplica reconectam na outra | `scripts/chaos.py`, `scripts/ws_reconnect_test.py` |
| RabbitMQ cai | A emissão continua funcionando (o evento fica pendente na outbox). O **Circuit Breaker** do Worker abre após 3 falhas, tenta de novo após 6 s (HALF_OPEN) e fecha quando o broker volta | `scripts/broker_chaos.py`, `scripts/circuit_breaker_test.py` |
| Mensagem inválida | 3 tentativas com espera crescente (recuo exponencial) e depois DLQ, sem travar a fila | `scripts/dlq.py` |
| Um Worker cai | O outro Worker continua publicando e processando; os demais nós registram `node_lost` | `docker stop sac-bahia-worker-1` |
| Os dois Workers caem | Eventos esperam na outbox; quando um Worker volta, publica os pendentes | `docker compose stop worker` / `start worker` |
| PostgreSQL cai | A API responde `503` com Correlation ID, sem travar indefinidamente | `docker compose stop postgres` |
| Traefik cai | Ponto único de falha: o acesso externo para até ele voltar | Limitação declarada |

Todos os serviços têm `restart: unless-stopped` e health check. No Worker, o health check confere um arquivo de batimento que o laço principal atualiza a cada ciclo; no Traefik, o endpoint interno `ping`.

### Detector de falhas por heartbeat

Cada API e cada Worker publica um batimento a cada 5 s no exchange `sac.heartbeat`, e todos escutam. Quem fica **15 s** sem bater é declarado perdido (`node_lost`, com `last_seen_ms`); quando volta, aparece `node_joined`. É um detector de falhas baseado em timeout, sujeito a suspeitas falsas se um nó estiver só lento: por isso ele **registra e alerta**, mas não toma decisões (quem tira a réplica do tráfego é o health check do Traefik). Se o próprio broker cair, os nós registram `heartbeat_channel_down` em vez de acusar os pares, já que não dá para distinguir "o outro caiu" de "eu perdi a rede".

## 6. Observabilidade

- Logs **JSON** em stdout com `timestamp`, `level`, `service`, `instance` (contêiner), `message` e `correlation_id`.
- `X-Correlation-ID`: a API aceita um UUID enviado pelo cliente ou gera um novo, devolve-o na resposta, grava-o no evento e o Worker e as réplicas o registram nos seus logs.
- O access log do Traefik também sai em JSON e inclui o cabeçalho `X-Correlation-Id`.
- Eventos de saúde do cluster (`node_lost`, `node_joined`, `circuit_opened`, `event_dead_letter`) aparecem como `warn`/`error` e podem ser filtrados no Dozzle.
- O Traefik registra o aviso "No domain found in rule…" sempre que recarrega as rotas (quando uma réplica entra ou sai). É esperado: a rota não fixa um `Host()` de propósito, para funcionar por `localhost`, `127.0.0.1` ou `host.docker.internal`.
- **Dozzle** (`--profile observabilidade`) junta os logs de todos os contêineres numa única tela com busca.

## 7. Segurança

Resumo em [`SECURITY.md`](../SECURITY.md). Pontos principais: TLS 1.3 no gateway, JWT com papéis `CIDADAO` e `ATENDENTE` limitados por senha e por posto, rede `backend` interna, segredos fora do Git (com opção de AWS Secrets Manager) e contêineres sem privilégios.

**Menor privilégio entre serviços.** A cada `docker compose up`, dois serviços de inicialização rodam antes da API e do Worker e terminam:

- `db-init` executa `database/03-roles.sql` e cria os papéis `sac_api` e `sac_worker`, sem superusuário e com permissões só nas tabelas e colunas usadas. Por exemplo, a API pode mudar `status` de uma senha, mas não o `numero`.
- `rabbit-init` executa `infra/rabbitmq/init-users.sh` e cria os usuários `sac_api` e `sac_worker` com permissões por expressão regular. A API só escuta `sac.notifications` e `sac.heartbeat`; o Worker é dono do fluxo `sac.*`.

O administrador `sac` só é usado por esses inicializadores e pela operação. Se uma credencial de serviço vazar, o estrago fica limitado ao que aquele serviço já fazia. `scripts/privilege_test.py` comprova as restrições.

## 8. Custos e nuvem

A demonstração roda 100% local. A única integração com a nuvem é o Secrets Manager, criado por Terraform (segredo + política IAM só de leitura). Não há VPC, RDS, balanceador ou autoescala na AWS neste protótipo.

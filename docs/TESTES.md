# Testes e evidências

Todos os testes de bancada ficam em `scripts/`, terminam com `PASS` ou `FAIL` e só mexem nos dados simulados. Rode-os com o sistema no ar e duas réplicas da API (`docker compose up -d --build --scale api=2`).

## Última execução completa

**Data:** 2026-12-04 · **Ambiente:** Windows 11, Docker Desktop 29.7.2, modo AWS (segredos do Secrets Manager), 2 réplicas da API, **2 Workers**, PostgreSQL, RabbitMQ, Traefik e Dozzle, todos com health check `healthy`. Todos os scripts terminaram com código de saída 0.

| Script | Resultado | Tempo |
|---|---|---|
| `smoke.py` | PASS: REST/contrato, idempotência, RBAC, consulta, chamada e finalização (com ~500 senhas na frente) | 573 s |
| `burst.py 100` | PASS: 100 emissões simultâneas, 100 IDs e números únicos; **50/50** entre as réplicas | 5 s |
| `burst.py` (60) | PASS: 60 emissões únicas; 30/30 entre as réplicas | 8 s |
| `rajada_k6.js` (k6 0.55, 100 VUs) | 100/100 respostas `201`, 0 falhas | 1 s |
| `concurrent_calls.py` | PASS: dois guichês chamaram senhas diferentes | 9 s |
| `consistency_test.py` | PASS: mesma chave → mesma senha; payload divergente → 409 | 7 s |
| `balancing.py` | PASS: DNS do Docker e as duas réplicas atendendo | 44 s |
| `websocket_test.py` | PASS: `FILA_ATUALIZADA` entregue por WSS | 8 s |
| `ws_flow_test.py` | PASS: eventos nas duas réplicas; entrega duplicada ignorada | 25 s |
| `cli_idle_test.py` | PASS: cliente ocioso 15 s sem reconexão indevida | 24 s |
| `tracing.py` | PASS: mesmo Correlation ID em API → Worker → duas réplicas | 11 s |
| `security_test.py` | PASS: 401/403, JWT adulterado/expirado/`alg=none`, escopo de posto, WSS, TLS 1.3 | 41 s |
| `dlq.py` | PASS: retentativas com recuo e mensagem encaminhada à DLQ | 11 s |
| `chaos.py` | PASS: réplica derrubada, emissão atendida durante a queda, réplica restaurada | 33 s |
| `ws_reconnect_test.py` | PASS: cliente WebSocket reconectou na outra réplica; todos os serviços `healthy` | 32 s |
| `broker_chaos.py` | PASS: RabbitMQ fora do ar sem perda de senha; evento publicado na volta | 39 s |
| `circuit_breaker_test.py` | PASS: OPEN → HALF_OPEN → CLOSED e evento processado após a recuperação | 32 s |
| `telemetry_test.py` | PASS: Dozzle mostra os logs de todos os serviços, incluindo os 2 Workers | 1 s |
| `secrets_check.py` | PASS: nenhum segredo em 65 arquivos nem em 6.495 linhas de log | 5 s |

**Testes manuais no mesmo dia:**

- **Painel do cidadão:** a senha N007 foi acompanhada enquanto o atendente chamava senhas. O painel mostrou 2º → 1º → "SUA VEZ! Dirija-se ao guichê 2", atualizando só quando chegava um evento.
- **Queda de um Worker:** com `sac-bahia-worker-1` parado, uma emissão foi publicada e processada pelo `worker-2` em menos de 1 s.
- **Detector de falhas:** com uma API morta (`docker kill`), os outros três nós registraram `node_lost` em 15 a 20 s; quando ela voltou, registraram `node_joined`.
- **Invariantes no banco** depois de toda a bancada com 2 Workers: 1.243 eventos, 0 pendentes, 0 sem processamento, 0 números duplicados, 0 senhas sem evento de emissão. Processamento dividido 178/176 entre os Workers.
- **Análise estática:** `npm run lint` (ESLint) e `ruff check` sem apontamentos; `npm run test:all` 5/5.

**Verificação de 2026-12-03:** uma requisição para um posto inexistente com `X-Correlation-ID` próprio retornou `404` com os cabeçalhos HSTS, `nosniff`, `X-Frame-Options: DENY` e `Referrer-Policy`. O mesmo ID apareceu na resposta, no log JSON da API e no access log JSON do Traefik.



## AWS Secrets Manager

**Data:** 2026-12-03 · **Região:** `sa-east-1` · conta real (ID omitido).

| Etapa | Resultado |
|---|---|
| Usuário IAM `sac-bahia-terraform`, sem acesso ao console, só com a política `iam-terraform-policy.json` | Criado |
| `terraform plan` / `terraform apply` | `Plan: 2 to add, 0 to change, 0 to destroy` → `Apply complete! Resources: 2 added` (segredo `sac-bahia-tde-*` e política de leitura `sac-bahia-tde-read-*`) |
| Gravação do valor (`JWT_SECRET`, `STAFF_PASSWORD`) | `put-secret-value` → versão `AWSCURRENT`; o arquivo temporário foi apagado e o valor nunca foi exibido nem versionado |
| `node scripts/check-aws-secret.js` | `OK: Secrets Manager acessível; chaves JWT_SECRET e STAFF_PASSWORD presentes.` |
| `docker compose -f compose.yaml -f compose.aws.yaml up -d --scale api=2` | As duas réplicas registraram `"message":"aws_secrets_loaded"` com o ARN do segredo |
| `smoke.py`, `security_test.py` e `secrets_check.py` em modo AWS | PASS nos três |

O estado do Terraform (`terraform.tfstate`) fica só na máquina local e está no `.gitignore`. Depois da avaliação, `terraform destroy` remove o segredo e a política.

## Menor privilégio entre serviços

**Data:** 2026-12-04. Depois da troca para usuários restritos (`sac_api` e `sac_worker` no PostgreSQL e no RabbitMQ), a bancada inteira rodou de novo: **18 de 18 scripts com PASS**, incluindo `smoke`, `burst`, caos, DLQ, circuit breaker e tracing. Invariantes no banco ao final: 1.479 eventos, 0 pendentes, 0 sem processamento, 0 números duplicados.

`scripts/privilege_test.py`, com 15 verificações, todas PASS:

| Usuário | Barrado em | Consegue |
|---|---|---|
| `sac_api` (PostgreSQL) | apagar senhas; alterar o número de uma senha (coluna não liberada); ler `eventos_processados`; criar tabelas | conectar sem ser superusuário; ler senhas |
| `sac_worker` (PostgreSQL) | ler os dados das senhas; apagar a outbox | conectar sem ser superusuário; ler a outbox |
| `sac_api` (RabbitMQ) | publicar em `sac.events` (`ACCESS_REFUSED` 403); entrar no painel de administração (401) | escutar notificações e heartbeats |
| `sac_worker` (RabbitMQ) | entrar no painel de administração (401) | todo o fluxo `sac.*` |

## Integração contínua

A CI do GitHub Actions tem duas etapas:

- **`validar`**, a cada push: varredura de segredos (gitleaks), `npm ci` + testes unitários, ESLint, `npm audit` (falha em vulnerabilidade alta ou crítica), validação do `openapi.yaml`, compilação e ruff nos scripts Python, validação do Compose e build das imagens.
- **`ponta-a-ponta`**, depois da `validar`: sobe o sistema completo no runner (2 APIs, 2 Workers, PostgreSQL, RabbitMQ e Traefik, com credenciais efêmeras), espera todos ficarem saudáveis e roda `smoke`, `privilege_test`, `burst 100`, `concurrent_calls`, `consistency_test`, `security_test`, `websocket_test`, `ws_flow_test`, `tracing`, `chaos`, `ws_reconnect_test`, `broker_chaos`, `circuit_breaker_test` e `dlq`. Em caso de falha, publica os logs dos serviços.

## Invariantes verificadas pelos scripts

- Nenhum número de senha repetido na mesma fila.
- Nenhuma senha chamada por dois guichês.
- Toda senha tem o seu evento `SENHA_EMITIDA` (Outbox na mesma transação).
- Nenhum evento perdido após queda do RabbitMQ; eventos duplicados são ignorados.
- Mensagens inválidas terminam na DLQ, sem bloquear a fila principal.

## Limitações dos testes

- Em modo AWS, a API usa o mesmo perfil IAM do Terraform. Em produção, a API teria uma identidade própria (por exemplo, uma role) com apenas a política de leitura `sac-bahia-tde-read-*`.
- Os testes rodam numa única máquina; não houve teste em rede entre hosts físicos diferentes.

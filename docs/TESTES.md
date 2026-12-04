# Testes e evidências

Todos os testes de bancada ficam em `scripts/`, terminam com `PASS` ou `FAIL` e só mexem nos dados simulados. Rode-os com o sistema no ar e duas réplicas da API (`docker compose up -d --build --scale api=2`).

## Última execução completa

**Data:** 2026-12-03 · **Ambiente:** Windows 11, Docker Desktop 29.7.2, 2 réplicas da API, PostgreSQL, RabbitMQ, Worker, Traefik e Dozzle. Todos os scripts terminaram com código de saída 0.

| Script | Resultado | Tempo |
|---|---|---|
| `smoke.py` | PASS: REST/contrato, idempotência, RBAC, consulta, chamada e finalização | 159 s |
| `burst.py` | PASS: 60 emissões simultâneas, 60 IDs e números únicos | 3 s |
| `concurrent_calls.py` | PASS: dois guichês chamaram senhas diferentes | 9 s |
| `consistency_test.py` | PASS: mesma chave → mesma senha; payload divergente → 409 | 7 s |
| `balancing.py` | PASS: as duas réplicas atenderam e aparecem nos logs JSON | 44 s |
| `websocket_test.py` | PASS: `FILA_ATUALIZADA` entregue por WSS | 6 s |
| `ws_flow_test.py` | PASS: eventos nas duas réplicas; entrega duplicada ignorada | 25 s |
| `tracing.py` | PASS: mesmo Correlation ID em API → Worker → duas réplicas | 11 s |
| `security_test.py` | PASS: 401/403, JWT adulterado/expirado/`alg=none`, escopo de posto, WSS, TLS 1.3 | 42 s |
| `dlq.py` | PASS: retentativas e mensagem encaminhada à DLQ | 15 s |
| `chaos.py` | PASS: réplica derrubada, atendimento mantido e réplica restaurada | 36 s |
| `ws_reconnect_test.py` | PASS: cliente WebSocket reconectou na outra réplica | 32 s |
| `broker_chaos.py` | PASS: RabbitMQ fora do ar sem perda de senha; evento publicado na volta | 42 s |
| `circuit_breaker_test.py` | PASS: OPEN → HALF_OPEN → CLOSED e evento processado após a recuperação | 32 s |
| `secrets_check.py` | PASS: nenhum segredo nos arquivos nem em 4.174 linhas de log | 5 s |

Verificação manual no mesmo dia: uma requisição para um posto inexistente com `X-Correlation-ID` próprio retornou `404` com os cabeçalhos HSTS, `nosniff`, `X-Frame-Options: DENY` e `Referrer-Policy`. O mesmo ID apareceu na resposta, no log JSON da API e no access log JSON do Traefik.

Também validados: `npm run test:all` (4/4 testes unitários), `npm audit` sem vulnerabilidades, `compileall` dos scripts Python e `docker compose config -q`.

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

## Integração contínua

A cada push, o GitHub Actions executa: varredura de segredos (gitleaks), `npm ci` + testes, `npm audit` (falha em vulnerabilidade alta ou crítica), validação do `openapi.yaml`, compilação dos scripts Python, validação do Compose e build das imagens.

## Invariantes verificadas pelos scripts

- Nenhum número de senha repetido na mesma fila.
- Nenhuma senha chamada por dois guichês.
- Toda senha tem o seu evento `SENHA_EMITIDA` (Outbox na mesma transação).
- Nenhum evento perdido após queda do RabbitMQ; eventos duplicados são ignorados.
- Mensagens inválidas terminam na DLQ, sem bloquear a fila principal.

## Limitações dos testes

- Em modo AWS, a API usa o mesmo perfil IAM do Terraform. Em produção, a API teria uma identidade própria (por exemplo, uma role) com apenas a política de leitura `sac-bahia-tde-read-*`.
- Os testes rodam numa única máquina; não houve teste em rede entre hosts físicos diferentes.

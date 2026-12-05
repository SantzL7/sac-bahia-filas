# Segurança

Este repositório é um **protótipo acadêmico com dados simulados**. Ele não guarda dados reais de cidadãos e não deve ser exposto à internet como serviço de produção.

## Segredos

- **Nenhuma credencial é versionada.** `scripts/setup_env.py` gera um `.env` local com senhas aleatórias (banco, RabbitMQ, segredo JWT e senha do atendente). O `.env` está no `.gitignore` e no `.dockerignore`.
- `.env.example` contém apenas marcadores `CHANGE_ME`.
- O `compose.yaml` se recusa a subir sem as variáveis obrigatórias (`${VAR:?...}`), o que evita senhas padrão.
- `JWT_SECRET` e `STAFF_PASSWORD` podem vir do **AWS Secrets Manager**, validado com conta real (ver README, seção 8). O acesso usa um usuário IAM de menor privilégio, limitado aos recursos `sac-bahia-tde-*`. O valor do segredo nunca é gravado no estado do Terraform.
- Tokens não precisam ser colados na linha de comando: o cliente lê `SAC_TOKEN` do ambiente.

## Controles implementados

| Camada | Controle |
|---|---|
| Transporte | HTTPS/WSS (TLS 1.3) terminado no Traefik; a API não responde em HTTP puro fora da rede interna |
| Cabeçalhos | HSTS, CSP com scripts e estilos da própria origem, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`; `X-Powered-By` desativado |
| Rede | Rede `backend` marcada como `internal` (sem saída nem acesso do host); PostgreSQL e AMQP não publicam portas; painéis só em `127.0.0.1` |
| Menor privilégio entre serviços | API e Worker usam **usuários próprios e restritos**, criados a cada subida pelos serviços `db-init` e `rabbit-init`. No PostgreSQL, `sac_api` e `sac_worker` não são superusuários e têm permissão só nas tabelas e colunas que usam: a API não apaga nada e não lê a tabela interna do Worker; o Worker não lê os dados das senhas. No RabbitMQ, a API só escuta notificações e não publica eventos de negócio, e nenhum dos dois acessa o painel de administração. O usuário administrador (`sac`) fica só para operação |
| Identidade | JWT HS256 com emissor, audiência e expiração de 2 h; rejeita `alg=none`, assinatura adulterada e token expirado |
| Autorização (RBAC) | `CIDADAO` só consulta a própria senha; `ATENDENTE` só opera guichês do posto do token; `PAINEL` só recebe notificações agregadas do posto, sem acesso a senhas privadas ou operações de atendimento |
| Navegador | Credenciais em memória e `sessionStorage` da aba; sem JWT em URLs. WebSocket usa `sac.v1` e uma credencial no subprotocolo de entrada, devolvendo apenas `sac.v1`. Origin deve corresponder ao host. Não registrar `Authorization` nem `Sec-WebSocket-Protocol` em proxies ou ferramentas de captura |
| Entrada | Validação de IDs, categoria, UUID e `Idempotency-Key`; corpo JSON limitado a 20 KB; consultas SQL parametrizadas |
| Contêineres | API e Worker rodam como usuário `node`, sem capabilities (`cap_drop: ALL`) e com `no-new-privileges`; a imagem só contém o código de runtime |
| Cadeia de suprimentos | Dependências com versão exata e `package-lock.json`; CI roda `npm audit` (falha em alta/crítica) e varredura de segredos com gitleaks; Dependabot semanal |

Testes automatizados de segurança: `scripts/security_test.py` (401/403, JWT adulterado/expirado/`alg=none`, escopo de posto, WSS e TLS), `scripts/privilege_test.py` (15 verificações de menor privilégio no PostgreSQL e no RabbitMQ) e `scripts/secrets_check.py` (procura segredos em arquivos e logs). Os dois primeiros também rodam na CI, com o sistema completo no ar.

`tests/browser-api.test.js` verifica as novas rotas, os papéis, Origin, JWT expirado no handshake, ausência de credenciais no contrato público e os cabeçalhos do frontend. Os testes de navegador verificam os fluxos reais e a exportação de evidências sem credenciais; veja `docs/FRONTEND.md`.

## Limitações conhecidas

- O certificado TLS local é autoassinado. A opção `--inseguro` do cliente existe **apenas** para `localhost`.
- A comunicação entre os serviços internos (API ↔ PostgreSQL/RabbitMQ) é autenticada por usuário e senha próprios de cada serviço, dentro da rede privada do Docker, mas **sem TLS/mTLS** nesse trecho.
- O login de atendente usa uma credencial de demonstração por posto; não há MFA nem rotação automática de chaves.
- Traefik e Dozzle leem o socket do Docker (`:ro`), o que é aceitável apenas em laboratório local.

## Reportar um problema

Abra uma issue sem incluir tokens, senhas ou conteúdo do `.env`.

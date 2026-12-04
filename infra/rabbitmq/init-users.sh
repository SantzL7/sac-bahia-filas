#!/bin/sh
# Cria usuários de menor privilégio no RabbitMQ (executado a cada `docker compose up` pelo serviço rabbit-init).
# O usuário `sac` (administrador) fica só para operação; API e Worker usam usuários sem tag de gerenciamento.
# Idempotente: PUT cria ou atualiza. Senhas vêm do ambiente e não ficam em arquivos.
# Nas expressões regulares, [.] casa um ponto literal (evita escapes dentro do JSON).
set -eu
API="http://rabbitmq:15672/api"

put() {
  curl -fsS -o /dev/null -u "sac:${RABBITMQ_PASSWORD}" -X PUT \
    -H 'content-type: application/json' "$API/$1" -d "$2"
}

put users/sac_api    "{\"password\":\"${RABBITMQ_API_PASSWORD}\",\"tags\":\"\"}"
put users/sac_worker "{\"password\":\"${RABBITMQ_WORKER_PASSWORD}\",\"tags\":\"\"}"

# API: só escuta as notificações (fanout) e troca batimentos; não publica eventos de negócio.
put permissions/%2F/sac_api '{"configure":"^(sac[.]notifications|sac[.]heartbeat|amq[.]gen-.*)$","write":"^(sac[.]heartbeat|amq[.]gen-.*)$","read":"^(sac[.]notifications|sac[.]heartbeat|amq[.]gen-.*)$"}'

# Worker: dono do fluxo de eventos (sac.*), inclusive retry e DLQ via exchange padrão (amq.default).
put permissions/%2F/sac_worker '{"configure":"^(sac[.].*|amq[.]gen-.*)$","write":"^(sac[.].*|amq[.]gen-.*|amq[.]default)$","read":"^(sac[.].*|amq[.]gen-.*)$"}'

echo "rabbit-init: usuários sac_api e sac_worker configurados com permissões mínimas"

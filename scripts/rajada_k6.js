// Teste de rajada com k6: 100 emissões simultâneas, cada uma com sua Idempotency-Key.
// Sem k6 instalado, rode pelo Docker (veja docs/APRESENTACAO.md):
//   docker run --rm -i -e SAC_URL=https://host.docker.internal:8443 grafana/k6:0.55.0 run - < scripts/rajada_k6.js
import http from 'k6/http';
import { check } from 'k6';

const BASE = __ENV.SAC_URL || 'https://localhost:8443';

export const options = {
  scenarios: {
    rajada: { executor: 'per-vu-iterations', vus: 100, iterations: 1, maxDuration: '60s' },
  },
  insecureSkipTLSVerify: true, // certificado local autoassinado (somente demo)
  thresholds: { checks: ['rate==1'] },
};

export default function () {
  // A emissão é idempotente: cada requisição precisa de uma chave única (8–128 caracteres [A-Za-z0-9_-]).
  const chave = `k6-${__VU}-${__ITER}-${Date.now()}`;
  const r = http.post(`${BASE}/api/v1/postos/1/senhas`, JSON.stringify({ categoria: 'NORMAL' }), {
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': chave },
  });
  check(r, { 'senha emitida (201)': (res) => res.status === 201 });
}

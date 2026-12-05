const {test, before, after} = require('node:test');
const assert = require('node:assert/strict');
const {once} = require('node:events');
const {get} = require('node:http');
const {WebSocket} = require('ws');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = 'browser-api-tests-only-do-not-use-in-runtime-32';
process.env.HOSTNAME = 'browser-api-test';
const {server, wss, pool, notify} = require('../api/src/server');
const {issueToken, verifyToken} = require('../api/src/security');

const ticketId = '11111111-1111-4111-8111-111111111111';
const secretFields = {token: 'private-ticket-token', idempotency_key: 'private-request-key', request_hash: 'private-hash'};
const guiches = [{id: 1, posto_id: 1, nome: 'Guichê 1', ativo: true}, {id: 3, posto_id: 1, nome: 'Guichê 2', ativo: false},
  {id: 2, posto_id: 2, nome: 'Guichê 1', ativo: true}];
const tickets = [
  {id: ticketId, posto_id: 1, numero: 12, categoria: 'PRIORITARIA', status: 'CHAMADA', guiche_id: 1,
    chamada_em: '2026-12-05T12:00:00.000Z', criada_em: '2026-12-05T11:59:00.000Z', ...secretFields},
  {id: '22222222-2222-4222-8222-222222222222', posto_id: 1, numero: 11, categoria: 'NORMAL', status: 'FINALIZADA', guiche_id: 3,
    chamada_em: '2026-12-05T11:58:00.000Z', criada_em: '2026-12-05T11:57:00.000Z', ...secretFields},
  {id: '33333333-3333-4333-8333-333333333333', posto_id: 2, numero: 99, categoria: 'NORMAL', status: 'CHAMADA', guiche_id: 2,
    chamada_em: '2026-12-05T12:01:00.000Z', criada_em: '2026-12-05T12:00:00.000Z', ...secretFields},
];
let base;
let mutations = 0;

// Exercita o servidor HTTP e o handshake ws reais, sem exigir banco ou broker nos testes unitários.
async function query(sql, values = []) {
  let rows = [];
  if (/^(INSERT|UPDATE|DELETE)/.test(sql)) mutations++;
  if (sql.includes('FROM postos WHERE id=$1')) rows = [1, 2].includes(values[0]) ? [{id: values[0], nome: 'Posto de teste', cidade: 'Salvador'}] : [];
  else if (sql.includes('FROM senhas')) {
    if (sql.includes('WHERE s.id=$1') || sql.includes('WHERE id=$1')) rows = tickets.filter(t => t.id === values[0]);
    else rows = tickets.filter(t => t.posto_id === values[0] && (!sql.includes("status='CHAMADA'") || t.status === 'CHAMADA'));
    if (sql.includes('AS senha_id')) rows = rows.map(t => ({...t, senha_id: t.id}));
    if (sql.includes('AS guiche_nome')) rows = rows.map(t => ({...t,
      guiche_nome: guiches.find(g => g.id === t.guiche_id && g.posto_id === t.posto_id)?.nome ?? null}));
  }
  else if (sql.includes('FROM guiches')) rows = guiches.filter(g => sql.includes('WHERE id=$1') ? g.id === values[0] : g.posto_id === values[0]);
  return {rowCount: rows.length, rows};
}

before(async () => {
  pool.query = query;
  pool.connect = async () => ({query, release() {}});
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  for (const client of wss.clients) client.terminate();
  await new Promise(resolve => server.close(resolve));
  await new Promise(resolve => wss.close(resolve));
  await pool.end();
});

function httpRequest(path, token, method = 'GET') {
  return fetch(base + path, {method, headers: token ? {Authorization: `Bearer ${token}`} : {}});
}

async function openSocket({token, cli = false, origin = base, protocols, suffix = ''} = {}) {
  const headers = origin ? {Origin: origin} : {};
  if (cli) headers.Authorization = `Bearer ${token}`;
  const requested = protocols || (cli ? [] : ['sac.v1', `bearer.${token}`]);
  const socket = new WebSocket(base.replace('http:', 'ws:') + '/ws' + suffix, requested, {headers, handshakeTimeout: 2000});
  let negotiated;
  socket.once('upgrade', response => {negotiated = response.headers['sec-websocket-protocol'];});
  const [message] = await once(socket, 'message');
  return {socket, welcome: JSON.parse(message.toString()), negotiated};
}

async function rejectedSocket({token, origin = base, protocols, suffix = ''} = {}) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(base.replace('http:', 'ws:') + '/ws' + suffix,
      protocols || ['sac.v1', `bearer.${token}`], {headers: {Origin: origin}, handshakeTimeout: 2000});
    socket.on('error', () => {});
    socket.once('open', () => {socket.terminate(); reject(new Error('Handshake deveria ser recusado'));});
    socket.once('unexpected-response', (_request, response) => {
      response.resume();
      socket.terminate();
      resolve(response.statusCode);
    });
  });
}

test('painel público limita os dados e emite somente identidade PAINEL por duas horas', async () => {
  const response = await httpRequest('/api/v1/postos/1/painel');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('x-node-id'), 'browser-api-test');
  const data = await response.json();
  assert.equal(data.posto_id, 1);
  assert.equal(data.expira_em_segundos, 7200);
  assert.equal(data.chamadas.length, 2);
  for (const chamada of data.chamadas) {
    assert.deepEqual(Object.keys(chamada).sort(), ['categoria', 'chamada_em', 'guiche_id', 'guiche_nome', 'numero', 'status']);
    assert.notEqual(chamada.numero, 99);
  }
  const claims = verifyToken(data.token_painel);
  assert.equal(claims.role, 'PAINEL');
  assert.equal(claims.posto_id, 1);
  assert.equal(claims.exp - claims.iat, 7200);
  assert.equal(claims.ticket_id, undefined);
  assert.equal(JSON.stringify(data).includes('private-'), false);
});

test('atendente recupera guichês e atendimentos chamados sem perder o estado ao recarregar', async () => {
  const token = issueToken({role: 'ATENDENTE', posto_id: 1});
  const desks = await httpRequest('/api/v1/postos/1/guiches', token);
  assert.equal(desks.status, 200);
  assert.deepEqual((await desks.json()).guiches, guiches.filter(g => g.posto_id === 1));
  const first = await httpRequest('/api/v1/postos/1/atendimentos', token);
  assert.equal(first.status, 200);
  const state = await first.json();
  assert.equal(state.atendimentos.length, 1);
  assert.equal(state.atendimentos[0].senha_id, ticketId);
  assert.equal(state.atendimentos[0].status, 'CHAMADA');
  assert.equal(state.atendimentos[0].guiche_id, 1);
  const refreshed = await httpRequest('/api/v1/postos/1/atendimentos', token);
  assert.deepEqual(await refreshed.json(), state);
});

test('painel e senha individual usam nome cadastrado do guichê, sem confundir com seu ID', async () => {
  const panelResponse = await httpRequest('/api/v1/postos/2/painel');
  assert.equal(panelResponse.status, 200);
  const panel = await panelResponse.json();
  assert.equal(panel.chamadas[0].guiche_id, 2);
  assert.equal(panel.chamadas[0].guiche_nome, 'Guichê 1');
  const id = tickets.find(t => t.posto_id === 2).id;
  const token = issueToken({role: 'CIDADAO', posto_id: 2, ticket_id: id});
  const ticketResponse = await httpRequest(`/api/v1/senhas/${id}`, token);
  assert.equal(ticketResponse.status, 200);
  const ticket = await ticketResponse.json();
  assert.equal(ticket.senha_id, id);
  assert.equal(ticket.guiche_id, 2);
  assert.equal(ticket.guiche_nome, 'Guichê 1');
});

test('novas rotas distinguem autenticação, escopo, IDs inválidos e posto inexistente', async () => {
  const staff = issueToken({role: 'ATENDENTE', posto_id: 1});
  const other = issueToken({role: 'ATENDENTE', posto_id: 2});
  const citizen = issueToken({role: 'CIDADAO', posto_id: 1, ticket_id: ticketId});
  for (const endpoint of ['guiches', 'atendimentos']) {
    assert.equal((await httpRequest(`/api/v1/postos/1/${endpoint}`)).status, 401);
    assert.equal((await httpRequest(`/api/v1/postos/1/${endpoint}`, other)).status, 403);
    assert.equal((await httpRequest(`/api/v1/postos/1/${endpoint}`, citizen)).status, 403);
    assert.equal((await httpRequest(`/api/v1/postos/01/${endpoint}`, staff)).status, 400);
    const missing = issueToken({role: 'ATENDENTE', posto_id: 3});
    assert.equal((await httpRequest(`/api/v1/postos/3/${endpoint}`, missing)).status, 404);
  }
  assert.equal((await httpRequest('/api/v1/postos/0/painel')).status, 400);
  assert.equal((await httpRequest('/api/v1/postos/999999999999999999999/painel')).status, 400);
  assert.equal((await httpRequest('/api/v1/postos/3/painel')).status, 404);
});

test('JWT do painel não acessa senha individual nem operações de atendente', async () => {
  const panel = await (await httpRequest('/api/v1/postos/1/painel')).json();
  const token = panel.token_painel;
  mutations = 0;
  assert.equal((await httpRequest(`/api/v1/senhas/${ticketId}`, token)).status, 403);
  assert.equal((await httpRequest('/api/v1/postos/1/guiches', token)).status, 403);
  assert.equal((await httpRequest('/api/v1/postos/1/atendimentos', token)).status, 403);
  assert.equal((await httpRequest('/api/v1/guiches/1/chamar', token, 'POST')).status, 403);
  assert.equal((await httpRequest(`/api/v1/senhas/${ticketId}/finalizar`, token, 'POST')).status, 403);
  assert.equal(mutations, 0);
});

test('browser WSS negocia só sac.v1 e entrega ao painel somente eventos do seu posto', async () => {
  const panel = await (await httpRequest('/api/v1/postos/1/painel')).json();
  const {socket, welcome, negotiated} = await openSocket({token: panel.token_painel});
  try {
    assert.equal(negotiated, 'sac.v1');
    assert.equal(socket.protocol, 'sac.v1');
    assert.equal(welcome.tipo, 'CONECTADO');
    assert.equal(welcome.posto_id, 1);
    const event = once(socket, 'message');
    notify({posto_id: 2, tipo: 'SENHA_CHAMADA', event_id: 'other', correlation_id: 'other'});
    notify({posto_id: 1, tipo: 'SENHA_CHAMADA', event_id: 'mine', correlation_id: 'mine'});
    const [payload] = await event;
    const data = JSON.parse(payload.toString());
    assert.equal(data.tipo, 'FILA_ATUALIZADA');
    assert.equal(data.posto_id, 1);
    assert.equal(data.correlation_id, 'mine');
    assert.equal(data.senha_id, undefined);
    assert.equal(data.token, undefined);
  } finally {socket.terminate();}
});

test('handshake CLI com Authorization continua aceito, com e sem Origin', async () => {
  const token = issueToken({role: 'CIDADAO', posto_id: 1, ticket_id: ticketId});
  for (const origin of [base, null]) {
    const {socket, welcome, negotiated} = await openSocket({token, cli: true, origin});
    assert.equal(welcome.tipo, 'CONECTADO');
    assert.equal(negotiated, undefined);
    socket.terminate();
  }
});

test('Origin estrangeira e credenciais inválidas não abrem o canal', async () => {
  const token = issueToken({role: 'PAINEL', posto_id: 1});
  assert.equal(await rejectedSocket({token, origin: 'https://site-externo.invalid'}), 403);
  assert.equal(await rejectedSocket({token, origin: 'null'}), 403);
  assert.equal(await rejectedSocket({token, protocols: [`bearer.${token}`]}), 401);
  assert.equal(await rejectedSocket({token: 'invalido'}), 401);
  assert.equal(await rejectedSocket({token, suffix: '?token=nao-aceito'}), 401);
  const expired = jwt.sign({role: 'PAINEL', posto_id: 1, exp: 1, iss: 'sac-bahia-mvp', aud: 'sac-bahia-mvp'}, process.env.JWT_SECRET);
  assert.equal(await rejectedSocket({token: expired}), 401);
});

test('respostas HTTP têm CSP sem scripts inline e contrato público em YAML', async () => {
  const response = await httpRequest('/openapi.yaml');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-node-id'), 'browser-api-test');
  const csp = response.headers.get('content-security-policy');
  assert.ok(csp.includes("script-src 'self'"));
  assert.ok(csp.includes("frame-ancestors 'none'"));
  assert.equal(csp.includes('unsafe-inline'), false);
  assert.ok((await response.text()).includes('/api/v1/postos/{id}/painel:'));
});

test('HTML não é armazenado e JavaScript é revalidado por ETag após atualizações', async () => {
  const html = await httpRequest('/');
  assert.equal(html.status, 200);
  assert.equal(html.headers.get('cache-control'), 'no-store');
  await html.text();
  const asset = await httpRequest('/app.js');
  assert.equal(asset.status, 200);
  assert.equal(asset.headers.get('cache-control'), 'no-cache');
  const etag = asset.headers.get('etag');
  assert.ok(etag);
  await asset.text();
  const revalidated = await new Promise((resolve, reject) => {
    get(base + '/app.js', {headers: {'If-None-Match': etag}}, response => {
      response.resume();
      resolve({status: response.statusCode, cache: response.headers['cache-control']});
    }).on('error', reject);
  });
  assert.equal(revalidated.status, 304);
  assert.equal(revalidated.cache, 'no-cache');
});

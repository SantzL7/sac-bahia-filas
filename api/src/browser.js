const express = require('express');
const path = require('node:path');
const {samePosto} = require('../../shared/core');

const ROOT = path.resolve(__dirname, '../..');
const FRONTEND = path.join(ROOT, 'frontend');
const asyncRoute = fn => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
const problem = (status, message) => Object.assign(new Error(message), {status});

function postoId(value) {
  const id = Number(value);
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(id)) throw problem(400, 'ID do posto inválido');
  return id;
}

function browserHeaders(req, res, next) {
  res.setHeader('X-Node-ID', process.env.HOSTNAME || 'local');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  const host = req.headers.host || '';
  const sockets = /^[a-z0-9.[\]:-]+$/i.test(host) ? ` wss://${host} ws://${host}` : '';
  res.setHeader('Content-Security-Policy', [
    "default-src 'none'", "script-src 'self'", "style-src 'self'", "img-src 'self' data:",
    "font-src 'self'", `connect-src 'self'${sockets}`, "manifest-src 'self'",
    "base-uri 'none'", "object-src 'none'", "frame-ancestors 'none'", "form-action 'self'",
  ].join('; '));
  next();
}

function createBrowserRouter({pool, authenticate, issueToken}) {
  const router = express.Router();
  async function findPosto(id) {
    const result = await pool.query('SELECT id,nome,cidade FROM postos WHERE id=$1', [id]);
    if (!result.rowCount) throw problem(404, 'Posto inexistente');
    return result.rows[0];
  }
  function requireStaff(auth, id) {
    if (!samePosto(auth, id)) throw problem(403, 'Posto fora do escopo do atendente');
  }

  router.get('/api/v1/postos/:id/guiches', authenticate, asyncRoute(async (req, res) => {
    const id = postoId(req.params.id);
    requireStaff(req.auth, id);
    await findPosto(id);
    const result = await pool.query('SELECT id,posto_id,nome,ativo FROM guiches WHERE posto_id=$1 ORDER BY id', [id]);
    res.json({posto_id: id, guiches: result.rows});
  }));

  router.get('/api/v1/postos/:id/atendimentos', authenticate, asyncRoute(async (req, res) => {
    const id = postoId(req.params.id);
    requireStaff(req.auth, id);
    await findPosto(id);
    const result = await pool.query(`SELECT id,id AS senha_id,posto_id,numero,categoria,status,guiche_id,chamada_em,criada_em
      FROM senhas WHERE posto_id=$1 AND status='CHAMADA' ORDER BY chamada_em DESC,numero DESC`, [id]);
    res.json({posto_id: id, atendimentos: result.rows});
  }));

  router.get('/api/v1/postos/:id/painel', asyncRoute(async (req, res) => {
    const id = postoId(req.params.id);
    await findPosto(id);
    const result = await pool.query(`SELECT s.numero,s.categoria,s.guiche_id,g.nome AS guiche_nome,s.chamada_em,s.status
      FROM senhas s LEFT JOIN guiches g ON g.id=s.guiche_id AND g.posto_id=s.posto_id
      WHERE s.posto_id=$1 AND s.status IN ('CHAMADA','FINALIZADA') AND s.chamada_em IS NOT NULL
      ORDER BY s.chamada_em DESC,s.numero DESC LIMIT 10`, [id]);
    // Contrato público fechado: nunca retornar JWTs pessoais, UUIDs ou chaves de idempotência.
    const chamadas = result.rows.map(({numero, categoria, guiche_id, guiche_nome, chamada_em, status}) =>
      ({numero, categoria, guiche_id, guiche_nome: guiche_nome ?? null, chamada_em, status}));
    res.json({posto_id: id, chamadas, token_painel: issueToken({role: 'PAINEL', posto_id: id}), expira_em_segundos: 7200});
  }));
  return router;
}

function installFrontend(app) {
  app.get('/openapi.yaml', (_req, res) => {
    res.setHeader('Cache-Control', 'no-cache');
    res.type('application/yaml').sendFile(path.join(ROOT, 'openapi.yaml'));
  });
  app.get(['/cidadao', '/atendente', '/painel'], (_req, res) => res.sendFile(path.join(FRONTEND, 'index.html')));
  app.use(express.static(FRONTEND, {
    dotfiles: 'deny',
    redirect: false,
    maxAge: 0,
    etag: true,
    setHeaders(res, file) {
      res.setHeader('Cache-Control', file.endsWith('.html') ? 'no-store' : 'no-cache');
    },
  }));
}

function authorizeWebSocket(req, verifyToken, bearer) {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname !== '/ws' || url.search) throw problem(401, 'Canal WebSocket inválido');
  if (req.headers.origin) {
    let origin;
    try { origin = new URL(req.headers.origin); } catch { throw problem(403, 'Origin inválida'); }
    if (!['https:', 'http:'].includes(origin.protocol) || origin.username || origin.password ||
      origin.host.toLowerCase() !== String(req.headers.host || '').toLowerCase()) {
      throw problem(403, 'Origin não autorizada');
    }
  }
  const protocols = String(req.headers['sec-websocket-protocol'] || '').split(',').map(p => p.trim()).filter(Boolean);
  const credentials = protocols.filter(p => p.startsWith('bearer.'));
  if (credentials.length > 1 || (credentials.length && !protocols.includes('sac.v1'))) {
    throw problem(401, 'Subprotocolo inválido');
  }
  const headerToken = bearer(req);
  const protocolToken = credentials.length ? credentials[0].slice(7) : null;
  if (headerToken && protocolToken && headerToken !== protocolToken) throw problem(401, 'Credenciais divergentes');
  const auth = verifyToken(headerToken || protocolToken || '');
  if (!['CIDADAO', 'ATENDENTE', 'PAINEL'].includes(auth.role) || !Number.isSafeInteger(auth.posto_id) || auth.posto_id < 1) {
    throw problem(401, 'Papel inválido');
  }
  return auth;
}

function selectWebSocketProtocol(protocols) {
  // O JWT é uma credencial de entrada, nunca um subprotocolo devolvido ao navegador.
  return protocols.has('sac.v1') ? 'sac.v1' : false;
}

module.exports = {browserHeaders, createBrowserRouter, installFrontend, authorizeWebSocket, selectWebSocketProtocol};

// Detector de falhas por heartbeat entre os nós (APIs e Workers).
// Cada nó publica um batimento a cada 5 s no exchange fanout `sac.heartbeat`; todos escutam.
// Se um par fica 15 s sem bater, o nó registra `node_lost`; quando volta, `node_joined`.
// É um detector "não confiável" no sentido clássico: um nó lento pode ser suspeito por engano.
const amqp = require('amqplib');
const { log } = require('./log');
const { backoffMs } = require('./core');

const INTERVAL_MS = 5000;
const TIMEOUT_MS = 15000;

function startHeartbeat(service) {
  const me = process.env.HOSTNAME || String(process.pid);
  const peers = new Map();
  let conn = null, ch = null, stopped = false, attempts = 0, pending = null;

  function schedule() {
    if (stopped || pending) return;
    const delay = backoffMs(attempts++, 500, 8000);
    pending = setTimeout(() => { pending = null; connect(); }, delay);
  }
  function onDown() {
    // Sem broker não dá para distinguir "par caiu" de "eu perdi a rede": não acusa ninguém.
    if (ch) log('warn', 'heartbeat_channel_down', { known_peers: peers.size });
    ch = null; peers.clear();
    schedule();
  }
  function onBeat(msg) {
    if (!msg) return;
    try {
      const hb = JSON.parse(msg.content.toString('utf8'));
      if (!hb.instance || hb.instance === me) return;
      if (!peers.has(hb.instance)) log('info', 'node_joined', { peer: hb.instance, peer_service: hb.service });
      peers.set(hb.instance, { service: hb.service, seen: Date.now() });
    } catch { /* batimento malformado é ignorado */ }
  }
  async function connect() {
    if (stopped) return;
    try {
      conn = await amqp.connect(process.env.AMQP_URL, { timeout: 3000 });
      conn.on('error', () => {});
      conn.on('close', onDown);
      const channel = await conn.createChannel();
      await channel.assertExchange('sac.heartbeat', 'fanout', { durable: false });
      const q = await channel.assertQueue('', { exclusive: true, autoDelete: true });
      await channel.bindQueue(q.queue, 'sac.heartbeat', '');
      await channel.consume(q.queue, onBeat, { noAck: true });
      ch = channel; attempts = 0;
      log('info', 'heartbeat_started', { interval_ms: INTERVAL_MS, timeout_ms: TIMEOUT_MS });
    } catch {
      try { await conn?.close(); } catch { /* já encerrada */ }
      ch = null; schedule();
    }
  }
  function tick() {
    if (!ch) return;
    try {
      ch.publish('sac.heartbeat', '', Buffer.from(JSON.stringify({ service, instance: me, ts: Date.now() })));
    } catch { /* o evento close cuida da reconexão */ }
    const now = Date.now();
    for (const [id, peer] of peers) {
      if (now - peer.seen > TIMEOUT_MS) {
        peers.delete(id);
        log('warn', 'node_lost', { peer: id, peer_service: peer.service, last_seen_ms: now - peer.seen });
      }
    }
  }

  connect();
  const timer = setInterval(tick, INTERVAL_MS);
  return () => { stopped = true; clearInterval(timer); if (pending) clearTimeout(pending); conn?.close().catch(() => {}); };
}

module.exports = { startHeartbeat };

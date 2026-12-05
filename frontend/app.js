/* Interface servida pela própria API. Nenhuma senha ou credencial entra em URLs ou evidências. */
const $ = id => document.getElementById(id);
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
const paths = {
  ticket: '<path d="M4 5h16v5a2 2 0 0 0 0 4v5H4v-5a2 2 0 0 0 0-4V5Z"/><path d="M15 6v2m0 3v2m0 3v2M8 9h3m-3 5h3"/>',
  pin: '<path d="M20 10c0 6-8 11-8 11S4 16 4 10a8 8 0 1 1 16 0Z"/><circle cx="12" cy="10" r="2.5"/>',
  person: '<circle cx="12" cy="8" r="3"/><path d="M5 21v-3a7 7 0 0 1 14 0v3"/>',
  heart: '<path d="m12 20-8-8a5 5 0 0 1 8-6 5 5 0 0 1 8 6Z"/>',
  shield: '<path d="m12 3 8 3v6c0 5-8 9-8 9s-8-4-8-9V6Z"/><path d="m8 12 3 3 5-6"/>',
  refresh: '<path d="M20 7v5h-5M4 17v-5h5"/><path d="M6 7a7 7 0 0 1 12-1l2 3M4 15l2 3a7 7 0 0 0 12-1"/>',
  bolt: '<path d="m13 2-9 12h7l-1 8 10-13h-7Z"/>',
  bell: '<path d="M6 8a6 6 0 0 1 12 0c0 7 3 7 3 9H3c0-2 3-2 3-9m4 12h4"/>',
  check: '<path d="m5 12 4 4L20 5"/>',
  desk: '<path d="M3 10h18v5H3zm3 5v6m12-6v6M8 10V4h8v6"/>',
  lock: '<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V6a4 4 0 0 1 8 0v4m-4 5v2"/>',
  expand: '<path d="M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5"/>',
  download: '<path d="M12 3v12m-4-4 4 4 4-4M4 16v5h16v-5"/>',
  layers: '<path d="m12 3 10 5-10 5L2 8Zm-9 9 9 5 9-5m-18 5 9 5 9-5"/>',
  database: '<ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 4 16 4 16 0V5M4 12c0 4 16 4 16 0"/>',
  screen: '<rect x="3" y="3" width="18" height="13" rx="2"/><path d="M8 21h8m-4-5v5M7 8h4m-4 3h8"/>',
  search: '<circle cx="10" cy="10" r="6"/><path d="m15 15 6 6"/>',
  external: '<path d="M14 3h7v7m0-7L10 14M10 3H3v18h18v-7"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6m0-10v1"/>',
  spark: '<path d="m12 2 2.5 7.5L22 12l-7.5 2.5L12 22l-2.5-7.5L2 12l7.5-2.5Z"/>',
};
const icon = name => '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + (paths[name] || paths.info) + '</svg>';
document.querySelectorAll('[data-icon]').forEach(el => { el.innerHTML = icon(el.dataset.icon); });
const emptyTicket = $('citizen-ticket').innerHTML;
const STORAGE = {citizen: 'sac.citizen.v1', staff: 'sac.staff.v1', issuance: 'sac.issuance.v1'};
function stored(key) { try { return JSON.parse(sessionStorage.getItem(key)); } catch { return null; } }
function save(key, value) { try { if (value) sessionStorage.setItem(key, JSON.stringify(value)); else sessionStorage.removeItem(key); } catch { /* Interface continua em memória se o armazenamento estiver bloqueado. */ } }
const state = {postos: [], citizen: stored(STORAGE.citizen), staff: stored(STORAGE.staff), ticket: null, guiches: [], active: [], queues: {}, calls: [], events: [], requests: 0, nodes: new Set(), lastBurst: null, lastReplicas: null, view: 'cidadao', publicPosto: null, issuance: stored(STORAGE.issuance), issuing: false, staffBusy: false, staffUncertain: false, sound: false};
const streams = {};
const refreshes = {};
let booting = false;
let publicForce = false;
const code = ticket => (ticket.categoria === 'PRIORITARIA' ? 'P' : 'N') + String(ticket.numero).padStart(3, '0');
const posto = id => state.postos.find(p => Number(p.id) === Number(id));
const postoName = id => posto(id)?.nome || 'Posto ' + id;
const time = value => value ? new Date(value).toLocaleTimeString('pt-BR', {hour: '2-digit', minute: '2-digit', second: '2-digit'}) : '—';
const deskName = (id, name) => name || state.guiches.find(g => Number(g.id) === Number(id))?.nome || 'Guichê (ID ' + id + ')';

function message(id, text) { const el = $(id); el.textContent = text || ''; el.hidden = !text; }
function toast(text, error = false) {
  const el = document.createElement('div'); el.className = 'toast' + (error ? ' toast-error' : ''); el.textContent = text;
  $('toast-region').append(el); setTimeout(() => el.remove(), 6000);
}
function busy(button, active) { button.disabled = active; button.classList.toggle('is-busy', active); button.setAttribute('aria-busy', String(active)); }
// Uma alteração ocorrida durante uma leitura provoca uma segunda leitura: nenhum evento é descartado.
function reconcile(name, task) {
  const pending = refreshes[name] || (refreshes[name] = {dirty: false, promise: null}); pending.dirty = true;
  if (!pending.promise) pending.promise = (async () => { while (pending.dirty) { pending.dirty = false; await task(); } })().finally(() => { pending.promise = null; });
  return pending.promise;
}
function tokenExpired(token) {
  try { const payload = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))); return !payload.exp || payload.exp * 1000 <= Date.now() + 1000; } catch { return true; }
}
function record(entry) {
  state.events.unshift({em: new Date().toISOString(), ...entry}); state.events.length = Math.min(state.events.length, 120);
  renderTimeline(); renderLabMetrics();
}
function errorText(error) {
  if (error.status === 401) return 'Sessão ausente ou expirada. Entre novamente para continuar.';
  if (error.status === 403) return 'Este acesso não tem permissão para operar neste posto.';
  return error.message || 'Não foi possível concluir a operação. Tente novamente.';
}
async function api(path, {method = 'GET', token, body, headers = {}, timeout = 15000, quiet = false} = {}) {
  const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), timeout); const start = performance.now();
  try {
    const response = await fetch(path, {method, cache: 'no-store', credentials: 'same-origin', signal: controller.signal, headers: {...(body ? {'Content-Type': 'application/json'} : {}), ...(token ? {Authorization: 'Bearer ' + token} : {}), ...headers}, ...(body ? {body: JSON.stringify(body)} : {})});
    const data = await response.json().catch(() => ({}));
    const meta = {tipo: 'HTTP', metodo: method, rota: path, status: response.status, node: response.headers.get('X-Node-ID'), correlation_id: response.headers.get('X-Correlation-ID'), duracao_ms: Math.round(performance.now() - start)};
    state.requests++; if (meta.node) state.nodes.add(meta.node); if (!quiet) record(meta);
    if (!response.ok) throw Object.assign(new Error(data.erro || data.error || data.message || 'A API retornou HTTP ' + response.status + '.'), {status: response.status, meta});
    return {data, meta};
  } catch (error) {
    if (!error.status) throw new Error(error.name === 'AbortError' ? 'O sistema demorou a responder. Tente novamente; sua emissão usa proteção contra duplicidade.' : 'Não foi possível conectar à API. Confira os serviços e sua conexão.');
    throw error;
  } finally { clearTimeout(timer); }
}
function liveStatus(name, status) {
  const element = $({citizen: 'citizen-stream', staff: 'staff-stream', public: 'public-stream'}[name]);
  if (!element) return;
  element.dataset.state = status; element.className = 'live-label is-' + status;
  element.innerHTML = '<span class="status-dot"></span>' + ({connected: 'Ao vivo', connecting: 'Reconectando…', offline: 'Desconectado', idle: 'Aguardando senha'}[status] || 'Desconectado');
}
function disconnect(name) {
  const old = streams[name]; if (old) { old.stopped = true; clearTimeout(old.timer); clearTimeout(old.refreshTimer); old.socket?.close(1000); delete streams[name]; }
  liveStatus(name, name === 'citizen' ? 'idle' : 'offline');
}
function connect(name, token, onUpdate) {
  if (streams[name]?.token === token) return;
  disconnect(name);
  const stream = {token, stopped: false, attempts: 0, socket: null, timer: null, refreshTimer: null}; streams[name] = stream;
  function scheduleUpdate() {
    clearTimeout(stream.refreshTimer);
    stream.refreshTimer = setTimeout(() => { if (!stream.stopped) onUpdate().catch(error => toast(errorText(error), true)); }, 160);
  }
  function open() {
    if (stream.stopped) return;
    if (tokenExpired(stream.token)) {
      disconnect(name);
      if (name === 'public') openPublic(true).catch(error => toast(errorText(error), true));
      else onUpdate().catch(error => toast(errorText(error), true));
      return;
    }
    liveStatus(name, 'connecting');
    const url = new URL('/ws', location.href); url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(url, ['sac.v1', 'bearer.' + token]); stream.socket = socket;
    socket.addEventListener('open', () => { if (stream.stopped) return; stream.attempts = 0; liveStatus(name, 'connected'); record({tipo: 'WEBSOCKET', evento: 'CONECTADO', canal: name}); scheduleUpdate(); });
    socket.addEventListener('message', event => {
      let data; try { data = JSON.parse(event.data); } catch { return; }
      if (data.tipo === 'FILA_ATUALIZADA') { record({tipo: 'WEBSOCKET', evento: data.evento, posto_id: data.posto_id, canal: name, correlation_id: data.correlation_id}); scheduleUpdate(); }
    });
    socket.addEventListener('close', event => {
      if (stream.stopped) return;
      if ([1008, 4001, 4401].includes(event.code)) { liveStatus(name, 'offline'); if (name === 'public') { disconnect(name); openPublic(true).catch(() => {}); } return; }
      liveStatus(name, 'connecting'); record({tipo: 'WEBSOCKET', evento: 'RECONEXÃO', canal: name});
      stream.timer = setTimeout(open, Math.min(12000, 700 * (2 ** Math.min(stream.attempts++, 4))) + Math.random() * 300);
    });
    socket.addEventListener('error', () => { liveStatus(name, 'connecting'); });
  }
  open();
}

async function queue(id) { const {data} = await api('/api/v1/postos/' + id + '/fila'); state.queues[id] = data; return data; }
function renderQueue(id) {
  const q = state.queues[id]; if (!q) return;
  $('queue-waiting').textContent = q.quantidade_aguardando;
  $('queue-estimate').textContent = q.tempo_espera_minutos + ' min';
  $('queue-desks').textContent = q.guiches_ativos;
  $('queue-updated').textContent = 'Atualizado às ' + time(q.atualizado_em) + ' · estimativa simulada';
  $('citizen-location').textContent = posto(id)?.cidade || '';
}
function renderCitizen() {
  const ticket = state.ticket;
  const active = Boolean(state.citizen && (!ticket || ticket.status !== 'FINALIZADA'));
  $('citizen-posto').disabled = active || state.issuing;
  document.querySelectorAll('[name="categoria"]').forEach(el => { el.disabled = active || state.issuing; });
  $('issue-ticket').disabled = Boolean(state.citizen) || state.issuing || !state.postos.length;
  if (!ticket) { $('citizen-ticket').innerHTML = emptyTicket; return; }
  const statusClass = {AGUARDANDO: 'waiting', CHAMADA: 'called', FINALIZADA: 'finished'}[ticket.status] || 'waiting';
  const title = {AGUARDANDO: 'Você está na fila', CHAMADA: 'Chegou a sua vez!', FINALIZADA: 'Atendimento concluído'}[ticket.status] || ticket.status;
  const description = ticket.status === 'CHAMADA' ? 'Dirija-se ao ' + deskName(ticket.guiche_id, ticket.guiche_nome) + '.' : ticket.status === 'FINALIZADA' ? 'Obrigado! Seu atendimento foi finalizado.' : 'Acompanhe sua posição. A atualização é automática.';
  $('citizen-ticket').innerHTML = '<article class="ticket-card status-' + statusClass + '"><div class="ticket-top"><span class="eyebrow">SUA SENHA DIGITAL</span><span class="ticket-status" data-testid="ticket-status" data-status="' + esc(ticket.status) + '">' + esc(ticket.status) + '</span></div><div class="ticket-code-caption">' + (ticket.categoria === 'PRIORITARIA' ? 'ATENDIMENTO PRIORITÁRIO' : 'ATENDIMENTO CONVENCIONAL') + '</div><div class="ticket-number" data-testid="ticket-code">' + esc(code(ticket)) + '</div><h2>' + esc(title) + '</h2><p>' + esc(description) + '</p><div class="ticket-perforation"></div><div class="ticket-details"><div class="ticket-place">' + icon('pin') + '<span>' + esc(postoName(ticket.posto_id)) + '</span></div><div class="ticket-stats"><div><span>Posição na fila</span><strong data-testid="ticket-position">' + (ticket.status === 'AGUARDANDO' ? esc(ticket.posicao ?? '—') + 'ª' : '—') + '</strong></div><div><span>' + (ticket.status === 'CHAMADA' ? 'Guichê' : 'Espera estimada') + '</span><strong>' + (ticket.status === 'CHAMADA' ? esc(deskName(ticket.guiche_id, ticket.guiche_nome)) : ticket.status === 'FINALIZADA' ? 'Concluído' : esc(ticket.tempo_espera_minutos ?? '—') + ' min') + '</strong></div></div></div><div class="ticket-bottom"><span>' + icon(ticket.status === 'FINALIZADA' ? 'check' : 'bolt') + (ticket.status === 'FINALIZADA' ? 'Ciclo concluído' : 'Atualizações por WebSocket') + '</span><button type="button" class="sound-toggle" id="sound-toggle" aria-pressed="' + state.sound + '">' + icon('bell') + (state.sound ? 'Som ligado' : 'Ativar som') + '</button></div>' + (ticket.status === 'FINALIZADA' ? '<button type="button" class="button button-primary ticket-empty-action" id="new-ticket">Retirar outra senha</button>' : '') + '</article>';
  $('sound-toggle').addEventListener('click', () => { state.sound = !state.sound; if (state.sound) chime(); renderCitizen(); });
  $('new-ticket')?.addEventListener('click', () => { disconnect('citizen'); state.citizen = null; state.ticket = null; state.issuance = null; save(STORAGE.citizen, null); renderCitizen(); });
}
function chime() {
  try { const ctx = new window.AudioContext(); const oscillator = ctx.createOscillator(); const gain = ctx.createGain(); oscillator.connect(gain); gain.connect(ctx.destination); oscillator.frequency.setValueAtTime(660, ctx.currentTime); oscillator.frequency.setValueAtTime(880, ctx.currentTime + 0.16); gain.gain.setValueAtTime(0.12, ctx.currentTime); gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.55); oscillator.start(); oscillator.stop(ctx.currentTime + 0.6); oscillator.addEventListener('ended', () => ctx.close()); } catch { /* Som é uma conveniência opcional. */ }
}
function refreshCitizen() { return reconcile('citizen', async () => {
  const session = state.citizen;
  try {
    const id = session?.posto_id || Number($('citizen-posto').value);
    const results = await Promise.all([queue(id), ...(session ? [api('/api/v1/senhas/' + session.senha_id, {token: session.token})] : [])]);
    if (state.citizen !== session || (!session && Number($('citizen-posto').value) !== id)) return;
    if (results[1]) { const previous = state.ticket?.status; state.ticket = {...session, ...results[1].data}; renderCitizen(); if (previous !== 'CHAMADA' && state.ticket.status === 'CHAMADA' && state.sound) chime(); }
    renderQueue(id);
  } catch (error) {
    if (state.citizen !== session) return;
    if (error.status === 401) { disconnect('citizen'); message('citizen-error', 'A sessão da senha expirou. Retire uma nova senha ou procure o atendimento.'); state.citizen = null; state.ticket = null; save(STORAGE.citizen, null); renderCitizen(); }
    else throw error;
  }
}); }
async function issueTicket(event) {
  event.preventDefault(); if (state.issuing || state.citizen) return;
  state.issuing = true; message('citizen-error', ''); busy($('issue-ticket'), true);
  const id = Number($('citizen-posto').value); const categoria = document.querySelector('[name="categoria"]:checked').value;
  const fingerprint = id + ':' + categoria;
  if (!state.issuance || state.issuance.fingerprint !== fingerprint) state.issuance = {fingerprint, posto_id: id, categoria, key: crypto.randomUUID()};
  save(STORAGE.issuance, state.issuance);
  try {
    const {data} = await api('/api/v1/postos/' + id + '/senhas', {method: 'POST', headers: {'Idempotency-Key': state.issuance.key}, body: {categoria}});
    state.citizen = {...data, posto_id: id}; save(STORAGE.citizen, state.citizen); state.ticket = {...state.citizen, status: data.status}; save(STORAGE.issuance, null);
    connect('citizen', data.token, refreshCitizen); await refreshCitizen(); toast('Senha ' + code(data) + ' emitida. Acompanhe seu atendimento aqui.');
  } catch (error) { message('citizen-error', errorText(error)); }
  finally { state.issuing = false; busy($('issue-ticket'), false); renderCitizen(); }
}

function renderStaff() {
  const logged = Boolean(state.staff); $('staff-login-panel').hidden = logged; $('staff-workspace').hidden = !logged; if (!logged) return;
  $('staff-post-name').textContent = postoName(state.staff.posto_id);
  const q = state.queues[state.staff.posto_id];
  $('staff-stats').innerHTML = [['Aguardando', q?.quantidade_aguardando ?? '—', 'person'], ['Prioritárias', q?.prioritarias ?? '—', 'heart'], ['Em atendimento', state.active.length, 'desk'], ['Espera simulada', q ? q.tempo_espera_minutos + ' min' : '—', 'bell']].map(([label, value, symbol]) => '<div class="metric-box"><span class="metric-icon">' + icon(symbol) + '</span><div><span class="metric-label">' + label + '</span><strong class="metric-number">' + esc(value) + '</strong></div></div>').join('');
  const select = $('staff-guiche'); const selected = select.value;
  const desks = state.guiches.filter(g => g.ativo);
  select.innerHTML = desks.map(g => '<option value="' + esc(g.id) + '">' + esc(g.nome) + ' · ID ' + esc(g.id) + '</option>').join('');
  if (desks.some(g => String(g.id) === selected)) select.value = selected;
  select.disabled = state.staffBusy || !desks.length;
  renderDesk();
  $('active-count').textContent = state.active.length;
  $('active-list').innerHTML = state.active.length ? state.active.map(t => '<div class="active-row"><span class="active-code">' + esc(code(t)) + '</span><div class="active-meta"><strong>' + esc(deskName(t.guiche_id)) + '</strong><span>' + (t.categoria === 'PRIORITARIA' ? 'Prioritário' : 'Convencional') + ' · ' + time(t.chamada_em) + '</span></div><button type="button" class="button button-small button-secondary" data-finish="' + esc(t.id || t.senha_id) + '"' + (state.staffBusy || state.staffUncertain ? ' disabled' : '') + '>Finalizar</button></div>').join('') : '<div class="empty-state">' + icon('check') + '<strong>Nenhum atendimento em andamento</strong><p>As senhas chamadas neste posto aparecerão aqui.</p></div>';
}
function renderDesk() {
  const current = state.active.find(t => Number(t.guiche_id) === Number($('staff-guiche').value));
  $('staff-current').innerHTML = current ? '<div class="current-ticket"><span class="eyebrow">EM ATENDIMENTO</span><strong class="current-ticket-number" data-testid="staff-current-code">' + esc(code(current)) + '</strong><span>' + (current.categoria === 'PRIORITARIA' ? 'Prioritário' : 'Convencional') + '</span><button type="button" class="button button-primary" data-finish="' + esc(current.id || current.senha_id) + '" data-testid="finalizar-senha"' + (state.staffBusy || state.staffUncertain ? ' disabled' : '') + '>' + icon('check') + ' Finalizar atendimento</button></div>' : '<div class="current-empty">' + icon('desk') + '<strong>Guichê disponível</strong><p>Chame a próxima senha para iniciar um atendimento.</p></div>';
  $('call-next').disabled = state.staffBusy || state.staffUncertain || Boolean(current) || !$('staff-guiche').value;
}
function refreshStaff() { return reconcile('staff', async () => {
  if (!state.staff) return;
  const session = state.staff;
  try {
    const base = '/api/v1/postos/' + session.posto_id;
    const [guiches, active] = await Promise.all([api(base + '/guiches', {token: session.token}), api(base + '/atendimentos', {token: session.token}), queue(session.posto_id)]);
    if (state.staff !== session) return;
    state.guiches = guiches.data.guiches; state.active = active.data.atendimentos; state.staffUncertain = false; renderStaff();
  } catch (error) { if (state.staff !== session) return; if (error.status === 401) { logoutStaff(); message('staff-login-error', 'Sua sessão expirou. Entre novamente.'); } else throw error; }
}); }
function logoutStaff() { disconnect('staff'); state.staff = null; state.guiches = []; state.active = []; state.staffUncertain = false; state.staffBusy = false; save(STORAGE.staff, null); renderStaff(); }
async function loginStaff(event) {
  event.preventDefault(); const button = event.submitter; busy(button, true); message('staff-login-error', '');
  try {
    const id = Number($('staff-posto').value); const usuario = $('staff-usuario').value.trim();
    const {data} = await api('/api/v1/auth/atendente', {method: 'POST', body: {usuario, senha: $('staff-senha').value, posto_id: id}});
    state.staff = {token: data.token, posto_id: id, usuario}; save(STORAGE.staff, state.staff); $('staff-senha').value = '';
    renderStaff(); connect('staff', data.token, refreshStaff); await refreshStaff();
  } catch (error) { if (!state.staff) message('staff-login-error', error.status === 401 ? 'Usuário ou senha inválidos. Confira as credenciais de demonstração.' : errorText(error)); else message('staff-error', errorText(error)); }
  finally { busy(button, false); }
}
async function staffAction(action, id) {
  if (!state.staff || state.staffBusy || state.staffUncertain) return;
  const session = state.staff; const guiche = $('staff-guiche').value;
  state.staffBusy = true; message('staff-error', ''); renderStaff();
  try {
    await api(action === 'call' ? '/api/v1/guiches/' + guiche + '/chamar' : '/api/v1/senhas/' + id + '/finalizar', {method: 'POST', token: session.token});
    if (state.staff !== session) return;
    await refreshStaff(); if (state.staff === session) toast(action === 'call' ? 'Próxima senha chamada no painel.' : 'Atendimento finalizado.');
  } catch (error) {
    if (state.staff !== session) return;
    message('staff-error', errorText(error));
    if (error.status === 401) logoutStaff();
    else if (!error.status || error.status >= 500) {
      state.staffUncertain = true;
      try { await refreshStaff(); message('staff-error', 'A resposta da operação se perdeu. O estado do posto foi consultado novamente; confira o atendimento abaixo.'); }
      catch { message('staff-error', 'A resposta da operação se perdeu e o estado ainda não pôde ser confirmado. Clique em Atualizar antes de chamar novamente.'); }
    }
  }
  finally { if (state.staff === session) { state.staffBusy = false; renderStaff(); } }
}

function renderPublic() {
  const id = Number($('public-posto').value); $('board-post-name').textContent = postoName(id);
  const active = state.calls.find(t => t.status === 'CHAMADA');
  $('public-call').innerHTML = active ? '<div class="board-call"><span class="eyebrow">É A SUA VEZ</span><strong class="board-ticket" data-testid="public-current-code">' + esc(code(active)) + '</strong><span class="board-guiche">Dirija-se ao ' + esc(deskName(active.guiche_id, active.guiche_nome)) + '</span><span class="badge">' + (active.categoria === 'PRIORITARIA' ? 'Prioritário' : 'Convencional') + '</span></div>' : '<div class="board-empty">' + icon('bell') + '<h2>Aguardando próxima chamada</h2><p>As senhas chamadas aparecerão aqui automaticamente.</p></div>';
  $('recent-calls').innerHTML = state.calls.length ? state.calls.map(t => '<div class="recent-call' + (t.status === 'FINALIZADA' ? ' board-finished' : '') + '"><strong class="recent-code">' + esc(code(t)) + '</strong><div class="recent-meta"><strong>' + esc(deskName(t.guiche_id, t.guiche_nome)) + '</strong><span>' + time(t.chamada_em) + '</span></div><span class="badge ' + (t.status === 'FINALIZADA' ? 'badge-muted' : 'badge-green') + '">' + (t.status === 'FINALIZADA' ? 'Concluído' : 'Chamado') + '</span></div>').join('') : '<div class="empty-state"><p>Nenhuma chamada registrada neste posto.</p></div>';
  $('board-updated').textContent = 'Atualizado às ' + time(new Date()); renderLabMetrics();
}
function openPublic(force = false) {
  publicForce = publicForce || force;
  return reconcile('public', async () => {
  const id = Number($('public-posto').value); if (!id) return;
  const force = publicForce; publicForce = false;
  const changed = state.publicPosto !== id;
  if (changed || force) { disconnect('public'); state.calls = []; state.publicPosto = id; renderPublic(); }
  try {
    const [{data}] = await Promise.all([api('/api/v1/postos/' + id + '/painel'), queue(id)]);
    if (Number($('public-posto').value) !== id) return;
    state.calls = data.chamadas; renderPublic();
    if (!streams.public || force) connect('public', data.token_painel, () => openPublic());
  } finally { /* Eventos concorrentes são reconciliados pelo agendador acima. */ }
  });
}
function renderLabMetrics() {
  const q = state.queues[Number($('public-posto').value)];
  $('lab-metrics').innerHTML = [['Respostas HTTP nesta sessão', state.requests], ['Nós observados nesta sessão', state.nodes.size || '—'], ['Aguardando no posto', q?.quantidade_aguardando ?? '—'], ['Canal de eventos', streams.public?.socket?.readyState === WebSocket.OPEN ? 'Conectado' : 'Desconectado']].map(([label, value]) => '<div class="metric-box"><span class="metric-label">' + label + '</span><strong class="metric-number">' + esc(value) + '</strong></div>').join('');
}
function renderTimeline() {
  $('event-timeline').innerHTML = state.events.slice(0, 14).map(event => '<div class="event-row"><span class="event-type">' + esc(event.tipo === 'HTTP' ? event.status : 'WS') + '</span><div class="event-info"><strong>' + esc(event.tipo === 'HTTP' ? event.metodo + ' ' + event.rota : event.evento + ' · ' + event.canal) + '</strong><span>' + esc(event.node || (event.tipo === 'HTTP' ? 'Nó não informado' : 'Evento recebido')) + (event.duracao_ms !== undefined ? ' · ' + event.duracao_ms + ' ms' : '') + '</span>' + (event.correlation_id ? '<button type="button" class="event-correlation" data-copy="' + esc(event.correlation_id) + '" title="Copiar correlation ID">' + esc(event.correlation_id) + '</button>' : '') + '</div><time class="event-time">' + time(event.em) + '</time></div>').join('') || '<div class="empty-state">As requisições e os eventos desta sessão aparecerão aqui.</div>';
}
async function verifyReplicas() {
  const button = $('verify-replicas'); busy(button, true); $('replicas-result').textContent = 'Observando 12 respostas reais do gateway…';
  const counts = {}; let successes = 0; let failures = 0; const start = performance.now();
  await Promise.all(Array.from({length: 12}, async () => { try { const result = await api('/health/ready'); const node = result.meta.node || result.data.node || 'não informado'; counts[node] = (counts[node] || 0) + 1; successes++; } catch { failures++; } }));
  state.lastReplicas = {em: new Date().toISOString(), respostas: successes, falhas: failures, nos: counts, duracao_ms: Math.round(performance.now() - start)};
  $('replicas-result').innerHTML = '<div class="tool-stat">' + Object.keys(counts).length + ' nós observados</div>' + Object.entries(counts).map(([node, count]) => '<div class="node-result"><code>' + esc(node) + '</code><span>' + count + ' respostas</span><progress max="12" value="' + count + '"></progress></div>').join('') + '<p class="tool-metadata">' + successes + '/12 respostas válidas · ' + failures + ' falhas · ' + state.lastReplicas.duracao_ms + ' ms no navegador.</p>' + (Object.keys(counts).length < 2 ? '<p>Somente um nó respondeu nesta amostra. Confira a escala dos serviços no Docker.</p>' : '');
  busy(button, false);
}
async function burst() {
  const button = $('run-burst'); busy(button, true); const total = Number($('burst-count').value); const id = Number($('public-posto').value); const start = performance.now();
  $('burst-result').textContent = 'Emitindo ' + total + ' senhas reais no posto selecionado…';
  const results = await Promise.all(Array.from({length: total}, async () => { try { const response = await api('/api/v1/postos/' + id + '/senhas', {method: 'POST', body: {categoria: 'NORMAL'}, headers: {'Idempotency-Key': 'demo_' + crypto.randomUUID()}, timeout: 30000, quiet: true}); return {id: response.data.senha_id, numero: response.data.numero, node: response.meta.node}; } catch (error) { return {erro: error.status || error.message}; } }));
  const ok = results.filter(r => r.id); const ids = new Set(ok.map(r => r.id)); const numbers = new Set(ok.map(r => r.numero)); const nodes = {};
  ok.forEach(r => { if (r.node) nodes[r.node] = (nodes[r.node] || 0) + 1; });
  state.lastBurst = {em: new Date().toISOString(), posto_id: id, solicitadas: total, emitidas: ok.length, falhas: total - ok.length, ids_unicos: ids.size, numeros_unicos: numbers.size, nos: nodes, duracao_ms: Math.round(performance.now() - start), erros: results.filter(r => r.erro)};
  $('burst-result').innerHTML = '<div class="tool-stat">' + ok.length + '/' + total + ' senhas emitidas</div><p>' + ids.size + ' IDs únicos · ' + numbers.size + ' números únicos · ' + (total - ok.length) + ' falhas</p><p class="tool-metadata">' + state.lastBurst.duracao_ms + ' ms no navegador · ' + Object.keys(nodes).length + ' nós observados. As senhas permanecem na fila.</p>';
  record({tipo: 'DEMONSTRAÇÃO', evento: 'RAJADA', posto_id: id, emitidas: ok.length});
  await openPublic().catch(() => {}); busy(button, false);
}
async function traceError() {
  const button = $('trace-error'); busy(button, true); const correlation = crypto.randomUUID();
  try { await api('/api/v1/postos/999999/fila', {headers: {'X-Correlation-ID': correlation}}); $('trace-result').textContent = 'A consulta retornou sucesso. Use um posto inexistente para observar o erro esperado.'; }
  catch (error) { $('trace-result').innerHTML = error.meta ? '<span class="badge badge-amber">HTTP ' + error.status + '</span><p>Correlation ID retornado:</p><button class="event-correlation" type="button" data-copy="' + esc(error.meta.correlation_id || correlation) + '">' + esc(error.meta.correlation_id || correlation) + '</button><p class="tool-metadata">Nó: ' + esc(error.meta.node || 'não informado') + '. Procure esse ID no Dozzle.</p>' : esc(errorText(error)); }
  finally { busy(button, false); }
}
function downloadEvidence() {
  const evidence = {sistema: 'SAC Bahia — evidências da sessão do navegador', gerado_em: new Date().toISOString(), observacao: 'Medições do navegador; identificação de correlação não representa spans distribuídos. Eventos são metadados sem credenciais.', replicas: state.lastReplicas, rajada: state.lastBurst, eventos: state.events};
  const url = URL.createObjectURL(new Blob([JSON.stringify(evidence, null, 2)], {type: 'application/json'})); const a = document.createElement('a'); a.href = url; a.download = 'sac-evidencias-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json'; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function switchTab(tab) {
  ['board', 'lab'].forEach(name => { $('presentation-' + name).hidden = name !== tab; $('tab-' + name).classList.toggle('active', name === tab); $('tab-' + name).setAttribute('aria-selected', String(name === tab)); $('tab-' + name).tabIndex = name === tab ? 0 : -1; });
  renderLabMetrics();
}
function switchView(view, updateHash = true) {
  if (!['cidadao', 'atendimento', 'apresentacao'].includes(view)) view = 'cidadao'; state.view = view;
  document.querySelectorAll('.view').forEach(el => { el.hidden = el.id !== 'view-' + view; });
  document.querySelectorAll('[data-view]').forEach(el => { el.classList.toggle('active', el.dataset.view === view); if (el.dataset.view === view) el.setAttribute('aria-current', 'page'); else el.removeAttribute('aria-current'); });
  if (updateHash && location.hash !== '#' + view) history.replaceState(null, '', '#' + view);
  if (view === 'apresentacao' && state.postos.length) openPublic().catch(error => toast(errorText(error), true));
}
async function boot() {
  if (booting) return; booting = true; $('connection-error').hidden = true;
  try {
    const [posts] = await Promise.all([api('/api/v1/postos'), api('/health/ready')]); state.postos = posts.data.postos;
    for (const id of ['citizen-posto', 'staff-posto', 'public-posto']) {
      const select = $(id); const previous = select.value;
      select.innerHTML = state.postos.map(p => '<option value="' + esc(p.id) + '">' + esc(p.nome) + ' · ' + esc(p.cidade) + '</option>').join(''); select.disabled = false;
      if (state.postos.some(p => String(p.id) === previous)) select.value = previous;
    }
    if (state.citizen && state.postos.some(p => Number(p.id) === Number(state.citizen.posto_id))) $('citizen-posto').value = String(state.citizen.posto_id);
    else if (state.issuance && state.postos.some(p => Number(p.id) === Number(state.issuance.posto_id))) {
      $('citizen-posto').value = String(state.issuance.posto_id);
      document.querySelectorAll('[name="categoria"]').forEach(el => { el.checked = el.value === state.issuance.categoria; });
      message('citizen-error', 'Há uma emissão sem confirmação nesta sessão. Clique em Retirar minha senha para recuperar o resultado com a mesma chave, sem duplicar.');
    }
    $('api-status').className = 'header-status is-connected'; $('api-status').innerHTML = '<span class="status-dot"></span><span>API disponível</span>';
    renderCitizen(); renderStaff(); await refreshCitizen();
    if (state.citizen) connect('citizen', state.citizen.token, refreshCitizen);
    if (state.staff) { await refreshStaff(); if (state.staff) connect('staff', state.staff.token, refreshStaff); }
    switchView(location.hash.slice(1) || ({'/atendente': 'atendimento', '/painel': 'apresentacao'}[location.pathname]) || 'cidadao', false);
  } catch (error) { $('connection-error').hidden = false; $('api-status').className = 'header-status is-offline'; $('api-status').innerHTML = '<span class="status-dot"></span><span>API indisponível</span>'; toast(errorText(error), true); }
  finally { booting = false; }
}

$('citizen-form').addEventListener('submit', issueTicket);
$('citizen-posto').addEventListener('change', () => { state.issuance = null; refreshCitizen().catch(error => message('citizen-error', errorText(error))); });
$('refresh-citizen').addEventListener('click', () => refreshCitizen().catch(error => toast(errorText(error), true)));
$('staff-form').addEventListener('submit', loginStaff);
$('staff-logout').addEventListener('click', logoutStaff);
$('staff-guiche').addEventListener('change', renderDesk);
$('refresh-staff').addEventListener('click', () => refreshStaff().catch(error => message('staff-error', errorText(error))));
$('call-next').addEventListener('click', () => staffAction('call'));
$('staff-workspace').addEventListener('click', event => { const button = event.target.closest('[data-finish]'); if (button) staffAction('finish', button.dataset.finish); });
$('public-posto').addEventListener('change', () => openPublic(true).catch(error => toast(errorText(error), true)));
$('refresh-public').addEventListener('click', () => openPublic().catch(error => toast(errorText(error), true)));
$('verify-replicas').addEventListener('click', verifyReplicas);
$('run-burst').addEventListener('click', burst);
$('trace-error').addEventListener('click', traceError);
$('download-evidence').addEventListener('click', downloadEvidence);
$('retry-connection').addEventListener('click', boot);
$('fullscreen').addEventListener('click', async () => { try { if (document.fullscreenElement) await document.exitFullscreen(); else await document.documentElement.requestFullscreen(); } catch { toast('Use o modo de tela cheia do navegador para projetar o painel.'); } });
document.querySelectorAll('[data-view]').forEach(el => el.addEventListener('click', () => switchView(el.dataset.view)));
document.querySelectorAll('[data-tab]').forEach(el => {
  el.addEventListener('click', () => switchTab(el.dataset.tab));
  el.addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault(); const tab = event.key === 'Home' ? 'board' : event.key === 'End' ? 'lab' : el.dataset.tab === 'board' ? 'lab' : 'board';
    switchTab(tab); $('tab-' + tab).focus();
  });
});
document.addEventListener('click', async event => { const button = event.target.closest('[data-copy]'); if (!button) return; try { await navigator.clipboard.writeText(button.dataset.copy); toast('Correlation ID copiado.'); } catch { toast('Selecione e copie o ID exibido.'); } });
window.addEventListener('hashchange', () => switchView(location.hash.slice(1), false));
window.addEventListener('online', () => { boot(); });
document.addEventListener('visibilitychange', () => { if (document.hidden || !state.postos.length) return; refreshCitizen().catch(() => {}); if (state.staff) refreshStaff().catch(() => {}); if (state.view === 'apresentacao') openPublic().catch(() => {}); });
liveStatus('citizen', 'idle'); switchTab('board'); renderTimeline(); boot();

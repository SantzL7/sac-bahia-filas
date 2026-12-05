/* Browser QA for the real SAC web frontend.
 * Default invocation prints the plan and performs NO requests.
 * Run only after the system owner authorizes an isolated QA window:
 *   node scripts/frontend_e2e.cjs --run [--burst]
 *   node scripts/frontend_e2e.cjs --run --lab-only  (404 + JSON export only)
 * --burst deliberately emits 50 simulated tickets as the LAST scenario.
 * Screenshots and reports go outside the repository, to ../frontend_qa.
 * No database cleanup, fixture server, backend restart, or container mutation.
 * Uses the installed playwright package. SAC_PLAYWRIGHT_MODULE and
 * SAC_BROWSER_CHANNEL can point to an external runtime / browser.
 */
/* global document, getComputedStyle, innerWidth, location, sessionStorage, __dirname, process, console, URL */
'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const assert = require('node:assert/strict');

const PROJECT = path.resolve(__dirname, '..');
const OUTPUT = process.env.SAC_QA_OUTPUT ? path.resolve(process.env.SAC_QA_OUTPUT) : path.resolve(PROJECT, '..', 'frontend_qa');
const BASE_URL = process.env.SAC_URL || 'https://localhost:8443';
const POSTO = '2';
const GUICHE = '2';
const FLAGS = new Set(process.argv.slice(2));
const PLAN = [
  'Login incorreto mostra erro de credenciais e permite nova tentativa.',
  'Atendente do posto 2 seleciona o guichê real ID 2, com senha mascarada.',
  'Cidadão em contexto isolado emite uma PRIORITARIA no posto 2, com proteção contra duplo clique.',
  'A mesma Idempotency-Key reexecutada devolve a mesma senha, sem nova emissão.',
  'WebSocket usa WSS sem credenciais na URL. Não há polling periódico da senha.',
  'Atendente chama e finaliza pelo frontend, até a senha alvo; cidadão e painel recebem a chamada.',
  'Finalização chega ao cidadão. Recarregar preserva a própria senha e o estado final.',
  'JWT do cidadão não autoriza chamar no guichê. Fila vazia retorna 409, se o posto estiver vazio.',
  'Viewport móvel de 375 px mantém as três visões utilizáveis, sem overflow horizontal.',
  'Nomes acessíveis, foco de teclado e diálogos presentes são conferidos.',
  'Bancada verifica duas réplicas por IDs observados nas respostas reais.',
  'Bancada gera 404 com Correlation ID real e exporta JSON sem credenciais.',
  'Opcional --burst: botão manual emite 50 senhas simuladas somente ao final.'
];

const ids = {
  citizenNav: 'nav-cidadao', staffNav: 'nav-atendimento', presentationNav: 'nav-apresentacao',
  citizenPosto: 'citizen-posto', category: 'citizen-categoria', emit: 'emitir-senha',
  ticketCode: 'ticket-code', ticketStatus: 'ticket-status', ticketPosition: 'ticket-position', citizenWs: 'citizen-ws-status',
  staffUser: 'staff-usuario', staffPassword: 'staff-senha', staffPosto: 'staff-posto', login: 'staff-login',
  staffGuiche: 'staff-guiche', call: 'chamar-proxima', finish: 'finalizar-senha', currentCode: 'staff-current-code', staffError: 'staff-error',
  publicPosto: 'public-posto', publicCode: 'public-current-code', publicWs: 'public-ws-status',
  labTab: 'presentation-tab-lab', replicas: 'demo-verify-replicas', replicasResult: 'demo-replicas-result',
  burst: 'demo-burst', burstResult: 'demo-burst-result'
};

async function main() {
  if (!FLAGS.has('--run')) {
    console.log(JSON.stringify({mode: 'plan-only', requests: 0, scenarios: PLAN, required_testids: ids}, null, 2));
    return;
  }
  const base = new URL(BASE_URL);
  assert(['localhost', '127.0.0.1', '[::1]'].includes(base.hostname), 'A QA com credenciais locais deve usar somente localhost.');
  assert.equal(base.protocol, 'https:', 'O frontend real deve ser acessado por HTTPS.');
  const {chromium} = require(process.env.SAC_PLAYWRIGHT_MODULE || 'playwright');
  const secretValues = new Set();
  const env = {};
  for (const line of (await fs.readFile(path.join(PROJECT, '.env'), 'utf8')).split(/\r?\n/)) {
    const equal = line.indexOf('=');
    if (equal < 0 || line.trimStart().startsWith('#')) continue;
    const key = line.slice(0, equal).trim();
    const value = line.slice(equal + 1);
    env[key] = value;
    if (value.length >= 12 && /PASSWORD|SECRET|TOKEN|ACCESS_KEY/.test(key)) secretValues.add(value);
  }
  assert(env.STAFF_PASSWORD, 'STAFF_PASSWORD local não encontrada.');
  const redact = text => {
    let result = String(text).replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[JWT oculto]');
    for (const value of secretValues) result = result.split(value).join('[credencial oculta]');
    return result;
  };
  await fs.mkdir(OUTPUT, {recursive: true});
  const report = {started_at: new Date().toISOString(), base_url: BASE_URL, posto_id: Number(POSTO), guiche_id: Number(GUICHE),
    mode: 'real-browser-against-running-system', burst_requested: FLAGS.has('--burst'), scenarios: [], screenshots: [],
    observed_replica_ids: [], websocket_events: [], page_errors: [], console_errors: []};
  const reportName = FLAGS.has('--lab-only') ? 'report-lab.json' : 'report.json';
  const saveReport = () => fs.writeFile(path.join(OUTPUT, reportName), JSON.stringify(report, null, 2), 'utf8');
  const observedNodes = new Set();
  const burstResponses = [];
  const pendingObservations = [];
  let expectedDialog = false;
  let currentScenario = '';
  let browser;
  const contexts = [];
  const pages = new Map();
  const loc = (page, id) => page.getByTestId(ids[id] || id);
  const waitStatus = async (page, expected) => {
    await loc(page, 'ticketStatus').filter({hasText: new RegExp(expected, 'i')}).waitFor({state: 'visible', timeout: 15000});
  };
  const waitConnected = async (page, id) => {
    await page.waitForFunction(testid => {
      const el = document.querySelector(`[data-testid="${testid}"]`);
      if (!el) return false;
      return el.dataset.state === 'connected' || /^(conectad[oa]|ao vivo|online|em tempo real)$/i.test(el.textContent.trim());
    }, ids[id], {timeout: 15000});
  };
  const waitResponse = (page, route, method = 'POST') => page.waitForResponse(response =>
    new URL(response.url()).pathname === route && response.request().method() === method, {timeout: 15000});
  const parseResponse = async response => {
    const body = await response.json();
    if (body.token) secretValues.add(body.token);
    return body;
  };
  const noVisibleSecrets = async page => {
    const body = await page.locator('body').innerText();
    assert(!/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/.test(body), 'A página expôs um JWT no texto visível.');
    for (const secret of secretValues) assert(!body.includes(secret), 'A página expôs uma credencial no texto visível.');
  };
  const screenshot = async (page, stem) => {
    await noVisibleSecrets(page);
    const output = path.join(OUTPUT, `${stem}.png`);
    await page.screenshot({path: output, fullPage: false});
    report.screenshots.push({scenario: currentScenario, file: output, captured_at: new Date().toISOString(), viewport: page.viewportSize()});
  };
  const scenario = async (name, task) => {
    currentScenario = name;
    const started = Date.now();
    const item = {name, status: 'running'};
    report.scenarios.push(item);
    try {
      const details = await task();
      assert.equal(report.page_errors.length, 0, 'O frontend gerou uma exceção JavaScript não tratada.');
      Object.assign(item, {status: details?.skipped ? 'skipped' : 'passed', ...details});
      console.log(`${details?.skipped ? 'SKIP' : 'PASS'} ${name}`);
    } catch (error) {
      item.status = 'failed'; item.error = redact(error.stack || error.message);
      for (const [label, page] of pages) {
        if (!page.isClosed()) {
          try {await screenshot(page, `failure-${label}`);} catch (captureError) {item.screenshot_error = redact(captureError.message);}
        }
      }
      throw error;
    } finally {
      item.duration_ms = Date.now() - started;
      await saveReport();
    }
  };
  const newPage = async (label, options = {}) => {
    const {sessionSeed, ...contextOptions} = options;
    const context = await browser.newContext({ignoreHTTPSErrors: true, viewport: {width: 1440, height: 1000}, ...contextOptions});
    contexts.push(context);
    if (sessionSeed) {
      await context.addInitScript(({origin, entries}) => {
        if (location.origin === origin) for (const [key, value] of entries) sessionStorage.setItem(key, value);
      }, {origin: base.origin, entries: sessionSeed});
    }
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    pages.set(label, page);
    page.on('pageerror', error => report.page_errors.push({page: label, error: redact(error.message)}));
    page.on('console', message => {
      if (message.type() === 'error') report.console_errors.push({page: label, error: redact(message.text())});
    });
    page.on('dialog', async dialog => {
      if (expectedDialog && dialog.type() === 'confirm' && /50|cinquenta|carga|rajada/i.test(dialog.message())) await dialog.accept();
      else await dialog.dismiss();
    });
    page.on('response', response => {
      const pathname = new URL(response.url()).pathname;
      if (label === 'public' && currentScenario === 'technical_lab_observes_actual_replicas' && pathname === '/health/ready' && response.ok()) {
        pendingObservations.push(response.json().then(body => {if (typeof body.node === 'string') observedNodes.add(body.node);}).catch(() => {}));
      }
      if (label === 'public' && currentScenario === 'manual_50_ticket_burst_last' && /\/api\/v1\/postos\/\d+\/senhas$/.test(pathname) && response.request().method() === 'POST') {
        pendingObservations.push(response.json().then(body => {
          if (body.token) secretValues.add(body.token);
          burstResponses.push({status: response.status(), id: body.senha_id, numero: body.numero});
        }).catch(() => {}));
      }
    });
    page.on('websocket', socket => {
      const url = new URL(socket.url());
      if (url.pathname !== '/ws') return;
      if (url.protocol !== 'wss:' || /token|bearer/i.test(url.search)) {
        report.page_errors.push({page: label, error: 'WebSocket sem TLS ou com credenciais na URL.'});
      }
      socket.on('framereceived', frame => {
        try {
          const body = JSON.parse(String(frame.payload));
          if (body.tipo) report.websocket_events.push({page: label, tipo: body.tipo, evento: body.evento,
            posto_id: body.posto_id, node: body.node, correlation_id: body.correlation_id});
        } catch { /* Frames não JSON não fazem parte do contrato de eventos. */ }
      });
    });
    await page.goto(BASE_URL, {waitUntil: 'domcontentloaded'});
    return {context, page};
  };
  const traceAndExport = async page => {
    const failedResponse = waitResponse(page, '/api/v1/postos/999999/fila', 'GET');
    await page.getByRole('button', {name: /Gerar erro 404 rastreável/i}).click();
    const response = await failedResponse;
    assert.equal(response.status(), 404);
    const correlation = response.headers()['x-correlation-id'];
    assert(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(correlation), '404 sem Correlation ID real válido.');
    await page.locator('#trace-result').filter({hasText: correlation}).waitFor();
    const downloaded = page.waitForEvent('download');
    await page.getByRole('button', {name: /Baixar registro/i}).click();
    const download = await downloaded;
    const stream = await download.createReadStream();
    assert(stream, 'Download do registro não produziu um arquivo.');
    let content = '';
    for await (const chunk of stream) content += chunk.toString('utf8');
    assert(!/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/.test(content), 'O JSON exportado contém JWT.');
    for (const value of secretValues) assert(!content.includes(value), 'O JSON exportado contém credencial local.');
    const exported = JSON.parse(content);
    const inspectKeys = value => {
      if (!value || typeof value !== 'object') return;
      for (const [key, item] of Object.entries(value)) {
        assert(!/^(authorization|password|token|token_painel|jwt_secret|staff_password)$/i.test(key), 'O JSON exportado contém campo de credencial.');
        inspectKeys(item);
      }
    };
    inspectKeys(exported);
    assert(content.includes(correlation), 'O JSON exportado não preserva o rastreio desta sessão.');
    const exportedFile = path.join(OUTPUT, 'sessao_exportada.json');
    await fs.writeFile(exportedFile, content, 'utf8'); // Persist only AFTER the credential checks.
    await page.getByRole('button', {name: /Gerar erro 404 rastreável/i}).scrollIntoViewIfNeeded();
    await screenshot(page, 'desktop-bancada-tracing-404');
    return {http_status: 404, correlation_id: correlation, exported_file: exportedFile, export_has_credentials: false};
  };
  try {
    const channel = process.env.SAC_BROWSER_CHANNEL || 'chromium';
    browser = await chromium.launch({headless: true, ...(channel === 'chromium' ? {} : {channel})});
    if (FLAGS.has('--lab-only')) {
      const lab = await newPage('public');
      await loc(lab.page, 'presentationNav').click();
      await loc(lab.page, 'publicPosto').selectOption(POSTO);
      await waitConnected(lab.page, 'publicWs');
      await loc(lab.page, 'labTab').click();
      await scenario('technical_lab_trace_and_download_export', () => traceAndExport(lab.page));
      report.finished_at = new Date().toISOString();
      report.summary = {passed: 1, skipped: 0, failed: 0};
      await saveReport();
      console.log(JSON.stringify({output: OUTPUT, report: reportName, ...report.summary}));
      return;
    }
    const staff = await newPage('staff');
    const citizen = await newPage('citizen');
    const display = await newPage('public');
    let emitted;
    let emissionKey;
    let emissionRequests = 0;
    let ticketCode;
    citizen.page.on('request', request => {
      if (new URL(request.url()).pathname === `/api/v1/postos/${POSTO}/senhas` && request.method() === 'POST') {
        emissionRequests += 1; emissionKey = request.headers()['idempotency-key'];
      }
    });

    await scenario('login_error_and_staff_scope', async () => {
      await loc(staff.page, 'staffNav').click();
      await loc(staff.page, 'staffPosto').selectOption(POSTO);
      await loc(staff.page, 'staffUser').fill(env.STAFF_USERNAME || 'atendente');
      assert.equal(await loc(staff.page, 'staffPassword').getAttribute('type'), 'password', 'Senha do atendente não está mascarada.');
      await loc(staff.page, 'staffPassword').fill('senha-incorreta-qa');
      let response = waitResponse(staff.page, '/api/v1/auth/atendente');
      await loc(staff.page, 'login').click();
      assert.equal((await response).status(), 401);
      await staff.page.getByRole('alert').filter({hasText: /credencia|senha|autentic|inválid/i}).waitFor();
      await loc(staff.page, 'staffPassword').fill(env.STAFF_PASSWORD);
      response = waitResponse(staff.page, '/api/v1/auth/atendente');
      await loc(staff.page, 'login').click();
      assert.equal((await response).status(), 200);
      await parseResponse(await response);
      await loc(staff.page, 'staffGuiche').selectOption(GUICHE);
      const options = await loc(staff.page, 'staffGuiche').locator('option').evaluateAll(items => items.map(item => item.value));
      assert(!options.includes('1'), 'Atendente do posto 2 visualiza guichê do posto 1.');
      // Only close an already active attendance shown for this selected desk.
      if (await loc(staff.page, 'finish').count() > 0 && await loc(staff.page, 'finish').isEnabled()) {
        const finished = staff.page.waitForResponse(r => /\/api\/v1\/senhas\/[^/]+\/finalizar$/.test(new URL(r.url()).pathname) && r.request().method() === 'POST');
        await loc(staff.page, 'finish').click(); assert.equal((await finished).status(), 200);
      }
      await screenshot(staff.page, 'desktop-atendimento');
    });

    await scenario('public_display_connects', async () => {
      await loc(display.page, 'presentationNav').click();
      await loc(display.page, 'publicPosto').selectOption(POSTO);
      await waitConnected(display.page, 'publicWs');
    });

    await scenario('issue_prioritaria_double_click_and_idempotent_replay', async () => {
      await loc(citizen.page, 'citizenNav').click();
      await loc(citizen.page, 'citizenPosto').selectOption(POSTO);
      await loc(citizen.page, 'category').getByRole('radio', {name: /Prioritário/i}).check();
      const response = waitResponse(citizen.page, `/api/v1/postos/${POSTO}/senhas`);
      await loc(citizen.page, 'emit').dblclick({delay: 60});
      const issued = await response; assert.equal(issued.status(), 201);
      emitted = await parseResponse(issued);
      assert.equal(emitted.categoria, 'PRIORITARIA');
      await waitStatus(citizen.page, 'AGUARDANDO');
      await waitConnected(citizen.page, 'citizenWs');
      ticketCode = (await loc(citizen.page, 'ticketCode').innerText()).trim();
      assert(new RegExp(`P0*${emitted.numero}\\b`).test(ticketCode), 'Código da senha não corresponde à emissão real.');
      assert.equal(emissionRequests, 1, 'O duplo clique disparou mais de uma emissão.');
      assert(/^[A-Za-z0-9_-]{8,128}$/.test(emissionKey), 'Idempotency-Key ausente/inválida.');
      const replay = await citizen.context.request.post(`${BASE_URL}/api/v1/postos/${POSTO}/senhas`, {
        headers: {'Idempotency-Key': emissionKey}, data: {categoria: 'PRIORITARIA'}});
      assert.equal(replay.status(), 200);
      assert.equal((await parseResponse(replay)).senha_id, emitted.senha_id);
      await screenshot(citizen.page, 'desktop-cidadao-aguardando');
      return {ticket_id: emitted.senha_id, ticket_number: emitted.numero, code: ticketCode, emission_requests: emissionRequests};
    });

    await scenario('event_driven_no_periodic_ticket_polling', async () => {
      let calls = 0;
      const observe = request => {if (new URL(request.url()).pathname === `/api/v1/senhas/${emitted.senha_id}` && request.method() === 'GET') calls += 1;};
      citizen.page.on('request', observe);
      await citizen.page.waitForTimeout(1000); // Allow the one-time subscription/reconciliation to settle.
      calls = 0;
      await citizen.page.waitForTimeout(1600); // Measured idle observation, without any business mutation.
      citizen.page.off('request', observe);
      assert.equal(calls, 0, 'A página consulta a senha periodicamente mesmo sem eventos.');
      return {idle_window_ms: 1600, periodic_ticket_gets: calls};
    });

    await scenario('call_and_finalize_with_live_citizen_and_public_display', async () => {
      let reached = false; let calls = 0;
      for (; calls < 20; calls += 1) {
        const response = waitResponse(staff.page, `/api/v1/guiches/${GUICHE}/chamar`);
        await loc(staff.page, 'call').click();
        const result = await response; assert.equal(result.status(), 200);
        const called = await parseResponse(result);
        if (called.id === emitted.senha_id) {reached = true; break;}
        const finished = waitResponse(staff.page, `/api/v1/senhas/${called.id}/finalizar`);
        await loc(staff.page, 'finish').click(); assert.equal((await finished).status(), 200);
      }
      assert(reached, 'A senha alvo não foi chamada em até 20 atendimentos. A fila não será limpa pelo teste.');
      await loc(staff.page, 'currentCode').filter({hasText: ticketCode}).waitFor();
      assert(await loc(staff.page, 'call').isDisabled(), 'O frontend permite chamar outra senha antes de finalizar o atendimento atual.');
      await waitStatus(citizen.page, 'CHAMADA');
      await loc(display.page, 'publicCode').filter({hasText: ticketCode}).waitFor({timeout: 15000});
      assert(report.websocket_events.some(event => event.page === 'citizen' && event.evento === 'SENHA_CHAMADA'), 'A chamada não chegou pelo WebSocket do cidadão.');
      await screenshot(citizen.page, 'desktop-cidadao-chamada');
      await screenshot(display.page, 'desktop-painel-publico');
      const response = waitResponse(staff.page, `/api/v1/senhas/${emitted.senha_id}/finalizar`);
      await loc(staff.page, 'finish').click(); assert.equal((await response).status(), 200);
      await waitStatus(citizen.page, 'FINALIZADA');
      assert(report.websocket_events.some(event => event.page === 'citizen' && event.evento === 'SENHA_FINALIZADA'), 'A finalização não chegou pelo WebSocket do cidadão.');
      await screenshot(citizen.page, 'desktop-cidadao-finalizada');
      return {calls_before_target: calls};
    });

    await scenario('reload_preserves_own_ticket_and_authorization', async () => {
      await citizen.page.reload({waitUntil: 'domcontentloaded'});
      await loc(citizen.page, 'citizenNav').click();
      await waitStatus(citizen.page, 'FINALIZADA');
      assert.equal((await loc(citizen.page, 'ticketCode').innerText()).trim(), ticketCode);
      assert.equal(emissionRequests, 1, 'Recarregar emitiu outra senha.');
      const forbidden = await citizen.context.request.post(`${BASE_URL}/api/v1/guiches/${GUICHE}/chamar`, {headers: {Authorization: `Bearer ${emitted.token}`}});
      assert.equal(forbidden.status(), 403, 'JWT do cidadão ganhou permissão de atendente.');
    });

    await scenario('empty_queue_409_is_handled', async () => {
      const queue = await staff.context.request.get(`${BASE_URL}/api/v1/postos/${POSTO}/fila`);
      const body = await queue.json();
      if (body.quantidade_aguardando !== 0) return {skipped: true, reason: 'A fila ainda contém dados simulados. O teste não apaga nem drena a fila para forçar um 409.'};
      const response = waitResponse(staff.page, `/api/v1/guiches/${GUICHE}/chamar`);
      await loc(staff.page, 'call').click(); assert.equal((await response).status(), 409);
      await staff.page.getByRole('alert').filter({hasText: /fila.*vazia|nenhuma.*senha/i}).waitFor();
    });

    await scenario('mobile_views_and_basic_accessibility', async () => {
      const state = await citizen.context.storageState(); // Kept only in process memory, never saved to a file.
      const sessionSeed = await citizen.page.evaluate(() => Object.entries(sessionStorage));
      const mobile = await newPage('mobile', {storageState: state, sessionSeed, viewport: {width: 375, height: 812}, isMobile: true, hasTouch: true});
      for (const [view, nav] of [['cidadao', 'citizenNav'], ['atendimento', 'staffNav'], ['apresentacao', 'presentationNav']]) {
        await loc(mobile.page, nav).click();
        if (view === 'cidadao') {
          await waitStatus(mobile.page, 'FINALIZADA');
          assert.equal((await loc(mobile.page, 'ticketCode').innerText()).trim(), ticketCode);
          await loc(mobile.page, 'ticketCode').scrollIntoViewIfNeeded();
        }
        if (view === 'atendimento') {
          await loc(mobile.page, 'staffPosto').selectOption(POSTO);
          await loc(mobile.page, 'staffUser').fill(env.STAFF_USERNAME || 'atendente');
          assert.equal(await loc(mobile.page, 'staffPassword').getAttribute('type'), 'password');
          await loc(mobile.page, 'staffPassword').fill(env.STAFF_PASSWORD);
          const loggedIn = waitResponse(mobile.page, '/api/v1/auth/atendente');
          await loc(mobile.page, 'login').click(); assert.equal((await loggedIn).status(), 200);
          await parseResponse(await loggedIn);
          await loc(mobile.page, 'staffGuiche').selectOption(GUICHE);
        }
        if (view === 'apresentacao') {
          await loc(mobile.page, 'publicPosto').selectOption(POSTO);
          await waitConnected(mobile.page, 'publicWs');
        }
        const geometry = await mobile.page.evaluate(() => ({width: innerWidth, document: document.documentElement.scrollWidth, body: document.body.scrollWidth}));
        assert(geometry.document <= geometry.width + 2 && geometry.body <= geometry.width + 2, `Overflow horizontal na visão móvel ${view}.`);
        const unnamed = await mobile.page.getByRole('button').evaluateAll(buttons => buttons.filter(button => {
          const style = getComputedStyle(button); if (style.display === 'none' || style.visibility === 'hidden' || !button.getClientRects().length) return false;
          return !(button.textContent.trim() || button.getAttribute('aria-label') || button.getAttribute('aria-labelledby') || button.getAttribute('title'));
        }).length);
        assert.equal(unnamed, 0, `Há botões sem nome acessível na visão ${view}.`);
        const dialogs = mobile.page.locator('[role="dialog"]:visible, dialog[open]');
        for (let i = 0; i < await dialogs.count(); i += 1) {
          assert(await dialogs.nth(i).getAttribute('aria-label') || await dialogs.nth(i).getAttribute('aria-labelledby'), 'Diálogo sem nome acessível.');
        }
        await screenshot(mobile.page, `mobile-${view}`);
      }
      await mobile.page.keyboard.press('Tab');
      assert(await mobile.page.evaluate(() => document.activeElement && document.activeElement !== document.body), 'A navegação por teclado não produziu foco.');
      return {viewport: {width: 375, height: 812}, horizontal_overflow: false};
    });

    await scenario('technical_lab_observes_actual_replicas', async () => {
      await loc(display.page, 'labTab').click();
      await loc(display.page, 'replicas').click();
      await display.page.locator('[data-testid="demo-verify-replicas"]:not([disabled])').waitFor({timeout: 20000});
      await loc(display.page, 'replicasResult').filter({hasText: /2|duas/i}).waitFor({timeout: 20000});
      await Promise.allSettled(pendingObservations);
      assert(observedNodes.size >= 2, 'A bancada não observou pelo menos duas réplicas reais em /health/ready.');
      const visible = await loc(display.page, 'replicasResult').innerText();
      for (const node of observedNodes) assert(visible.includes(node), 'O ID de réplica observado não aparece no resultado da bancada.');
      report.observed_replica_ids = [...observedNodes];
      await screenshot(display.page, 'desktop-bancada-tecnica');
    });

    await scenario('technical_lab_trace_and_download_export', () => traceAndExport(display.page));

    if (FLAGS.has('--burst')) {
      await scenario('manual_50_ticket_burst_last', async () => {
        expectedDialog = true;
        const before = report.websocket_events.length;
        await loc(display.page, 'burst').click();
        await loc(display.page, 'burstResult').filter({hasText: /50/}).waitFor({timeout: 45000});
        await display.page.locator('[data-testid="demo-burst"]:not([disabled])').waitFor({timeout: 45000});
        await Promise.allSettled(pendingObservations);
        expectedDialog = false;
        const result = await loc(display.page, 'burstResult').innerText();
        assert(!/\bFAIL\b|falhou|erro[s]?:\s*[1-9]/i.test(result), 'A bancada registrou falha na rajada.');
        assert.equal(burstResponses.length, 50, 'A bancada não recebeu exatamente 50 respostas de emissão.');
        assert(burstResponses.every(item => item.status === 201), 'Alguma emissão da rajada não retornou 201.');
        assert.equal(new Set(burstResponses.map(item => item.id)).size, 50, 'A rajada retornou IDs duplicados.');
        assert.equal(new Set(burstResponses.map(item => item.numero)).size, 50, 'A rajada retornou números duplicados.');
        await screenshot(display.page, 'desktop-bancada-rajada-50');
        return {visible_result: redact(result), emissions_observed: burstResponses.length, unique_ids: 50, unique_numbers: 50,
          websocket_events_during_burst: report.websocket_events.length - before};
      });
    }
    report.finished_at = new Date().toISOString();
    report.summary = {passed: report.scenarios.filter(item => item.status === 'passed').length,
      skipped: report.scenarios.filter(item => item.status === 'skipped').length, failed: 0};
    await saveReport();
    console.log(JSON.stringify({output: OUTPUT, ...report.summary}));
  } catch (error) {
    report.finished_at = new Date().toISOString();
    report.error = redact(error.stack || error.message);
    await saveReport();
    throw new Error(redact(error.message));
  } finally {
    await Promise.allSettled(contexts.map(context => context.close()));
    if (browser) await browser.close();
  }
}

main().catch(error => {console.error(error.message); process.exitCode = 1;});

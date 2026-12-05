/* Real browser recovery checks. No request is made without --run.
 * Network faults affect only these isolated browser contexts. The upstream
 * response is fetched from the real API before being aborted or delayed.
 * No fixture response, database cleanup, or container mutation is used.
 *   node scripts/frontend_recovery_e2e.cjs --run
 * Optional: SAC_PLAYWRIGHT_MODULE, SAC_BROWSER_CHANNEL, SAC_URL, SAC_QA_OUTPUT.
 */
/* global document, __dirname, process, console, URL, setTimeout, clearTimeout, setInterval, clearInterval */
'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');

const PROJECT = path.resolve(__dirname, '..');
const OUTPUT = process.env.SAC_QA_OUTPUT ? path.resolve(process.env.SAC_QA_OUTPUT) : path.resolve(PROJECT, '..', 'frontend_qa', 'recovery');
const BASE = process.env.SAC_URL || 'https://localhost:8443';
const POSTO = '2';
const GUICHE = '2';
const deferred = () => {let resolve, reject; const promise = new Promise((yes, no) => {resolve = yes; reject = no;}); return {promise, resolve, reject};};
const timeout = async (promise, milliseconds, label) => {
  let timer;
  try {return await Promise.race([promise, new Promise((_, reject) => {timer = setTimeout(() => reject(new Error(label)), milliseconds);})]);}
  finally {clearTimeout(timer);}
};

async function main() {
  if (!process.argv.includes('--run')) {
    console.log(JSON.stringify({mode: 'plan-only', requests: 0, scenarios: [
      'Perder a resposta de emissão após o commit real, recarregar e recuperar a mesma senha com a mesma Idempotency-Key.',
      'Atrasar uma leitura real AGUARDANDO e receber SENHA_CHAMADA por WSS durante a leitura; o painel deve reconciliar para CHAMADA.',
      'Perder a resposta de chamar após o commit real; o atendente deve recuperar a senha ativa e bloquear uma segunda chamada.',
      'Finalizar somente a senha criada por esta execução e verificar FINALIZADA no cidadão.'
    ]}, null, 2));
    return;
  }
  const base = new URL(BASE);
  assert(base.protocol === 'https:' && ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname), 'Use somente o sistema HTTPS local nesta QA.');
  const {chromium} = require(process.env.SAC_PLAYWRIGHT_MODULE || 'playwright');
  const secrets = new Set();
  const env = {};
  for (const line of (await fs.readFile(path.join(PROJECT, '.env'), 'utf8')).split(/\r?\n/)) {
    const split = line.indexOf('='); if (split < 0 || line.trimStart().startsWith('#')) continue;
    const key = line.slice(0, split).trim(), value = line.slice(split + 1); env[key] = value;
    if (value.length >= 12 && /PASSWORD|SECRET|TOKEN|ACCESS_KEY/.test(key)) secrets.add(value);
  }
  assert(env.STAFF_PASSWORD, 'Credencial local do atendente não encontrada.');
  const safe = text => {
    let result = String(text).replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[JWT oculto]');
    for (const value of secrets) result = result.split(value).join('[credencial oculta]');
    return result;
  };
  const remember = body => {if (body?.token) secrets.add(body.token); return body;};
  await fs.mkdir(OUTPUT, {recursive: true});
  const report = {started_at: new Date().toISOString(), base_url: BASE, mode: 'real-upstream-network-faults',
    posto_id: Number(POSTO), guiche_id: Number(GUICHE), scenarios: [], screenshots: [], events: [], page_errors: []};
  const persist = () => fs.writeFile(path.join(OUTPUT, 'report-recovery.json'), JSON.stringify(report, null, 2), 'utf8');
  const pages = new Map();
  const contexts = [];
  const eventListeners = new Set();
  const releaseRead = deferred();
  let browser;
  let created;
  let code;
  let firstKey;
  let readCount = 0;
  let callCount = 0;
  const tid = (page, value) => page.getByTestId(value);
  const status = (page, value) => tid(page, 'ticket-status').filter({hasText: value}).waitFor({timeout: 15000});
  const connected = (page, value) => page.waitForFunction(testid => document.querySelector(`[data-testid="${testid}"]`)?.dataset.state === 'connected', value, {timeout: 15000});
  const response = (page, pathname, method = 'POST') => page.waitForResponse(r => new URL(r.url()).pathname === pathname && r.request().method() === method, {timeout: 15000});
  const capture = async (page, name) => {
    const text = await page.locator('body').innerText();
    assert(!/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/.test(text), 'JWT visível na página.');
    for (const value of secrets) assert(!text.includes(value), 'Credencial visível na página.');
    const file = path.join(OUTPUT, name + '.png');
    await page.screenshot({path: file, fullPage: false}); report.screenshots.push(file);
  };
  const step = async (name, action) => {
    const item = {name, status: 'running'}; report.scenarios.push(item); const start = Date.now();
    try {Object.assign(item, await action(), {status: 'passed'}); assert.equal(report.page_errors.length, 0, 'Exceção JavaScript não tratada no frontend.'); console.log('PASS ' + name);}
    catch (error) {item.status = 'failed'; item.error = safe(error.stack || error.message); throw error;}
    finally {item.duration_ms = Date.now() - start; await persist();}
  };
  const open = async name => {
    const context = await browser.newContext({ignoreHTTPSErrors: true, viewport: {width: 1440, height: 1000}}); contexts.push(context);
    const page = await context.newPage(); page.setDefaultTimeout(8000); pages.set(name, page);
    page.on('pageerror', error => report.page_errors.push({page: name, message: safe(error.message)}));
    page.on('websocket', socket => socket.on('framereceived', frame => {
      try {const event = JSON.parse(String(frame.payload)); if (event.tipo) {report.events.push({page: name, tipo: event.tipo, evento: event.evento, correlation_id: event.correlation_id}); for (const listener of eventListeners) listener(event, name);}}
      catch { /* Only application JSON events are used for this assertion. */ }
    }));
    await page.goto(BASE, {waitUntil: 'domcontentloaded'});
    return {page, context};
  };
  try {
    const channel = process.env.SAC_BROWSER_CHANNEL || 'chromium';
    browser = await chromium.launch({headless: true, ...(channel === 'chromium' ? {} : {channel})});
    const citizen = await open('citizen');
    const staff = await open('staff');
    await step('staff_preparation_scoped_desk', async () => {
      await tid(staff.page, 'nav-atendimento').click(); await tid(staff.page, 'staff-posto').selectOption(POSTO);
      await tid(staff.page, 'staff-usuario').fill(env.STAFF_USERNAME || 'atendente');
      assert.equal(await tid(staff.page, 'staff-senha').getAttribute('type'), 'password');
      await tid(staff.page, 'staff-senha').fill(env.STAFF_PASSWORD);
      const logged = response(staff.page, '/api/v1/auth/atendente'); await tid(staff.page, 'staff-login').click();
      const loggedResponse = await logged; assert.equal(loggedResponse.status(), 200); remember(await loggedResponse.json());
      await tid(staff.page, 'staff-guiche').selectOption(GUICHE);
      assert.equal(await tid(staff.page, 'finalizar-senha').count(), 0, 'O guichê 2 já tem atendimento ativo. Reserve uma janela de QA; este teste não finalizará senhas existentes.');
    });

    await step('lost_issue_response_reload_reuses_same_key_and_ticket', async () => {
      await tid(citizen.page, 'citizen-posto').selectOption(POSTO);
      await tid(citizen.page, 'citizen-categoria').getByRole('radio', {name: /Prioritário/i}).check();
      const committed = deferred();
      await citizen.page.route('**/api/v1/postos/' + POSTO + '/senhas', async route => {
        try {
          firstKey = route.request().headers()['idempotency-key'];
          const upstream = await route.fetch(); assert.equal(upstream.status(), 201);
          created = remember(await upstream.json());
          await route.abort('failed'); committed.resolve();
        } catch (error) {committed.reject(error); await route.abort('failed').catch(() => {});}
      }, {times: 1});
      await tid(citizen.page, 'emitir-senha').click();
      await timeout(committed.promise, 15000, 'A emissão real não confirmou o commit antes da falha injetada.');
      await citizen.page.locator('#citizen-error').waitFor({state: 'visible'});
      await citizen.page.reload({waitUntil: 'domcontentloaded'});
      assert.equal(await tid(citizen.page, 'citizen-posto').inputValue(), POSTO, 'A recuperação não preservou o posto.');
      assert(await tid(citizen.page, 'citizen-categoria').getByRole('radio', {name: /Prioritário/i}).isChecked(), 'A recuperação não preservou a categoria.');
      const retried = response(citizen.page, '/api/v1/postos/' + POSTO + '/senhas');
      await tid(citizen.page, 'emitir-senha').click();
      const retry = await retried; const recovered = remember(await retry.json());
      assert.equal(retry.request().headers()['idempotency-key'], firstKey, 'O retry usou outra Idempotency-Key.');
      assert.equal(retry.status(), 200, 'O retry criou uma nova senha em vez de recuperar a emissão.');
      assert.equal(recovered.senha_id, created.senha_id); assert.equal(recovered.numero, created.numero);
      await status(citizen.page, 'AGUARDANDO'); await connected(citizen.page, 'citizen-ws-status');
      code = (await tid(citizen.page, 'ticket-code').innerText()).trim();
      await capture(citizen.page, 'emissao-recuperada');
      return {ticket_id: created.senha_id, ticket_number: created.numero, key_sha256: crypto.createHash('sha256').update(firstKey).digest('hex'), replay_status: retry.status()};
    });

    await step('ws_during_slow_read_and_lost_call_response_reconcile', async () => {
      const held = deferred(); const called = deferred(); const sawCallEvent = deferred();
      const observeCall = (event, page) => {if (page === 'citizen' && event.evento === 'SENHA_CHAMADA') sawCallEvent.resolve();};
      eventListeners.add(observeCall);
      citizen.page.on('request', request => {if (new URL(request.url()).pathname === '/api/v1/senhas/' + created.senha_id) readCount += 1;});
      staff.page.on('request', request => {if (new URL(request.url()).pathname === '/api/v1/guiches/' + GUICHE + '/chamar' && request.method() === 'POST') callCount += 1;});
      await citizen.page.route('**/api/v1/senhas/' + created.senha_id, async route => {
        try {
          const upstream = await route.fetch(); const snapshot = await upstream.json(); assert.equal(snapshot.status, 'AGUARDANDO');
          held.resolve(snapshot); await releaseRead.promise;
          await route.fulfill({response: upstream}); // Deliver the REAL old response, not a fabricated fixture.
        } catch (error) {held.reject(error); await route.abort('failed').catch(() => {});}
      }, {times: 1});
      await staff.page.route('**/api/v1/guiches/' + GUICHE + '/chamar', async route => {
        try {
          const upstream = await route.fetch(); assert.equal(upstream.status(), 200); const body = await upstream.json();
          await route.abort('failed'); called.resolve(body);
        } catch (error) {called.reject(error); await route.abort('failed').catch(() => {});}
      }, {times: 1});
      try {
        await citizen.page.locator('#refresh-citizen').click();
        await timeout(held.promise, 15000, 'Não foi possível atrasar a leitura real AGUARDANDO.');
        await tid(staff.page, 'chamar-proxima').click();
        const committedCall = await timeout(called.promise, 15000, 'A chamada real não confirmou o commit antes da falha.');
        assert.equal(committedCall.id, created.senha_id, 'Há outra prioritária antes da senha alvo. O teste não vai drenar a fila.');
        await timeout(sawCallEvent.promise, 15000, 'O evento WSS não chegou enquanto a leitura estava pendente.');
        await tid(staff.page, 'staff-current-code').filter({hasText: code}).waitFor({timeout: 15000});
        assert(await tid(staff.page, 'chamar-proxima').isDisabled(), 'O atendente permite segunda chamada após perder a resposta.');
        assert.equal(callCount, 1, 'A recuperação disparou outra chamada de senha.');
        releaseRead.resolve();
        await status(citizen.page, 'CHAMADA');
        assert(readCount >= 2, 'O evento durante GET pendente não provocou a nova leitura necessária.');
        await capture(citizen.page, 'chamada-apos-get-atrasado');
        await capture(staff.page, 'chamada-reconciliada-apos-resposta-perdida');
        return {snapshot_delayed: 'AGUARDANDO', final_ui_status: 'CHAMADA', call_requests: callCount, ticket_gets: readCount};
      } finally {eventListeners.delete(observeCall); releaseRead.resolve();}
    });

    await step('finalize_only_the_test_ticket', async () => {
      const finished = response(staff.page, '/api/v1/senhas/' + created.senha_id + '/finalizar');
      await tid(staff.page, 'finalizar-senha').click(); assert.equal((await finished).status(), 200);
      await status(citizen.page, 'FINALIZADA'); await capture(citizen.page, 'recuperacao-ciclo-finalizado');
      return {ticket_id: created.senha_id, final_status: 'FINALIZADA'};
    });
    report.finished_at = new Date().toISOString(); report.summary = {passed: report.scenarios.length, failed: 0};
    await persist(); console.log(JSON.stringify({output: OUTPUT, ...report.summary}));
  } catch (error) {
    report.error = safe(error.stack || error.message); report.finished_at = new Date().toISOString();
    for (const [name, page] of pages) if (!page.isClosed()) {try {await capture(page, 'failure-' + name);} catch { /* Do not expose secrets even on failure. */ }}
    await persist(); throw new Error(safe(error.message));
  } finally {
    releaseRead.resolve(); await Promise.allSettled(contexts.map(context => context.close())); if (browser) await browser.close();
  }
}
main().catch(error => {console.error(error.message); process.exitCode = 1;});

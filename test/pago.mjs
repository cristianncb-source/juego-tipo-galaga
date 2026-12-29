// Prueba completa en local con un Stripe simulado: npm test
import { spawn } from 'node:child_process';
import http from 'node:http';
import { createHmac } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const B = 'http://localhost:8799', WH = 'whsec_prueba', sesiones = {};
const falso = http.createServer((q, r) => {
  let b = ''; q.on('data', d => b += d).on('end', () => {
    let s;
    if (q.method === 'POST') { const p = new URLSearchParams(b), id = 'cs_test_' + Object.keys(sesiones).length;
      s = sesiones[id] = { id, payment_status: 'unpaid', client_reference_id: p.get('client_reference_id'), metadata: { juego: p.get('metadata[juego]') }, monto: p.get('line_items[0][price_data][unit_amount]'), url: p.get('success_url').replace('{CHECKOUT_SESSION_ID}', id) };
    } else s = sesiones[q.url.split('/').pop()];
    r.writeHead(s ? 200 : 404, { 'content-type': 'application/json' }).end(JSON.stringify(s ?? { error: { type: 'x' } }));
  });
}).listen(8798);
let salida = '';
const arrancar = (puerto, gratis) => { const w = spawn('npx', ['wrangler', 'dev', '--port', String(puerto), '--inspector-port', String(puerto + 100), '--persist-to', mkdtempSync(tmpdir() + '/abisal-'), '--var', `JUGADORES_GRATIS:${gratis}`, 'STRIPE_API:http://localhost:8798', 'STRIPE_SECRET_KEY:sk_falsa', `STRIPE_WEBHOOK_SECRET:${WH}`], { detached: true, env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false' } });
w.stdout.on('data', d => salida += d); w.stderr.on('data', d => salida += d); return w; };
// Dos servidores a la vez: uno para la API y otro para el navegador, cada uno con su límite de peticiones.
const W = 'http://localhost:8797', procesos = [arrancar(8799, 2), arrancar(8797, 0)];
const listo = async u => { for (let i = 0; ; i++) { try { if ((await fetch(u + '/api/contador')).ok) return; } catch {} if (i > 90) throw new Error('no arranca'); await new Promise(r => setTimeout(r, 500)); } };
const cliente = () => { let c = ''; return async (ruta, cuerpo = {}, h = {}) => { const r = await fetch(B + '/api/' + ruta, { method: 'POST', headers: { origin: B, cookie: c, ...h }, body: typeof cuerpo === 'string' ? cuerpo : JSON.stringify(cuerpo) }); const g = r.headers.get('set-cookie'); if (g) c = g.split(';')[0]; return { st: r.status, ...await r.json() }; }; };
try {
  await Promise.all([listo(B), listo(W)]);
  const [a, b, c, d] = [0, 0, 0, 0].map(cliente);
  assert.equal((await a('jugar')).bloqueado, false); await a('jugar');
  assert.equal((await b('jugar')).bloqueado, false);
  assert.equal((await c('jugar')).bloqueado, true, 'el jugador 3 debe pagar');
  assert.equal((await a('jugar')).bloqueado, false, 'los primeros siguen gratis');
  assert.equal((await (await fetch(B + '/api/contador')).json()).jugadores, 3, 'cada navegador cuenta una vez');
  assert.equal((await c('jugar', {}, { origin: 'https://otro.example' })).st, 403);
  const { url } = await c('pagar'), id = url.split('pago=')[1];
  assert.equal(sesiones[id].monto, '199');
  assert.equal((await c('confirmar', { sesion: id })).st, 402, 'sin pagar no se desbloquea');
  sesiones[id].payment_status = 'paid';
  assert.equal((await d('confirmar', { sesion: id })).st, 403, 'no sirve la sesión de otro');
  const { codigo } = await c('confirmar', { sesion: id });
  assert.match(codigo, /^(\w{4}-){3}\w{4}$/);
  assert.equal((await c('jugar')).bloqueado, false);
  assert.equal((await d('jugar')).bloqueado, true);
  assert.equal((await d('recuperar', { codigo: 'NADA' })).st, 404);
  assert.equal((await d('recuperar', { codigo })).st, 200);
  assert.equal((await d('jugar')).bloqueado, false);
  // webhook, con otro navegador
  const e = cliente(); await e('jugar'); const ide = (await e('pagar')).url.split('pago=')[1]; sesiones[ide].payment_status = 'paid';
  const txt = JSON.stringify({ type: 'checkout.session.completed', data: { object: sesiones[ide] } }), t = Math.floor(Date.now() / 1000);
  const f = createHmac('sha256', WH).update(`${t}.${txt}`).digest('hex');
  assert.equal((await e('webhook', txt, { 'stripe-signature': `t=${t},v1=${'0'.repeat(64)}` })).st, 400);
  assert.equal((await e('webhook', txt, { 'stripe-signature': `t=${t},v1=${f}` })).st, 200);
  console.log('Servidor: correcto');
  let pw; try { pw = createRequire(import.meta.url)('playwright'); } catch { console.log('Navegador: omitido, no hay Playwright'); }
  if (pw) {
    const nav = await pw.chromium.launch(), p = await nav.newPage({ viewport: { width: 420, height: 800 } }), err = [];
    p.on('pageerror', x => err.push(x.message));
    await p.goto(W); await p.click('#go'); await p.waitForFunction('access.bloqueado');
    await p.evaluate('wave=4;score=777;foes=[];for(let i=0;i<200;i++)step(1/60)');
    assert.equal(await p.evaluate('state'), 'pay');
    if (process.env.CAPTURA) await p.screenshot({ path: process.env.CAPTURA + '/pago.png' });
    const ids = Object.keys(sesiones).length; await p.route('**/?pago=cs_*', r => { sesiones['cs_test_' + ids].payment_status = 'paid'; r.continue(); });
    await p.click('#go'); await p.waitForFunction("typeof state!=='undefined'&&state==='pause'", null, { timeout: 15000 });
    assert.deepEqual(await p.evaluate('[wave,score,access.bloqueado]'), [5, 777, false]);
    if (process.env.CAPTURA) await p.screenshot({ path: process.env.CAPTURA + '/ok.png' });
    await p.click('#go'); assert.equal(await p.evaluate('state'), 'play');
    assert.deepEqual(err, []); await nav.close(); console.log('Navegador: correcto');
  }
} catch (e) { console.error(e, salida.slice(-3000)); process.exitCode = 1; }
finally { for (const w of procesos) try { process.kill(-w.pid); } catch {} falso.close(); falso.closeAllConnections(); }

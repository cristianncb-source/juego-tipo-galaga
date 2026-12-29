// Servidor de Abisal: cuenta jugadores y cobra con Stripe a partir del jugador 10.001.
// Secretos (en Cloudflare, nunca aquí): STRIPE_SECRET_KEY y STRIPE_WEBHOOK_SECRET.
import { DurableObject } from 'cloudflare:workers';

const MAX_USOS_CODIGO = 5;

/** Una sola instancia con SQLite: así el orden de llegada de los jugadores es exacto. */
export class Registro extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS jugadores(n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, creado INTEGER NOT NULL, pagado INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS compras(sesion TEXT PRIMARY KEY, codigo TEXT UNIQUE NOT NULL, usos INTEGER NOT NULL DEFAULT 1, creado INTEGER NOT NULL);`);
  }
  buscar(id) { return this.sql.exec('SELECT n, pagado FROM jugadores WHERE id=?', id).toArray()[0] ?? null; }
  jugar(id) {
    if (!this.buscar(id)) this.sql.exec('INSERT INTO jugadores(id,creado) VALUES(?,?)', id, Date.now());
    return this.buscar(id);
  }
  total() { return this.sql.exec('SELECT COUNT(*) AS c FROM jugadores').one().c; }
  /** Se puede llamar varias veces con la misma sesión: webhook y vuelta del pago. */
  comprar(id, sesion) {
    this.jugar(id);
    this.sql.exec('UPDATE jugadores SET pagado=1 WHERE id=?', id);
    const b = crypto.getRandomValues(new Uint8Array(16)), abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const codigo = [...b].map(x => abc[x % 32]).join('').replace(/(.{4})(?=.)/g, '$1-');
    this.sql.exec('INSERT OR IGNORE INTO compras(sesion,codigo,creado) VALUES(?,?,?)', sesion, codigo, Date.now());
    return this.sql.exec('SELECT codigo FROM compras WHERE sesion=?', sesion).one().codigo;
  }
  recuperar(id, codigo) {
    if (this.buscar(id)?.pagado) return true;
    const r = this.sql.exec('UPDATE compras SET usos=usos+1 WHERE codigo=? AND usos<? RETURNING sesion', codigo, MAX_USOS_CODIGO).toArray();
    if (!r.length) return false;
    this.jugar(id);
    this.sql.exec('UPDATE jugadores SET pagado=1 WHERE id=?', id);
    return true;
  }
}

const json = (d, status = 200, headers = {}) => Response.json(d, { status, headers: { 'cache-control': 'no-store', ...headers } });
const log = (evento, d = {}) => console.log(JSON.stringify({ evento, ...d }));
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const leerId = req => { const v = /(?:^|;\s*)jugador=([^;]+)/.exec(req.headers.get('cookie') ?? '')?.[1]; return v && UUID.test(v) ? v : null; };
const galleta = id => ({ 'set-cookie': `jugador=${id}; Path=/; Max-Age=34560000; HttpOnly; Secure; SameSite=Lax` });

function acceso(env, j) {
  const enPago = !!j && j.n > Number(env.JUGADORES_GRATIS) && !j.pagado;
  // Sin clave de Stripe no se bloquea a nadie: no habría forma de pagar.
  if (enPago && !env.STRIPE_SECRET_KEY) log('falta_clave_stripe', { jugador: j.n });
  return { bloqueado: enPago && !!env.STRIPE_SECRET_KEY, fasesGratis: Number(env.FASES_GRATIS), centavos: Number(env.PRECIO_CENTAVOS) };
}

async function stripe(env, ruta, cuerpo) {
  const r = await fetch((env.STRIPE_API ?? 'https://api.stripe.com') + '/v1' + ruta, {
    method: cuerpo ? 'POST' : 'GET',
    headers: { authorization: `Bearer ${env.STRIPE_SECRET_KEY}` },
    body: cuerpo && new URLSearchParams(cuerpo),
  });
  const d = await r.json();
  if (!r.ok) throw new Error(`Stripe ${r.status}: ${d.error?.code ?? d.error?.type ?? 'error'}`);
  return d;
}

/** Desbloquea solo si Stripe dice que esa sesión es de este juego y está pagada. */
async function entregar(reg, s) {
  if (s.payment_status !== 'paid' || s.metadata?.juego !== 'abisal' || !UUID.test(s.client_reference_id ?? '')) return null;
  const codigo = await reg.comprar(s.client_reference_id, s.id);
  log('compra', { sesion: s.id });
  return codigo;
}

async function firmaValida(secreto, cabecera, texto) {
  const partes = (cabecera ?? '').split(',').map(p => p.split('='));
  const t = partes.find(p => p[0] === 't')?.[1];
  if (!t || Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
  const e = new TextEncoder(), clave = await crypto.subtle.importKey('raw', e.encode(secreto), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  for (const [k, v] of partes) {
    if (k !== 'v1' || !/^[0-9a-f]{64}$/.test(v)) continue;
    if (await crypto.subtle.verify('HMAC', clave, Uint8Array.from(v.match(/../g), h => parseInt(h, 16)), e.encode(`${t}.${texto}`))) return true;
  }
  return false;
}

async function api(req, env, url) {
  const reg = env.REGISTRO.getByName('global'), ruta = `${req.method} ${url.pathname}`;

  if (ruta === 'POST /api/webhook') {
    if (!env.STRIPE_WEBHOOK_SECRET) return json({ error: 'sin configurar' }, 503);
    if (Number(req.headers.get('content-length') ?? 0) > 262144) return json({ error: 'demasiado grande' }, 413);
    const texto = await req.text();
    if (!await firmaValida(env.STRIPE_WEBHOOK_SECRET, req.headers.get('stripe-signature'), texto)) return json({ error: 'firma' }, 400);
    const ev = JSON.parse(texto);
    if (ev.type === 'checkout.session.completed' || ev.type === 'checkout.session.async_payment_succeeded') await entregar(reg, ev.data.object);
    return json({ ok: true });
  }
  if (ruta === 'GET /api/contador') return json({ jugadores: await reg.total(), limite: Number(env.JUGADORES_GRATIS) });

  if (req.method !== 'POST') return json({ error: 'no existe' }, 404);
  if (req.headers.get('origin') !== url.origin) return json({ error: 'origen' }, 403);
  const { success } = await env.LIMITE.limit({ key: req.headers.get('cf-connecting-ip') ?? 'local' });
  if (!success) return json({ error: 'demasiadas peticiones' }, 429);

  const id = leerId(req) ?? crypto.randomUUID();
  if (ruta === 'POST /api/jugar') return json(acceso(env, await reg.jugar(id)), 200, galleta(id));

  if (ruta === 'POST /api/pagar') {
    if (!env.STRIPE_SECRET_KEY) return json({ error: 'sin configurar' }, 503);
    if (!acceso(env, await reg.jugar(id)).bloqueado) return json({ gratis: true }, 200, galleta(id));
    const s = await stripe(env, '/checkout/sessions', {
      mode: 'payment', locale: 'auto', client_reference_id: id, 'metadata[juego]': 'abisal',
      'line_items[0][quantity]': '1', 'line_items[0][price_data][currency]': 'usd',
      'line_items[0][price_data][unit_amount]': env.PRECIO_CENTAVOS,
      'line_items[0][price_data][product_data][name]': 'Abisal: ascenso completo',
      success_url: `${url.origin}/?pago={CHECKOUT_SESSION_ID}`, cancel_url: `${url.origin}/?pago=cancelado`,
    });
    return json({ url: s.url }, 200, galleta(id));
  }
  if (ruta === 'POST /api/confirmar') {
    const { sesion } = await req.json().catch(() => ({}));
    if (!/^cs_[A-Za-z0-9_]{1,200}$/.test(sesion ?? '') || !env.STRIPE_SECRET_KEY) return json({ error: 'sesión' }, 400);
    const s = await stripe(env, '/checkout/sessions/' + sesion);
    if (s.client_reference_id !== id) return json({ error: 'sesión' }, 403);
    const codigo = await entregar(reg, s);
    return codigo ? json({ codigo }) : json({ error: 'pendiente' }, 402);
  }
  if (ruta === 'POST /api/recuperar') {
    const { codigo } = await req.json().catch(() => ({}));
    const ok = typeof codigo === 'string' && codigo.length < 40 && await reg.recuperar(id, codigo.trim().toUpperCase());
    return ok ? json({ ok }, 200, galleta(id)) : json({ error: 'código' }, 404);
  }
  return json({ error: 'no existe' }, 404);
}

export default {
  async fetch(req, env) {
    try { return await api(req, env, new URL(req.url)); }
    catch (e) { console.error(JSON.stringify({ evento: 'error', mensaje: String(e?.message ?? e) })); return json({ error: 'servidor' }, 502); }
  },
};

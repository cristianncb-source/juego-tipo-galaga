# Abisal

Arcade submarino original: un batiscafo asciende desde 6.000 metros entre criaturas luminosas.

- `public/index.html`: el juego completo. Abierto como archivo suelto funciona entero y gratis.
- `src/worker.js`: servidor en Cloudflare Workers que cuenta jugadores y cobra con Stripe.
- `test/pago.mjs`: prueba con un Stripe simulado (`npm test`).

## Reglas

- Los primeros 10.000 jugadores juegan gratis para siempre. Cada navegador cuenta una vez, al empezar su primera partida.
- Desde el 10.001, las 4 primeras fases son gratis y el resto cuesta 1,99 US$, en un pago único.
- Tras pagar se muestra un código que sirve en 5 dispositivos en total.
- Los valores se cambian en `wrangler.jsonc`.
- Contador en directo: `/api/contador`.

Si llegan los 10.000 y falta la clave de Stripe, el juego sigue gratis y se anota `falta_clave_stripe` en los registros.

## Desplegar

1. En Cloudflare: Workers & Pages → Create → importar este repositorio. Nombre: `abisal`. Comando de despliegue: `npx wrangler deploy`.
2. En los ajustes del Worker, añadir como **secretos**, nunca en el repositorio:
   - `STRIPE_SECRET_KEY`: primero la de prueba (`sk_test_…`), después la real.
   - `STRIPE_WEBHOOK_SECRET`: la que da Stripe al crear el webhook.
3. En Stripe: crear un webhook a `https://<tu-dominio>/api/webhook` con los eventos `checkout.session.completed` y `checkout.session.async_payment_succeeded`.
4. Para probar el cobro, poner `JUGADORES_GRATIS` a `"0"` con la clave de prueba, y volver después a `"10000"`.

## Límites

- El bloqueo se aplica en el navegador y el código es público: alguien con conocimientos puede saltárselo.
- Los reembolsos se hacen en Stripe y no retiran el acceso.

/**
 * Mock merchant checkout — the receiving end of a charge.
 *
 * The payment rail only issues single-use card credentials (network token +
 * expiry + dynamic CVV); the actual charge happens at the merchant's own
 * checkout. This server stands in for that merchant so the end-to-end slice
 * can complete without a real storefront.
 *
 * POST /checkout
 *   { cardNumber, cvv, expiryMonth, expiryYear, amount, currency, orderRef }
 *
 * Outcome is simulated via the cents part of `amount`:
 *   xx.13 → 402 { status: "declined", reason: "insufficient_funds" }
 *   xx.99 → no response for 120s (client sees a timeout / unknown outcome)
 *   else  → 200 { status: "paid", orderId }
 *
 * Run: npm run merchant   (listens on 127.0.0.1:4242)
 */
import http from 'node:http';

const PORT = Number(process.env.MOCK_MERCHANT_PORT ?? 4242);
let orderSeq = 0;

const server = http.createServer((req, res) => {
  if (req.method !== 'POST' || req.url !== '/checkout') {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
    return;
  }

  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(body);
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'rejected', reason: 'invalid_json' }));
      return;
    }

    const missing = ['cardNumber', 'cvv', 'expiryMonth', 'expiryYear', 'amount', 'currency'].filter(
      (k) => !payload[k],
    );
    if (missing.length > 0) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'rejected', reason: `missing: ${missing.join(',')}` }));
      return;
    }

    const amount = String(payload.amount);
    const cents = amount.includes('.') ? amount.split('.')[1]?.padEnd(2, '0').slice(0, 2) : '00';
    const ref = String(payload.orderRef ?? '');

    if (cents === '13') {
      console.log(`[merchant] DECLINED ${amount} ${payload.currency} ref=${ref}`);
      res.writeHead(402, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'declined', reason: 'insufficient_funds' }));
      return;
    }

    if (cents === '99') {
      console.log(`[merchant] HANGING (simulated timeout) ${amount} ${payload.currency} ref=${ref}`);
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: 'paid', orderId: `ord_late_${++orderSeq}` }));
      }, 120_000);
      return;
    }

    const orderId = `ord_${Date.now()}_${++orderSeq}`;
    console.log(`[merchant] PAID ${amount} ${payload.currency} ref=${ref} → ${orderId}`);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: 'paid', orderId }));
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[merchant] mock checkout listening on http://127.0.0.1:${PORT}/checkout`);
  console.log(`[merchant] simulate: amount ending .13 = declined, .99 = timeout, otherwise paid`);
});

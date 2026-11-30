const { db } = require('../config/firebase');
const transporter = require('../config/mailer');
const { quoteCart, parseSizes, sanitizeCart } = require('../services/pricing');
const crypto = require('crypto');
const { verifyCollection } = require('../services/lenco');

// Orders are saved as "awaiting-payment" before the Lenco window opens, so a
// paid order can never be lost. They move on to paid (or failed) when:
//  - the customer's browser reports back (POST /api/orders), or
//  - Lenco tells the server directly (POST /api/lenco/webhook), or
//  - the server's own check finds the payment (every few minutes).
const OPEN = ['awaiting-payment', 'payment-pending'];

const PAY_METHODS = ['airtel', 'mtn', 'card', 'cash'];
const DELIVERY = { lusaka: 'Lusaka (Yango biker)', outside: 'Outside Lusaka (Platinum)' };
const cardAllowed = () => String(process.env.ALLOW_CARD_PAYMENTS || 'false').toLowerCase() === 'true';
const cashAllowed = () => String(process.env.ALLOW_CASH_ON_DELIVERY || 'false').toLowerCase() === 'true';
// Lenco needs an email for every payment. Customers are not asked for one,
// so payment receipts go to the store's own address.
const receiptEmail = () => process.env.LENCO_RECEIPT_EMAIL || process.env.EMAIL_TO || process.env.EMAIL_USER || '';

const clean = (v, max = 200) => String(v ?? '').replace(/[<>]/g, '').trim().slice(0, max);
const safeRef = (r) => /^[A-Za-z0-9._-]{6,80}$/.test(String(r || '')) ? String(r) : null;

// POST /api/checkout/quote  { cart: [{ id, size, quantity }] }
exports.quote = async (req, res) => {
  try {
    const q = await quoteCart(req.body.cart);
    if (!q.items.length) return res.status(400).json({ success: false, message: 'Your cart is empty.' });
    return res.status(200).json({ success: true, ...q, receiptEmail: receiptEmail() });
  } catch (error) {
    console.error('quote error:', error);
    return res.status(500).json({ success: false, message: 'Could not check your cart. Please try again.' });
  }
};

function readOrderBody(body) {
  const customer = {
    name: clean(body.customer?.name, 80),
    phone: clean(body.customer?.phone, 20).replace(/\s+/g, ''),
    email: clean(body.customer?.email, 120),
  };
  const delivery = {
    method: DELIVERY[body.delivery?.method] ? body.delivery.method : 'lusaka',
    address: clean(body.delivery?.address, 200),
    town: clean(body.delivery?.town, 80),
  };
  return {
    customer,
    delivery,
    paymentMethod: PAY_METHODS.includes(body.paymentMethod) ? body.paymentMethod : null,
    note: clean(body.note, 500),
    specialPacking: !!body.specialPacking,
    cart: sanitizeCart(body.cart),
  };
}

function validate(o) {
  if (!/^0[79]\d{8}$/.test(o.customer.phone)) return 'Please enter a 10-digit phone number, like 0977123456.';
  if (!o.paymentMethod) return 'Please choose how you want to pay.';
  if (o.paymentMethod === 'cash' && !cashAllowed()) return 'Cash on delivery is not available.';
  if (o.paymentMethod === 'card' && !cardAllowed()) return 'Card payments are not available right now. Please pay with Airtel Money or MTN MoMo.';
  if (!o.cart.length) return 'Your cart is empty.';
  return null;
}

// Reduce stock and save the order in one transaction. If stock ran out for a
// paid order, the order is still saved (the customer has paid) and flagged.
async function saveOrder(docId, order, { reduceStock }) {
  const ref = db.collection('sales').doc(docId);
  let stockProblems = [];

  await db.runTransaction(async (tx) => {
    const existing = await tx.get(ref);
    if (existing.exists) {
      const prev = existing.data();
      // Only an order still waiting for its payment may be updated.
      if (!OPEN.includes(prev.status) || OPEN.includes(order.status)) {
        order.__alreadySaved = true;
        order.__existing = prev;
        return;
      }
      order.createdAt = prev.createdAt || order.createdAt;
    }

    const updates = [];
    if (reduceStock) {
      for (const item of order.cart) {
        const pref = db.collection('products').doc(item.id);
        const snap = await tx.get(pref);
        if (!snap.exists) { stockProblems.push(`${item.productName}: product missing`); continue; }
        const sizes = parseSizes(snap.data().sizes);
        const idx = sizes.findIndex((s) => String(s.size) === String(item.size));
        if (idx === -1) { stockProblems.push(`${item.productName}: size ${item.size} missing`); continue; }
        const left = Number(sizes[idx].quantity) || 0;
        if (left < item.quantity) stockProblems.push(`${item.productName} size ${item.size}: ordered ${item.quantity}, only ${left} left`);
        sizes[idx].quantity = Math.max(0, left - item.quantity);
        updates.push({ pref, sizes });
      }
    }

    updates.forEach(({ pref, sizes }) => {
      tx.update(pref, { sizes: JSON.stringify(sizes), quantity: sizes.reduce((n, s) => n + (Number(s.quantity) || 0), 0) });
    });

    if (stockProblems.length && order.status === 'paid') order.status = 'paid-needs-attention';
    order.stockProblems = stockProblems;
    tx.set(ref, order);
  });

  return order;
}

async function emailOrder(order) {
  try {
    const lines = order.cart.map((i) => `- ${i.productName} | size ${i.size} | x${i.quantity} | ZMW ${i.lineTotal}`).join('\n');
    const text = [
      `New Lumina order ${order.orderNumber}`,
      `Status: ${order.status}`,
      `Payment: ${order.paymentMethod}${order.reference ? ` (ref ${order.reference})` : ''}`,
      '',
      `Customer: ${order.customer.name || '-'}`,
      `Phone: ${order.customer.phone}`,
      `Email: ${order.customer.email || '-'}`,
      `Delivery: ${DELIVERY[order.delivery.method]}`,
      `Address: ${order.delivery.address || 'get it from the customer on WhatsApp'}${order.delivery.town ? `, ${order.delivery.town}` : ''}`,
      `Special packing: ${order.specialPacking ? 'YES - confirm fee on WhatsApp' : 'no'}`,
      `Note: ${order.note || '-'}`,
      '',
      'Items',
      lines,
      '',
      `Subtotal: ZMW ${order.subtotal}`,
      `Discount: ZMW ${order.discount}`,
      `Total: ZMW ${order.total}`,
      order.stockProblems && order.stockProblems.length ? `\nSTOCK PROBLEMS:\n${order.stockProblems.join('\n')}` : '',
      order.status === 'paid-unverified' ? '\nWARNING: payment was not verified with Lenco (LENCO_SECRET_KEY missing). Check your Lenco dashboard before sending.' : '',
    ].join('\n');
    await transporter.sendMail({
      from: process.env.EMAIL_USER,
      to: process.env.EMAIL_TO,
      subject: `New Lumina order ${order.orderNumber} (${order.status})`,
      text,
    });
  } catch (e) {
    console.error(`order email failed for ${order.orderNumber} (order is saved in Firestore):`, e.message);
  }
}

function publicOrder(o) {
  return {
    orderNumber: o.orderNumber,
    status: o.status,
    paymentMethod: o.paymentMethod,
    reference: o.reference || null,
    customer: { name: o.customer.name },
    delivery: o.delivery,
    items: o.cart,
    subtotal: o.subtotal,
    discount: o.discount,
    total: o.total,
    specialPacking: o.specialPacking,
    note: o.note,
  };
}

// POST /api/orders
// Card / mobile money: send after Lenco's onSuccess (or onConfirmationPending)
// with { reference }. Cash: send without a reference.
exports.createOrder = async (req, res) => {
  try {
    const o = readOrderBody(req.body);
    const err = validate(o);
    if (err) return res.status(400).json({ success: false, message: err });

    const quote = await quoteCart(o.cart);
    if (!quote.items.length) return res.status(400).json({ success: false, message: 'Your cart is empty.' });

    let status;
    let reference = null;
    let docId;

    if (o.paymentMethod === 'cash') {
      if (quote.problems.length) return res.status(409).json({ success: false, message: 'Some items have sold out.', problems: quote.problems });
      docId = `cod-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      status = 'awaiting-cash';
    } else {
      reference = safeRef(req.body.reference);
      if (!reference) return res.status(400).json({ success: false, message: 'Missing payment reference.' });
      docId = reference;
      const v = await verifyCollection(reference);
      // The Lenco window was closed before it reported success. Mobile money
      // is often approved on the phone after that, so ask Lenco before
      // telling the customer anything. Only save the order if Lenco has the
      // payment as successful or still pending.
      if (req.body.closed === true) {
        const found = v.verified && ['successful', 'pending'].includes(v.status);
        if (!found) {
          return res.status(402).json({
            success: false,
            checked: v.verified,
            message: v.verified
              ? 'Your payment was not completed, so you have not been charged. You can try again.'
              : `We could not confirm your payment yet. If money has left your account, please message us on WhatsApp with this reference and we will sort it out: ${reference}`,
          });
        }
      }
      status = statusFrom(v, quote.total);
      if (status === 'failed') {
        await markFailed(reference);
        return res.status(402).json({ success: false, message: 'Your payment did not go through. You have not been charged.' });
      }
    }

    const order = {
      orderNumber: `LU-${String(reference || docId).replace(/[^A-Za-z0-9]/g, '').slice(-6).toUpperCase()}`,
      status,
      paymentMethod: o.paymentMethod,
      reference,
      customer: o.customer,
      customerPhone: o.customer.phone, // kept for older reports
      delivery: o.delivery,
      note: o.note,
      specialPacking: o.specialPacking,
      cart: quote.items,
      subtotal: quote.subtotal,
      discount: quote.discount,
      total: quote.total,
      createdAt: new Date(),
    };

    // Stock is held for paid, unverified, could-not-check and cash orders.
    // Pending payments wait until you confirm them in Lenco.
    const reduceStock = ['paid', 'paid-unverified', 'paid-wrong-amount', 'payment-check-failed', 'awaiting-cash'].includes(status);
    const saved = await saveOrder(docId, order, { reduceStock });
    // Email is sent in the background so the customer never waits on it.
    // The order is already saved in Firestore (sales) either way.
    if (!saved.__alreadySaved && !OPEN.includes(saved.status)) emailOrder(saved);

    return res.status(201).json({ success: true, order: publicOrder(saved.__alreadySaved && saved.__existing && !OPEN.includes(saved.__existing.status) ? saved.__existing : saved) });
  } catch (error) {
    console.error('create order error:', error);
    return res.status(500).json({ success: false, message: 'We could not save your order. If you paid, please message us on WhatsApp with your payment reference.' });
  }
};


function statusFrom(v, total) {
  if (v.status === 'unverified') return 'paid-unverified';
  if (!v.verified) return 'payment-check-failed';
  if (v.status === 'successful') {
    return (v.amount + 0.01 < total || (v.currency && v.currency !== 'ZMW')) ? 'paid-wrong-amount' : 'paid';
  }
  if (v.status === 'failed') return 'failed';
  return 'payment-pending';
}

async function markFailed(reference) {
  const ref = db.collection('sales').doc(reference);
  try {
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (snap.exists && OPEN.includes(snap.data().status)) tx.update(ref, { status: 'payment-failed', updatedAt: new Date() });
    });
  } catch (e) {
    console.error('could not mark payment failed', reference, e.message);
  }
}

// POST /api/orders/start
// Called just before the Lenco window opens. Saves the order as
// "awaiting-payment" (no stock taken yet) so it exists even if the customer's
// browser never reports back.
exports.startOrder = async (req, res) => {
  try {
    const o = readOrderBody(req.body);
    const err = validate(o);
    if (err) return res.status(400).json({ success: false, message: err });
    if (o.paymentMethod === 'cash') return res.status(400).json({ success: false, message: 'Not needed for cash orders.' });
    const reference = safeRef(req.body.reference);
    if (!reference) return res.status(400).json({ success: false, message: 'Missing payment reference.' });

    const quote = await quoteCart(o.cart);
    if (!quote.items.length) return res.status(400).json({ success: false, message: 'Your cart is empty.' });
    if (quote.problems.length) return res.status(409).json({ success: false, message: 'Some items have sold out. Please update your cart.', problems: quote.problems });

    const order = {
      orderNumber: `LU-${reference.replace(/[^A-Za-z0-9]/g, '').slice(-6).toUpperCase()}`,
      status: 'awaiting-payment',
      paymentMethod: o.paymentMethod,
      reference,
      customer: o.customer,
      customerPhone: o.customer.phone,
      delivery: o.delivery,
      note: o.note,
      specialPacking: o.specialPacking,
      cart: quote.items,
      subtotal: quote.subtotal,
      discount: quote.discount,
      total: quote.total,
      createdAt: new Date(),
    };
    const ref = db.collection('sales').doc(reference);
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) tx.set(ref, order);
    });
    return res.status(201).json({ success: true, total: quote.total });
  } catch (error) {
    console.error('start order error:', error);
    return res.status(500).json({ success: false, message: 'We could not start your payment. Please try again.' });
  }
};

// Asks Lenco about a saved order that is still waiting for its payment and
// moves it on. Used by the webhook and the regular check.
async function confirmFromLenco(reference, source) {
  const ref = db.collection('sales').doc(reference);
  const snap = await ref.get();
  if (!snap.exists) return 'unknown-order';
  const prev = snap.data();
  if (!OPEN.includes(prev.status)) return 'already-done';

  const v = await verifyCollection(reference);
  if (!v.verified) return v.status; // unverified (no key) or lookup-failed: try again later
  const status = statusFrom(v, Number(prev.total) || 0);
  if (status === 'failed') { await markFailed(reference); return 'failed'; }
  if (status === 'payment-pending') {
    if (prev.status !== 'payment-pending') await ref.update({ status: 'payment-pending', updatedAt: new Date() });
    return 'pending';
  }
  const order = { ...prev, status, confirmedBy: source, paidAt: new Date() };
  const saved = await saveOrder(reference, order, { reduceStock: true });
  if (!saved.__alreadySaved) {
    console.log(`Order ${saved.orderNumber} confirmed as ${saved.status} by ${source}.`);
    emailOrder(saved);
  }
  return saved.status;
}

// POST /api/lenco/webhook
// Lenco signs each event: X-Lenco-Signature = HMAC-SHA512 of the raw body,
// keyed with the SHA-256 hex of the API token. We then ask Lenco again before
// marking anything as paid.
exports.lencoWebhook = async (req, res) => {
  const secret = process.env.LENCO_SECRET_KEY;
  const sig = String(req.get('x-lenco-signature') || '').toLowerCase();
  if (!secret || !sig || !req.rawBody) return res.sendStatus(401);
  const hashKey = crypto.createHash('sha256').update(secret).digest('hex');
  const expected = crypto.createHmac('sha512', hashKey).update(req.rawBody).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(sig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.sendStatus(401);

  res.sendStatus(200); // answer quickly; do the work after
  try {
    const { event, data = {} } = req.body || {};
    const reference = safeRef(data.reference || data.collection?.reference);
    if (!reference || !/^collection\./.test(String(event))) return;
    const result = await confirmFromLenco(reference, `webhook ${event}`);
    console.log(`Lenco webhook ${event} for ${reference}: ${result}`);
  } catch (e) {
    console.error('Lenco webhook error:', e.message);
  }
};

// Every few minutes, check orders that are still waiting for payment.
// After 2 days without a payment they are marked "not-paid".
let checking = false;
async function checkWaitingOrders() {
  if (checking || !process.env.LENCO_SECRET_KEY) return;
  checking = true;
  try {
    const snap = await db.collection('sales').where('status', 'in', OPEN).limit(100).get();
    const now = Date.now();
    for (const doc of snap.docs) {
      const d = doc.data();
      const created = d.createdAt && d.createdAt.toDate ? d.createdAt.toDate().getTime() : new Date(d.createdAt || 0).getTime();
      const age = now - created;
      if (age < 60 * 1000) continue; // give the browser a minute first
      const result = await confirmFromLenco(doc.id, 'auto-check');
      if (OPEN.includes(result) || result === 'pending' || result === 'lookup-failed') {
        if (age > 2 * 24 * 60 * 60 * 1000) await doc.ref.update({ status: 'not-paid', updatedAt: new Date() });
      }
    }
  } catch (e) {
    console.error('waiting-orders check failed:', e.message);
  } finally {
    checking = false;
  }
}
exports.startPaymentChecks = () => {
  setTimeout(checkWaitingOrders, 20 * 1000);
  setInterval(checkWaitingOrders, 3 * 60 * 1000);
};
exports._test = { confirmFromLenco, checkWaitingOrders };

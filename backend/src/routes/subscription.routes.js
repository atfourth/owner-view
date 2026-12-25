import { Router } from 'express';
import { z } from 'zod';
import { pool, query } from '../config/db.js';
import { authenticate, authorize } from '../middleware/auth.js';
import {
  PLANS, entitlement, getSubscription, activateFromPayment, logEvent,
  razorpayConfigured, razorpayRequest, verifyCheckoutSignature, verifyWebhookSignature,
} from '../lib/subscription.js';

const r = Router();
const auth = authenticate;
const admin = authorize('admin');

function publicSub(row) {
  if (!row) return null;
  const ent = entitlement(row);
  const now = new Date();
  const trialDaysLeft = row.trial_end
    ? Math.max(0, Math.ceil((new Date(row.trial_end) - now) / 86400000)) : null;
  return {
    plan_code: row.plan_code,
    status: ent.status,
    entitled: ent.entitled,
    grandfathered: row.grandfathered,
    trial_start: row.trial_start,
    trial_end: row.trial_end,
    trial_days_left: ent.status === 'trialing' ? trialDaysLeft : null,
    current_period_start: row.current_period_start,
    current_period_end: row.current_period_end,
    override_until: row.override_until,
  };
}

// Current subscription + plans + payment history (own gym only).
r.get('/subscription', auth, async (req, res, next) => {
  try {
    const [row, payments] = await Promise.all([
      getSubscription(req.user.gym_id),
      query(`SELECT id,plan_code,amount_paise,currency,status,razorpay_order_id,
                    razorpay_payment_id,created_at
             FROM subscription_payments WHERE gym_id=$1 ORDER BY created_at DESC LIMIT 50`,
        [req.user.gym_id]),
    ]);
    res.json({
      subscription: publicSub(row),
      plans: Object.values(PLANS),
      payments: payments.rows,
      razorpay_configured: razorpayConfigured(),
      razorpay_key_id: razorpayConfigured() ? process.env.RAZORPAY_KEY_ID : null,
    });
  } catch (e) { next(e); }
});

// Create a Razorpay order for a paid plan. Amount from server config.
r.post('/subscription/order', auth, admin, async (req, res, next) => {
  try {
    const d = z.object({ plan_code: z.enum(['monthly', 'annual']) }).parse(req.body);
    if (!razorpayConfigured())
      return res.status(503).json({ message: 'Online payments are not configured yet.' });
    const plan = PLANS[d.plan_code];
    const order = await razorpayRequest('/orders', 'POST', {
      amount: plan.price_paise,
      currency: 'INR',
      receipt: `sub_${req.user.gym_id.slice(0, 8)}_${Date.now()}`,
      notes: { gym_id: req.user.gym_id, plan_code: d.plan_code, purpose: 'ironpulse_subscription' },
    });
    const p = (await query(`
      INSERT INTO subscription_payments(gym_id,plan_code,amount_paise,currency,razorpay_order_id,status)
      VALUES($1,$2,$3,'INR',$4,'created') RETURNING *`,
      [req.user.gym_id, d.plan_code, plan.price_paise, order.id])).rows[0];
    await query(`
      INSERT INTO gym_subscriptions(gym_id,plan_code,status,updated_at)
      VALUES($1,$2,'pending_payment',NOW())
      ON CONFLICT (gym_id) DO UPDATE SET updated_at=NOW()
        WHERE gym_subscriptions.status NOT IN ('active','trialing')
          AND NOT gym_subscriptions.grandfathered`,
      [req.user.gym_id, d.plan_code]);
    res.status(201).json({
      order_id: order.id, amount_paise: plan.price_paise, currency: 'INR',
      key_id: process.env.RAZORPAY_KEY_ID, payment_record_id: p.id,
    });
  } catch (e) { next(e); }
});

// Verify checkout result server-side; frontend success alone never activates.
r.post('/subscription/verify', auth, admin, async (req, res, next) => {
  const c = await pool.connect();
  try {
    const d = z.object({
      razorpay_order_id: z.string().min(4),
      razorpay_payment_id: z.string().min(4),
      razorpay_signature: z.string().min(10),
    }).parse(req.body);
    if (!verifyCheckoutSignature(d.razorpay_order_id, d.razorpay_payment_id, d.razorpay_signature))
      return res.status(400).json({ message: 'Payment signature verification failed.' });

    await c.query('BEGIN');
    const p = (await c.query(
      'SELECT * FROM subscription_payments WHERE razorpay_order_id=$1 AND gym_id=$2 FOR UPDATE',
      [d.razorpay_order_id, req.user.gym_id])).rows[0];
    if (!p) { await c.query('ROLLBACK'); return res.status(404).json({ message: 'Order not found.' }); }
    if (p.status === 'paid') {
      await c.query('COMMIT');
      return res.json({ ok: true, already_processed: true });
    }
    // Independently confirm with Razorpay: amount, currency, captured.
    const payment = await razorpayRequest(`/payments/${d.razorpay_payment_id}`);
    if (payment.order_id !== d.razorpay_order_id || payment.amount !== p.amount_paise ||
        payment.currency !== 'INR' || !['captured', 'authorized'].includes(payment.status)) {
      await c.query(`UPDATE subscription_payments SET status='failed',
        failure_reason='amount_or_status_mismatch',updated_at=NOW() WHERE id=$1`, [p.id]);
      await c.query('COMMIT');
      return res.status(400).json({ message: 'Payment could not be verified with Razorpay.' });
    }
    await c.query(`UPDATE subscription_payments SET status='paid',razorpay_payment_id=$2,
      raw=$3,updated_at=NOW() WHERE id=$1`,
      [p.id, d.razorpay_payment_id, JSON.stringify({ status: payment.status, method: payment.method })]);
    const end = await activateFromPayment(c, p);
    await c.query('COMMIT');
    res.json({ ok: true, plan_code: p.plan_code, amount_paise: p.amount_paise, current_period_end: end });
  } catch (e) { await c.query('ROLLBACK').catch(() => {}); next(e); }
  finally { c.release(); }
});

// Downloadable receipt for a paid subscription payment (own gym only).
r.get('/subscription/payments/:id/receipt.pdf', auth, async (req, res, next) => {
  try {
    const p = (await query(
      'SELECT * FROM subscription_payments WHERE id=$1 AND gym_id=$2',
      [req.params.id, req.user.gym_id])).rows[0];
    if (!p || p.status !== 'paid') return res.status(404).json({ message: 'Receipt not found.' });
    const sub = await getSubscription(req.user.gym_id);
    const { buildReceiptPdf } = await import('../lib/receiptPdf.js');
    const pdf = buildReceiptPdf({
      gymName: 'IronPulse', gymContact: 'IronPulse Subscription',
      receiptNumber: p.razorpay_payment_id || p.id,
      paymentDate: new Date(p.updated_at).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata' }),
      memberName: req.user.gym_name || 'Gym owner',
      planName: `IronPulse ${p.plan_code} subscription, valid until ${sub?.current_period_end ? new Date(sub.current_period_end).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata' }) : '-'}`,
      totalAmount: p.amount_paise / 100, previouslyPaid: 0,
      amountReceived: p.amount_paise / 100, remaining: 0,
      method: 'Razorpay', reference: p.razorpay_order_id,
    });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'attachment; filename="ironpulse-subscription-receipt.pdf"');
    res.send(pdf);
  } catch (e) { next(e); }
});

// Razorpay webhook: raw-body signature, idempotent by event id.
r.post('/subscription/webhook', async (req, res) => {
  try {
    if (!verifyWebhookSignature(req.rawBody, req.headers['x-razorpay-signature']))
      return res.status(400).json({ message: 'Invalid webhook signature' });
    const event = req.body?.event;
    const entity = req.body?.payload?.payment?.entity;
    const eventId = req.headers['x-razorpay-event-id'] ||
      `${event}:${entity?.id || 'unknown'}:${entity?.status || ''}`;
    const inserted = await query(
      `INSERT INTO subscription_webhook_events(event_id,type,payload) VALUES($1,$2,$3)
       ON CONFLICT DO NOTHING RETURNING event_id`,
      [eventId, event, JSON.stringify(req.body)]);
    if (!inserted.rowCount) return res.json({ ok: true, duplicate: true });

    if (entity?.order_id && (event === 'payment.captured' || event === 'payment.failed')) {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        const p = (await c.query(
          'SELECT * FROM subscription_payments WHERE razorpay_order_id=$1 FOR UPDATE',
          [entity.order_id])).rows[0];
        if (p && p.status !== 'paid') {
          if (event === 'payment.captured' && entity.amount === p.amount_paise &&
              entity.currency === 'INR') {
            await c.query(`UPDATE subscription_payments SET status='paid',
              razorpay_payment_id=$2,updated_at=NOW() WHERE id=$1`, [p.id, entity.id]);
            await activateFromPayment(c, p);
          } else if (event === 'payment.failed') {
            await c.query(`UPDATE subscription_payments SET status='failed',
              razorpay_payment_id=$2,failure_reason=$3,updated_at=NOW() WHERE id=$1`,
              [p.id, entity.id, entity.error_description || 'payment_failed']);
            await logEvent(c, p.gym_id, 'payment_failed', 'razorpay_webhook',
              { order_id: entity.order_id });
          }
        }
        await c.query('COMMIT');
      } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
      finally { c.release(); }
    }
    res.json({ ok: true });
  } catch (e) {
    console.error('subscription webhook error', e.message);
    res.status(500).json({ message: 'Webhook processing failed' });
  }
});

// ---- Platform admin (IronPulse operator only, env-configured) ----
function platformAdmin(req, res, next) {
  const allowed = (process.env.PLATFORM_ADMIN_EMAILS || '')
    .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  if (!allowed.includes(String(req.user.email || '').toLowerCase()))
    return res.status(403).json({ message: 'Platform admin access required.' });
  next();
}

r.get('/platform/gyms', auth, platformAdmin, async (req, res, next) => {
  try {
    const search = `%${String(req.query.search || '')}%`;
    const q = await query(`
      SELECT g.id,g.name,g.slug,g.owner_email,g.created_at,
             s.plan_code,s.status,s.trial_end,s.current_period_end,
             s.grandfathered,s.override_until
      FROM gyms g LEFT JOIN gym_subscriptions s ON s.gym_id=g.id
      WHERE g.name ILIKE $1 OR g.owner_email ILIKE $1
      ORDER BY g.created_at DESC LIMIT 200`, [search]);
    res.json({ gyms: q.rows.map(g => ({ ...g, entitled: entitlement(g).entitled })) });
  } catch (e) { next(e); }
});

r.get('/platform/gyms/:id/payments', auth, platformAdmin, async (req, res, next) => {
  try {
    const q = await query(
      `SELECT * FROM subscription_payments WHERE gym_id=$1 AND NOT (status='created' AND created_at < NOW() - INTERVAL '1 hour') ORDER BY created_at DESC LIMIT 100`,
      [req.params.id]);
    res.json({ payments: q.rows });
  } catch (e) { next(e); }
});

r.post('/platform/gyms/:id/grant', auth, platformAdmin, async (req, res, next) => {
  const c = await pool.connect();
  try {
    const d = z.object({
      days: z.number().int().min(1).max(3660),
      reason: z.string().min(3).max(300),
    }).parse(req.body);
    await c.query('BEGIN');
    const until = new Date(Date.now() + d.days * 86400000);
    await c.query(`
      INSERT INTO gym_subscriptions(gym_id,plan_code,status,override_until,override_reason,updated_at)
      VALUES($1,'monthly','active',$2,$3,NOW())
      ON CONFLICT (gym_id) DO UPDATE SET override_until=EXCLUDED.override_until,
        override_reason=EXCLUDED.override_reason,updated_at=NOW()`,
      [req.params.id, until, d.reason]);
    await logEvent(c, req.params.id, 'admin_grant', req.user.email,
      { days: d.days, reason: d.reason, until: until.toISOString() });
    await c.query('COMMIT');
    res.json({ ok: true, override_until: until });
  } catch (e) { await c.query('ROLLBACK').catch(() => {}); next(e); }
  finally { c.release(); }
});

r.post('/platform/gyms/:id/revoke', auth, platformAdmin, async (req, res, next) => {
  const c = await pool.connect();
  try {
    const d = z.object({ reason: z.string().min(3).max(300) }).parse(req.body);
    await c.query('BEGIN');
    await c.query(`UPDATE gym_subscriptions SET override_until=NULL,grandfathered=FALSE,
      status='cancelled',override_reason=$2,updated_at=NOW() WHERE gym_id=$1`,
      [req.params.id, d.reason]);
    await logEvent(c, req.params.id, 'admin_revoke', req.user.email, { reason: d.reason });
    await c.query('COMMIT');
    res.json({ ok: true });
  } catch (e) { await c.query('ROLLBACK').catch(() => {}); next(e); }
  finally { c.release(); }
});

export default r;

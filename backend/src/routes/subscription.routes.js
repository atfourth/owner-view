import { Router } from 'express';
import { z } from 'zod';
import { pool, query } from '../config/db.js';
import { authenticate, authorize } from '../middleware/auth.js';
import {
  PLANS, entitlement, getSubscription, activateFromPayment, logEvent,
  razorpayConfigured, razorpayRequest, verifyCheckoutSignature, verifyWebhookSignature,
  verifySubscriptionSignature, addMonths,
} from '../lib/subscription.js';
import {sendSubscriptionEmail} from '../lib/email.js';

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
    autopay_status: row.autopay_status || 'none',
    billing_plan_code: row.billing_plan_code,
    cancel_at_period_end: row.cancel_at_period_end || false,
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
      subscription: row ? { ...publicSub(row), trial_eligible: !row.trial_start && !row.grandfathered && !payments.rows.some(x=>x.status==='paid') } : null,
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
    const end = await activateFromPayment(c, p); sendSubscriptionEmail(p.gym_id,p).catch(()=>{}); sendSubscriptionEmail(p.gym_id,p).catch(()=>{});
    await c.query('COMMIT');
    res.json({ ok: true, plan_code: p.plan_code, amount_paise: p.amount_paise, current_period_end: end });
  } catch (e) { await c.query('ROLLBACK').catch(() => {}); next(e); }
  finally { c.release(); }
});

// ---- Razorpay AutoPay (recurring) ----
// Create/reuse Razorpay plan, create subscription. Trial: start_at = trial end,
// mandate authorized now, first charge after trial. Paid: starts now.
r.post('/subscription/autopay', auth, admin, async (req, res, next) => {
  try {
    if (!razorpayConfigured())
      return res.status(503).json({ message: 'Online payments are not configured yet.' });
    const d = z.object({
      plan_code: z.enum(['monthly', 'annual']),
      trial: z.boolean().optional().default(false),
    }).parse(req.body);
    const plan = PLANS[d.plan_code];
    const row = await getSubscription(req.user.gym_id);
    if (d.trial) {
      const paid = await query(`SELECT 1 FROM subscription_payments WHERE gym_id=$1 AND status='paid' LIMIT 1`, [req.user.gym_id]);
      if (row?.trial_start || row?.grandfathered || paid.rowCount)
        return res.status(409).json({ message: 'Free trial already used or subscription purchased. Please choose a paid plan.' });
    }
    if (row?.razorpay_subscription_id && ['active', 'authenticated'].includes(row.autopay_status))
      return res.status(409).json({ message: 'AutoPay is already set up for this gym.' });
    let rzpPlanId = row?.razorpay_plan_id;
    if (!rzpPlanId || row?.billing_plan_code !== d.plan_code) {
      const rp = await razorpayRequest('/plans', 'POST', {
        period: d.plan_code === 'annual' ? 'yearly' : 'monthly', interval: 1,
        item: { name: `IronPulse ${plan.name}`, amount: plan.price_paise, currency: 'INR' },
      });
      rzpPlanId = rp.id;
    }
    const startAt = d.trial ? Math.floor((Date.now() + 7 * 86400000) / 1000) : undefined;
    const sub = await razorpayRequest('/subscriptions', 'POST', {
      plan_id: rzpPlanId, total_count: d.plan_code === 'annual' ? 10 : 120,
      customer_notify: 1, ...(startAt ? { start_at: startAt } : {}),
      notes: { gym_id: req.user.gym_id, plan_code: d.plan_code, purpose: 'ironpulse_subscription' },
    });
    await query(`INSERT INTO gym_subscriptions(gym_id,plan_code,status,razorpay_subscription_id,razorpay_plan_id,autopay_status,billing_plan_code)
      VALUES($1,$2,'pending_payment',$3,$4,'pending',$2)
      ON CONFLICT (gym_id) DO UPDATE SET razorpay_subscription_id=EXCLUDED.razorpay_subscription_id,
        razorpay_plan_id=EXCLUDED.razorpay_plan_id, autopay_status='pending',
        billing_plan_code=EXCLUDED.billing_plan_code, updated_at=NOW()`,
      [req.user.gym_id, d.plan_code, sub.id, rzpPlanId]);
    res.status(201).json({ subscription_id: sub.id, key_id: process.env.RAZORPAY_KEY_ID, trial: d.trial });
  } catch (e) { next(e); }
});

// Verify mandate authorization server-side; activate trial if requested.
r.post('/subscription/autopay/verify', auth, admin, async (req, res, next) => {
  const c = await pool.connect();
  try {
    const d = z.object({
      razorpay_payment_id: z.string().min(4),
      razorpay_subscription_id: z.string().min(4),
      razorpay_signature: z.string().min(10),
      trial: z.boolean().optional().default(false),
    }).parse(req.body);
    if (!verifySubscriptionSignature(d.razorpay_payment_id, d.razorpay_subscription_id, d.razorpay_signature))
      return res.status(400).json({ message: 'AutoPay authorization verification failed.' });
    const remote = await razorpayRequest(`/subscriptions/${d.razorpay_subscription_id}`);
    if (!['authenticated', 'active'].includes(remote.status))
      return res.status(400).json({ message: 'AutoPay mandate is not authorized yet.' });
    await c.query('BEGIN');
    const row = (await c.query('SELECT * FROM gym_subscriptions WHERE gym_id=$1 FOR UPDATE', [req.user.gym_id])).rows[0];
    if (!row || row.razorpay_subscription_id !== d.razorpay_subscription_id) {
      await c.query('ROLLBACK'); return res.status(404).json({ message: 'Subscription not found.' });
    }
    if (d.trial && row.status !== 'trialing') {
      await c.query(`UPDATE gym_subscriptions SET status='trialing', autopay_status='authenticated',
        trial_start=NOW(), trial_end=NOW() + INTERVAL '7 days', updated_at=NOW() WHERE gym_id=$1`, [req.user.gym_id]);
    } else {
      await c.query(`UPDATE gym_subscriptions SET autopay_status='authenticated', updated_at=NOW() WHERE gym_id=$1`, [req.user.gym_id]);
    }
    await logEvent(c, req.user.gym_id, 'autopay_authorized', 'razorpay', { trial: d.trial });
    await c.query('COMMIT');
    res.json({ ok: true, trial: d.trial });
  } catch (e) { await c.query('ROLLBACK').catch(() => {}); next(e); }
  finally { c.release(); }
});

// Cancel AutoPay: stops future charges, access preserved to period/trial end.
r.post('/subscription/cancel', auth, admin, async (req, res, next) => {
  try {
    const row = await getSubscription(req.user.gym_id);
    if (!row?.razorpay_subscription_id)
      return res.status(409).json({ message: 'No AutoPay subscription to cancel.' });
    await razorpayRequest(`/subscriptions/${row.razorpay_subscription_id}/cancel`, 'POST',
      { cancel_at_cycle_end: row.status === 'active' ? 1 : 0 });
    await query(`UPDATE gym_subscriptions SET autopay_status='cancelled', cancel_at_period_end=true,
      cancelled_at=NOW(), updated_at=NOW() WHERE gym_id=$1`, [req.user.gym_id]);
    res.json({ ok: true, access_until: row.current_period_end || row.trial_end });
  } catch (e) { next(e); }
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
            await activateFromPayment(c, p); sendSubscriptionEmail(p.gym_id,p).catch(()=>{});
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

    // AutoPay recurring charge: record payment + extend, idempotent by payment id.
    const subEntity = req.body?.payload?.subscription?.entity;
    if (event === 'subscription.charged' && entity && subEntity) {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        const row = (await c.query(
          'SELECT * FROM gym_subscriptions WHERE razorpay_subscription_id=$1 FOR UPDATE',
          [subEntity.id])).rows[0];
        if (row && entity.currency === 'INR') {
          const planCode = row.billing_plan_code || row.plan_code;
          const ins = await c.query(`INSERT INTO subscription_payments
            (gym_id,plan_code,amount_paise,currency,status,razorpay_order_id,razorpay_payment_id)
            VALUES($1,$2,$3,'INR','paid',$4,$5) ON CONFLICT (razorpay_payment_id) DO NOTHING RETURNING id`,
            [row.gym_id, planCode, entity.amount, entity.order_id || null, entity.id]);
          if (ins.rowCount) {
            const base = row.current_period_end && new Date(row.current_period_end) > new Date()
              ? new Date(row.current_period_end) : new Date();
            const end = addMonths(base, PLANS[planCode].interval_months);
            await c.query(`UPDATE gym_subscriptions SET status='active', plan_code=$2,
              autopay_status='active', current_period_start=COALESCE(current_period_start,$3),
              current_period_end=$4, updated_at=NOW() WHERE gym_id=$1`,
              [row.gym_id, planCode, base, end]);
            await logEvent(c, row.gym_id, 'autopay_charged', 'razorpay_webhook', { payment_id: entity.id });
          }
        }
        await c.query('COMMIT');
      } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
      finally { c.release(); }
    }
    if ((event === 'subscription.cancelled' || event === 'subscription.halted') && subEntity) {
      await query(`UPDATE gym_subscriptions SET autopay_status=$2, updated_at=NOW()
        WHERE razorpay_subscription_id=$1`,
        [subEntity.id, event === 'subscription.cancelled' ? 'cancelled' : 'halted']);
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

import crypto from 'crypto';
import { pool, query } from '../config/db.js';

// Server-side plan configuration. Prices are never taken from the client.
export const PLANS = {
  trial:   { code: 'trial',   name: 'Free Trial', price_paise: 0,      interval_months: 0,  trial_days: 7 },
  monthly: { code: 'monthly', name: 'Monthly',    price_paise: 29900,  interval_months: 1,  trial_days: 0 },
  annual:  { code: 'annual',  name: 'Annual',     price_paise: 299900, interval_months: 12, trial_days: 0 },
};

export function addMonths(date, months) {
  const d = new Date(date);
  const day = d.getDate();
  d.setDate(1);
  d.setMonth(d.getMonth() + months);
  const lastDay = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  d.setDate(Math.min(day, lastDay));
  return d;
}

// Effective entitlement from a gym_subscriptions row (or null).
export function entitlement(row, now = new Date()) {
  if (!row) return { entitled: false, status: 'expired', reason: 'no_subscription' };
  if (row.grandfathered) return { entitled: true, status: 'active', grandfathered: true };
  if (row.override_until && new Date(row.override_until) > now)
    return { entitled: true, status: 'active', override_until: row.override_until };
  if (row.status === 'trialing' && row.trial_end && new Date(row.trial_end) > now)
    return { entitled: true, status: 'trialing', trial_end: row.trial_end };
  if (row.status === 'active' && row.current_period_end && new Date(row.current_period_end) > now)
    return { entitled: true, status: 'active', current_period_end: row.current_period_end };
  const status = row.status === 'trialing' || row.status === 'active' ? 'expired' : row.status;
  return { entitled: false, status, reason: 'subscription_' + status };
}

export async function getSubscription(gymId) {
  const q = await query('SELECT * FROM gym_subscriptions WHERE gym_id=$1', [gymId]);
  return q.rows[0] || null;
}

// Backend enforcement: authentication runs before this; tenant comes
// from the JWT, never from the request body.
export async function requireSubscription(req, res, next) {
  try {
    const del = await query('SELECT deletion_scheduled_at FROM gyms WHERE id=$1',[req.user.gym_id]).catch(()=>({rows:[]}));
    if (del.rows[0]?.deletion_scheduled_at)
      return res.status(403).json({message:'This account is scheduled for deletion. Register again with the same email to restore it.',code:'ACCOUNT_DELETION_PENDING'});
    const row = await getSubscription(req.user.gym_id);
    const ent = entitlement(row);
    if (!ent.entitled) {
      return res.status(402).json({
        message: 'Your IronPulse subscription has expired. Please renew to continue.',
        code: 'SUBSCRIPTION_REQUIRED',
        subscription_status: ent.status,
      });
    }
    req.subscription = row;
    next();
  } catch (e) { next(e); }
}

export async function logEvent(client, gymId, type, actor, detail) {
  await client.query(
    'INSERT INTO subscription_events(gym_id,type,actor,detail) VALUES($1,$2,$3,$4)',
    [gymId, type, actor || null, detail ? JSON.stringify(detail) : null]
  );
}

// Activate/extend after a verified payment. Idempotent per payment row:
// caller must have claimed the payment (status created -> paid) first.
export async function activateFromPayment(client, payment) {
  const plan = PLANS[payment.plan_code];
  const sub = (await client.query(
    'SELECT * FROM gym_subscriptions WHERE gym_id=$1 FOR UPDATE', [payment.gym_id]
  )).rows[0];
  const now = new Date();
  const base = sub && sub.status === 'active' && sub.current_period_end &&
    new Date(sub.current_period_end) > now ? new Date(sub.current_period_end) : now;
  const end = addMonths(base, plan.interval_months);
  await client.query(`
    INSERT INTO gym_subscriptions(gym_id,plan_code,status,current_period_start,current_period_end,updated_at)
    VALUES($1,$2,'active',$3,$4,NOW())
    ON CONFLICT (gym_id) DO UPDATE SET
      plan_code=EXCLUDED.plan_code, status='active',
      current_period_start=COALESCE(gym_subscriptions.current_period_start,EXCLUDED.current_period_start),
      current_period_end=EXCLUDED.current_period_end, updated_at=NOW()`,
    [payment.gym_id, payment.plan_code, base, end]);
  await logEvent(client, payment.gym_id, 'subscription_activated', 'razorpay',
    { plan_code: payment.plan_code, payment_id: payment.id, period_end: end.toISOString() });
  return end;
}

export function razorpayConfigured() {
  return Boolean(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET);
}

export async function razorpayRequest(path, method = 'GET', body) {
  const auth = Buffer.from(
    `${process.env.RAZORPAY_KEY_ID}:${process.env.RAZORPAY_KEY_SECRET}`).toString('base64');
  const res = await fetch(`https://api.razorpay.com/v1${path}`, {
    method,
    headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(
    new Error(res.status === 401
      ? 'Payment gateway credentials are invalid. Please contact IronPulse support.'
      : data?.error?.description || 'Payment gateway request failed. Please retry.'),
    { status: 502 });
  return data;
}

export function verifyCheckoutSignature(orderId, paymentId, signature) {
  const expected = crypto.createHmac('sha256', process.env.RAZORPAY_KEY_SECRET || '')
    .update(`${orderId}|${paymentId}`).digest('hex');
  return signature && expected.length === signature.length &&
    crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
}

export function verifyWebhookSignature(rawBody, signature) {
  if (!process.env.RAZORPAY_WEBHOOK_SECRET || !signature || !rawBody) return false;
  const expected = crypto.createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET)
    .update(rawBody).digest('hex');
  return expected.length === signature.length &&
    crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
}

export { pool };

// Razorpay subscription (AutoPay) mandate signature: payment_id|subscription_id.
export function verifySubscriptionSignature(paymentId, subscriptionId, signature) {
  const expected = crypto.createHmac('sha256', process.env.RAZORPAY_KEY_SECRET || '')
    .update(`${paymentId}|${subscriptionId}`).digest('hex');
  return signature && expected.length === signature.length &&
    crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
}

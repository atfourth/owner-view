import { query } from '../config/db.js';
import { decrypt } from './security.js';

// Per-gym WhatsApp Business (Meta Cloud API) helpers.
// Credentials live encrypted in gym_integrations, one row per gym,
// and are never returned to the frontend.

export async function whatsappConfig(gymId) {
  const m = await query(
    "SELECT enabled FROM gym_modules WHERE gym_id=$1 AND module_key='whatsapp'",
    [gymId]
  );
  if (!m.rowCount || !m.rows[0].enabled) return null;
  const q = await query(
    "SELECT config_encrypted, enabled FROM gym_integrations WHERE gym_id=$1 AND provider='whatsapp'",
    [gymId]
  );
  return q.rowCount && q.rows[0].enabled ? decrypt(q.rows[0].config_encrypted) : null;
}

export function normalizePhone(phone) {
  const d = String(phone || '').replace(/\D/g, '');
  if (d.length === 10) return '91' + d;
  if (d.length === 11 && d.startsWith('0')) return '91' + d.slice(1);
  return d;
}

export async function sendTemplate(cfg, phone, template, params = []) {
  const response = await fetch(
    `https://graph.facebook.com/${cfg.apiVersion || 'v22.0'}/${cfg.phoneNumberId}/messages`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to: normalizePhone(phone),
        type: 'template',
        template: {
          name: template,
          language: { code: cfg.language || 'en' },
          components: params.length
            ? [{ type: 'body', parameters: params.map((v) => ({ type: 'text', text: String(v) })) }]
            : [],
        },
      }),
    }
  );
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error?.message || 'WhatsApp provider error');
  return data.messages?.[0]?.id || null;
}

// Queue a payment-confirmation WhatsApp message for 5 minutes after the
// owner records the payment. Persistent (database row), deduplicated by
// the unique (gym_id, kind, reference_id) constraint, and never allowed
// to fail the payment itself: callers invoke this after the payment is
// committed and any error here is only logged.
export async function queuePaymentConfirmation({ gymId, paymentId, memberId, amount, method, paymentDate, remainingBalance }) {
  try {
    const member = await query(
      `SELECT u.full_name, u.phone, u.whatsapp_opt_in, g.name AS gym_name
       FROM users u JOIN gyms g ON g.id = u.gym_id
       WHERE u.id = $1 AND u.gym_id = $2`,
      [memberId, gymId]
    );
    if (!member.rowCount) return { queued: false, reason: 'member_not_found' };
    const m = member.rows[0];
    if (!m.whatsapp_opt_in || !m.phone) return { queued: false, reason: 'no_consent' };

    const payload = {
      member_name: m.full_name,
      gym_name: m.gym_name,
      amount: Number(amount),
      method,
      payment_date: paymentDate || new Date().toISOString().slice(0, 10),
      remaining_balance: Math.max(0, Number(remainingBalance) || 0),
    };
    const q = await query(
      `INSERT INTO notification_logs
         (gym_id, recipient, kind, reference_id, status, scheduled_at, payload)
       VALUES ($1, $2, 'payment_confirmation', $3, 'scheduled',
               NOW() + INTERVAL '5 minutes', $4::jsonb)
       ON CONFLICT (gym_id, kind, reference_id) DO NOTHING
       RETURNING id`,
      [gymId, normalizePhone(m.phone), paymentId, JSON.stringify(payload)]
    );
    return { queued: q.rowCount > 0, reason: q.rowCount ? 'scheduled' : 'duplicate' };
  } catch (e) {
    // e.g. migration 006 not applied yet. The payment stands regardless.
    console.error('WhatsApp confirmation queue failed:', e.message);
    return { queued: false, reason: 'queue_error' };
  }
}

const MAX_ATTEMPTS = 5;

// Send due scheduled messages. Safe across restarts and overlapping
// cycles: each row is claimed with a status flip before sending.
export async function processWhatsappQueue() {
  let due;
  try {
    due = await query(
      `SELECT id, gym_id, recipient, kind, payload, attempts
       FROM notification_logs
       WHERE kind = 'payment_confirmation'
         AND status IN ('scheduled', 'failed')
         AND attempts < $1
         AND COALESCE(next_attempt_at, scheduled_at, NOW()) <= NOW()
       ORDER BY scheduled_at ASC
       LIMIT 50`,
      [MAX_ATTEMPTS]
    );
  } catch (e) {
    // Queue columns missing until migration 006 runs; stay quiet-ish.
    console.error('WhatsApp queue check failed:', e.message);
    return;
  }

  for (const row of due.rows) {
    const claim = await query(
      `UPDATE notification_logs SET status = 'sending'
       WHERE id = $1 AND status IN ('scheduled', 'failed') RETURNING id`,
      [row.id]
    );
    if (!claim.rowCount) continue;

    try {
      const cfg = await whatsappConfig(row.gym_id);
      if (!cfg) throw new Error('WhatsApp is not configured or module is disabled');
      const p = row.payload || {};
      const inr = (n) => `₹${Number(n || 0).toLocaleString('en-IN')}`;
      const providerId = await sendTemplate(
        cfg,
        row.recipient,
        cfg.paymentTemplate || 'payment_confirmation',
        [
          p.member_name || 'Member',
          inr(p.amount),
          p.gym_name || 'your gym',
          String(p.method || 'cash').replace('_', ' '),
          p.payment_date || '',
          inr(p.remaining_balance),
        ]
      );
      await query(
        `UPDATE notification_logs
         SET status = 'sent', provider_message_id = $2, error = NULL, sent_at = NOW()
         WHERE id = $1`,
        [row.id, providerId]
      );
    } catch (e) {
      const attempts = (row.attempts || 0) + 1;
      const exhausted = attempts >= MAX_ATTEMPTS;
      await query(
        `UPDATE notification_logs
         SET status = $2, attempts = $3, error = $4,
             next_attempt_at = NOW() + ($5 || ' minutes')::interval
         WHERE id = $1`,
        [row.id, exhausted ? 'failed' : 'scheduled', attempts, e.message, String(Math.min(60, 5 * attempts))]
      ).catch(() => {});
    }
  }
}

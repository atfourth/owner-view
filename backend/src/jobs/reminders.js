import { query } from '../config/db.js';
import { whatsappConfig, sendTemplate, processWhatsappQueue } from '../lib/whatsapp.js';

// Background messaging cycle, runs every minute:
// 1. Sends due queued messages (payment confirmations, +5 minutes).
// 2. Membership renewal reminders (default: 1 day before expiry,
//    in the gym's configured timezone, opted-in members only,
//    deduplicated per membership via notification_logs).
// 3. Trial visitor follow-ups after the trial ends (once).
// Every gym uses its own WhatsApp Business credentials.

async function logResult(gymId, phone, kind, referenceId, status, error = null, providerId = null) {
  await query(
    `INSERT INTO notification_logs(gym_id, recipient, kind, reference_id, provider_message_id, status, error)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (gym_id, kind, reference_id)
     DO UPDATE SET status = EXCLUDED.status, error = EXCLUDED.error,
                   provider_message_id = EXCLUDED.provider_message_id, sent_at = NOW()`,
    [gymId, phone, kind, referenceId, providerId, status, error]
  );
}

export async function runReminderCycle() {
  await processWhatsappQueue();

  const gyms = await query("SELECT id, name FROM gyms WHERE status = 'active'");
  for (const gym of gyms.rows) {
    try {
      const cfg = await whatsappConfig(gym.id);
      if (!cfg) continue;
      const settings =
        (await query('SELECT settings FROM gym_settings WHERE gym_id = $1', [gym.id])).rows[0]
          ?.settings || {};
      const days = Number(settings.reminder_days_before || 1);
      const timezone = settings.timezone || 'Asia/Kolkata';

      const expiring = await query(
        `SELECT ms.id, ms.end_date, u.full_name, u.phone, mp.name AS plan_name
         FROM member_subscriptions ms
         JOIN users u ON u.id = ms.user_id AND u.gym_id = ms.gym_id
         JOIN membership_plans mp ON mp.id = ms.plan_id AND mp.gym_id = ms.gym_id
         WHERE ms.gym_id = $1
           AND ms.status = 'active'
           AND ms.end_date = (NOW() AT TIME ZONE $3)::date + $2::int
           AND u.phone IS NOT NULL
           AND u.whatsapp_opt_in = true
           AND NOT EXISTS (
             SELECT 1 FROM notification_logs n
             WHERE n.gym_id = ms.gym_id AND n.reference_id = ms.id
               AND n.kind = 'membership_renewal'
               AND (n.status = 'sent' OR n.sent_at > NOW() - INTERVAL '6 hours')
           )`,
        [gym.id, days, timezone]
      );

      for (const x of expiring.rows) {
        try {
          const id = await sendTemplate(cfg, x.phone, cfg.renewalTemplate, [
            x.full_name,
            x.plan_name,
            x.end_date,
            'Please contact your gym to renew',
          ]);
          await logResult(gym.id, x.phone, 'membership_renewal', x.id, 'sent', null, id);
        } catch (e) {
          await logResult(gym.id, x.phone, 'membership_renewal', x.id, 'failed', e.message);
        }
      }

      // Membership expiry notification (on expiry date, once).
      const expired = await query(
        `SELECT ms.id, ms.end_date, u.full_name, u.phone, mp.name AS plan_name
         FROM member_subscriptions ms
         JOIN users u ON u.id = ms.user_id AND u.gym_id = ms.gym_id
         JOIN membership_plans mp ON mp.id = ms.plan_id AND mp.gym_id = ms.gym_id
         WHERE ms.gym_id = $1 AND ms.status = 'active'
           AND ms.end_date = (NOW() AT TIME ZONE $2)::date
           AND u.phone IS NOT NULL AND u.whatsapp_opt_in = true
           AND NOT EXISTS (SELECT 1 FROM notification_logs n
             WHERE n.gym_id = ms.gym_id AND n.reference_id = ms.id
               AND n.kind = 'membership_expired' AND n.status = 'sent')`,
        [gym.id, timezone]
      );
      for (const x of expired.rows) {
        try {
          const id = await sendTemplate(cfg, x.phone, cfg.expiredTemplate || 'membership_expired', [
            x.full_name, x.plan_name, x.end_date, 'Your membership has ended. Please contact your gym to renew',
          ]);
          await logResult(gym.id, x.phone, 'membership_expired', x.id, 'sent', null, id);
        } catch (e) {
          await logResult(gym.id, x.phone, 'membership_expired', x.id, 'failed', e.message);
        }
      }

      const trials = await query(
        `SELECT tv.id, tv.full_name, tv.phone, mp.name AS plan_name
         FROM trial_visitors tv
         LEFT JOIN membership_plans mp ON mp.id = tv.interested_plan_id AND mp.gym_id = tv.gym_id
         WHERE tv.gym_id = $1
           AND tv.status = 'active'
           AND tv.whatsapp_opt_in = true
           AND tv.end_at <= NOW()
           AND tv.reminder_sent_at IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM notification_logs n
             WHERE n.gym_id = tv.gym_id AND n.reference_id = tv.id
               AND n.kind = 'trial_conversion' AND n.status = 'failed'
               AND n.sent_at > NOW() - INTERVAL '6 hours'
           )`,
        [gym.id]
      );

      for (const t of trials.rows) {
        try {
          const id = await sendTemplate(cfg, t.phone, cfg.trialTemplate, [
            t.full_name,
            gym.name,
            t.plan_name || 'membership',
            'Contact the gym to choose a plan',
          ]);
          await query(
            "UPDATE trial_visitors SET reminder_sent_at = NOW(), status = 'expired' WHERE id = $1 AND gym_id = $2",
            [t.id, gym.id]
          );
          await logResult(gym.id, t.phone, 'trial_conversion', t.id, 'sent', null, id);
        } catch (e) {
          await logResult(gym.id, t.phone, 'trial_conversion', t.id, 'failed', e.message);
        }
      }
    } catch (e) {
      console.error('Reminder cycle failed for gym', gym.id, e.message);
    }
  }
}

let timer;
export function startReminderScheduler() {
  if (timer) return;
  runReminderCycle().catch((e) => console.error('Initial reminder cycle:', e));
  timer = setInterval(
    () => runReminderCycle().catch((e) => console.error('Reminder cycle:', e)),
    60 * 1000
  );
  timer.unref?.();
}

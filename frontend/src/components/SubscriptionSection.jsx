import React, { useEffect, useState } from 'react';
import { api } from '../api/client';

export const PLAN_CARDS = [
  { code: 'trial', name: 'Free Trial', price: '₹0', per: '7 days', note: 'Full access, no card required' },
  { code: 'monthly', name: 'Monthly', price: '₹299', per: 'per month', note: 'Billed monthly, cancel anytime' },
  { code: 'annual', name: 'Annual', price: '₹2,999', per: 'per year', note: 'Save ₹589 vs 12 monthly payments (₹3,588)' },
];

export function loadRazorpay() {
  return new Promise((resolve) => {
    if (window.Razorpay) return resolve(true);
    const s = document.createElement('script');
    s.src = 'https://checkout.razorpay.com/v1/checkout.js';
    s.onload = () => resolve(true);
    s.onerror = () => resolve(false);
    document.body.appendChild(s);
  });
}

// Creates order server-side, opens Razorpay Checkout, verifies server-side.
export async function payForPlan(planCode, gymName) {
  const order = await api.createSubscriptionOrder(planCode);
  if (!(await loadRazorpay())) throw new Error('Could not load Razorpay Checkout.');
  return new Promise((resolve, reject) => {
    const rzp = new window.Razorpay({
      key: order.key_id,
      amount: order.amount_paise,
      currency: order.currency,
      name: 'IronPulse',
      description: `${planCode === 'annual' ? 'Annual' : 'Monthly'} subscription${gymName ? ' — ' + gymName : ''}`,
      order_id: order.order_id,
      handler: async (resp) => {
        try { resolve(await api.verifySubscriptionPayment(resp)); }
        catch (e) { reject(e); }
      },
      modal: { ondismiss: () => reject(new Error('Payment cancelled. Your subscription is not active yet.')) },
    });
    rzp.on('payment.failed', (resp) =>
      reject(new Error(resp.error?.description || 'Payment failed. Please retry.')));
    rzp.open();
  });
}

const fmtDate = (d) => d
  ? new Date(d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' })
  : '—';

async function downloadSubReceipt(id) {
  const token = localStorage.getItem('ironpulse_token');
  const res = await fetch(`${import.meta.env.VITE_API_URL || '/api'}/saas/subscription/payments/${id}/receipt.pdf`,
    { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) return;
  const blob = await res.blob();
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = 'ironpulse-subscription-receipt.pdf'; a.click();
  URL.revokeObjectURL(a.href);
}

export default function SubscriptionSection() {
  const [data, setData] = useState(null);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState('');
  const [showRenew, setShowRenew] = useState(false);
  const [success, setSuccess] = useState(null);
  const [showHistory, setShowHistory] = useState(false);

  const load = () => api.getSubscription().then((d) => { setData(d); setErr(''); }).catch((e) => setErr('Could not load subscription. Please refresh.'));
  useEffect(() => { load(); }, []);

  async function choose(code) {
    setBusy(code); setErr(''); setMsg('');
    try {
      const result = await payForPlan(code);
      setSuccess(result); setShowRenew(false);
      await load();
    } catch (e) { setErr(e.message); }
    finally { setBusy(''); }
  }

  if (!data) return <section className="card p-6"><p className="text-sm text-slate-500">Loading subscription…</p></section>;
  const sub = data.subscription;
  return (
    <section className="card space-y-4 p-6">
      <div>
        <h2 className="text-lg font-bold">IronPulse Subscription</h2>
        <p className="text-sm text-slate-500">Your gym's plan for using IronPulse. Separate from payments you collect from members.</p>
      </div>
      {msg && <p className="rounded-lg bg-emerald-50 p-3 text-sm text-emerald-800">{msg}</p>}
      {err && <p className="rounded-lg bg-rose-50 p-3 text-sm text-rose-700">{err}</p>}
      {success && (
        <div className="rounded-lg bg-emerald-50 p-4 text-sm text-emerald-900">
          <p className="text-base font-bold">Payment Successful!</p>
          <p>Thank you for choosing IronPulse. Your subscription has been successfully activated/extended.</p>
          <p>Plan: <strong className="capitalize">{success.plan_code}</strong> · Amount Paid: <strong>₹{(success.amount_paise / 100).toLocaleString('en-IN')}</strong> · Valid Until: <strong>{fmtDate(success.current_period_end)}</strong></p>
          <p>We're glad to have your gym with us! — Team IronPulse</p>
        </div>
      )}
      {sub ? (
        <div className="grid gap-2 text-sm sm:grid-cols-2">
          <p>Current plan: <strong className="capitalize">{sub.current_period_end ? sub.plan_code : sub.grandfathered ? 'Legacy (full access)' : sub.plan_code}</strong></p>
          <p>Status: <strong className="capitalize">{sub.status.replace('_', ' ')}</strong></p>
          {sub.trial_end && <p>Trial: {fmtDate(sub.trial_start)} → {fmtDate(sub.trial_end)}
            {sub.trial_days_left !== null && <> ({sub.trial_days_left} day{sub.trial_days_left === 1 ? '' : 's'} left)</>}</p>}
          {sub.current_period_end && <p>Renews / expires: <strong>{fmtDate(sub.current_period_end)}</strong></p>}
        </div>
      ) : <p className="text-sm">No subscription found.</p>}
      {!data.razorpay_configured && (
        <p className="rounded-lg bg-amber-50 p-3 text-sm text-amber-800">
          Online payments are not configured yet, so paid plans cannot be purchased right now.
        </p>
      )}
      {sub?.current_period_end && !showRenew && (
        <button className="btn-primary w-full sm:w-auto" onClick={() => setShowRenew(true)}>
          Renew / Extend Subscription
        </button>
      )}
      {(!sub?.current_period_end || showRenew) && (<div className="grid gap-3 sm:grid-cols-2">
        {PLAN_CARDS.filter((p) => p.code !== 'trial').map((p) => (
          <div key={p.code} className="rounded-xl border border-slate-200 p-4">
            <p className="font-semibold">{p.name}</p>
            <p className="mt-1 text-2xl font-bold">{p.price} <span className="text-sm font-medium text-slate-500">{p.per}</span></p>
            <p className="mt-1 text-sm text-slate-500">{p.note}</p>
            <button className="btn-primary mt-3 w-full" disabled={!data.razorpay_configured || busy}
              onClick={() => choose(p.code)}>
              {busy === p.code ? 'Processing…' : sub?.current_period_end ? `Renew / switch ${p.name}` : `Pay ${p.price}`}
            </button>
          </div>
        ))}
      </div>)}
      {data.payments?.length > 0 && (
        <div>
          <button className="font-semibold text-emerald-700" onClick={() => setShowHistory(!showHistory)}>
            Payment History {showHistory ? '↓' : '→'}
          </button>
          {showHistory && (<>
          <ul className="divide-y text-sm">
            {data.payments.map((p) => (
              <li key={p.id} className="flex justify-between py-2">
                <span className="capitalize">{p.plan_code} · {fmtDate(p.created_at)}</span>
                <span>₹{(p.amount_paise / 100).toLocaleString('en-IN')} · <span className="capitalize">{p.status}</span>
                  {p.status === 'paid' && <button className="ml-2 text-emerald-700 underline" onClick={() => downloadSubReceipt(p.id)}>Receipt</button>}
                </span>
              </li>
            ))}
          </ul></>)}
        </div>
      )}
    </section>
  );
}

import React, { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { AlertCircle, Check } from 'lucide-react';
import { Brand, BrandLoader } from '../components/Brand';
import { useAuth } from '../context/AuthContext';
import { PLAN_CARDS, autopayForPlan } from '../components/SubscriptionSection';

export default function RegisterPage() {
  const { register } = useAuth();
  const nav = useNavigate();
  const [plan, setPlan] = useState('trial');
  const [billing, setBilling] = useState('monthly');
  const [form, setForm] = useState({ gym_name: '', full_name: '', email: '', phone: '', password: '' });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(e) {
    e.preventDefault();
    setBusy(true); setError('');
    try {
      await register({ ...form, plan_code: 'trial' });
      try {
        await autopayForPlan(plan === 'trial' ? billing : plan, plan === 'trial', form.gym_name);
        nav('/dashboard');
      } catch (payErr) {
        setError(`${payErr.message} Your account is created — authorize AutoPay from Settings to activate.`);
        setTimeout(() => nav('/settings'), 2500);
      }
    } catch (e) { setError(e.message); }
    finally { setBusy(false); }
  }

  const field = (label, key, props = {}) => (
    <label className="block text-sm font-medium">{label}
      <input className="input-field mt-1" required value={form[key]}
        onChange={(e) => setForm({ ...form, [key]: e.target.value })} {...props} />
    </label>
  );

  return (
    <main className="grid min-h-screen place-items-center bg-slate-50 p-4">
      <form onSubmit={submit} className="card w-full max-w-2xl space-y-4 p-7">
        <div className="flex justify-center">
          <Brand size={30} textClassName="text-2xl font-bold tracking-tight text-slate-900" />
        </div>
        <div className="text-center">
          <h1 className="text-2xl font-bold text-slate-900">Create your gym workspace</h1>
          <p className="mt-1 text-sm text-slate-500">
            Members, plans, payments, trainers and trials — one private workspace for your gym.
          </p>
        </div>
        <div className="grid gap-3 sm:grid-cols-3" role="radiogroup" aria-label="Choose a plan">
          {PLAN_CARDS.map((p) => (
            <button type="button" key={p.code} role="radio" aria-checked={plan === p.code}
              onClick={() => setPlan(p.code)}
              className={`rounded-xl border-2 p-4 text-left transition ${
                plan === p.code ? 'border-emerald-600 bg-emerald-50' : 'border-slate-200 bg-white hover:border-emerald-300'}`}>
              <span className="flex items-center justify-between font-semibold">
                {p.name}
                {plan === p.code && <Check size={17} className="text-emerald-700" />}
              </span>
              <span className="mt-1 block text-2xl font-bold">{p.price}</span>
              <span className="block text-sm text-slate-500">{p.per}</span>
              <span className="mt-1 block text-xs text-slate-500">{p.note}</span>
              {p.code === 'trial' && (
                <span className="mt-2 inline-block rounded-full bg-emerald-600 px-2 py-0.5 text-xs font-semibold text-white">7 days free</span>
              )}
            </button>
          ))}
        </div>
        {plan === 'trial' && (
          <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-sm">
            <p>Start your 7-day free trial today. Your selected subscription will automatically begin after your trial ends. You won't be charged during the trial. Cancel before the trial ends to avoid the first charge.</p>
            <div className="mt-3 flex gap-3">
              {['monthly', 'annual'].map((b) => (
                <button type="button" key={b} onClick={() => setBilling(b)}
                  className={`rounded-lg border-2 px-4 py-2 font-semibold ${billing === b ? 'border-emerald-600 bg-white' : 'border-slate-200 bg-white'}`}>
                  {b === 'monthly' ? 'Then ₹299/month' : 'Then ₹2,999/year'}
                </button>
              ))}
            </div>
            <p className="mt-2 text-xs text-slate-500">AutoPay authorization is required to start the trial. No charge today.</p>
          </div>
        )}
        {plan !== 'trial' && (
          <p className="rounded-xl border border-slate-200 p-4 text-sm">
            AutoPay: {plan === 'annual' ? '₹2,999 will be charged automatically every year' : '₹299 will be charged automatically every month'} until you cancel in Settings.
          </p>
        )}
        {error && (
          <p className="flex gap-2 rounded-lg bg-rose-50 p-3 text-sm text-rose-700">
            <AlertCircle size={17} />{error}
          </p>
        )}
        <div className="grid gap-4 sm:grid-cols-2">
          {field('Gym name', 'gym_name', { placeholder: 'e.g. Iron House Fitness' })}
          {field("Owner's full name", 'full_name')}
          {field('Email address', 'email', { type: 'email' })}
          {field('Mobile number', 'phone', { type: 'tel', placeholder: '+91...' })}
        </div>
        {field('Password (minimum 10 characters)', 'password', { type: 'password', minLength: 10 })}
        {busy && <div className="flex justify-center py-1"><BrandLoader label="Creating workspace…" /></div>}
        <button className="btn-primary w-full" disabled={busy}>
          {busy ? 'Creating workspace…'
            : plan === 'trial' ? 'Start 7-day free trial'
            : `Create account & pay ${plan === 'annual' ? '₹2,999' : '₹299'}`}
        </button>
        <p className="text-center text-sm text-slate-500">
          Already registered? <Link className="font-semibold text-emerald-700" to="/login">Sign in</Link>
        </p>
      </form>
    </main>
  );
}

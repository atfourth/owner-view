import React, { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { AlertCircle } from 'lucide-react';
import { Brand, BrandLoader } from '../components/Brand';
import { useAuth } from '../context/AuthContext';

export default function RegisterPage() {
  const { register } = useAuth();
  const nav = useNavigate();
  const [form, setForm] = useState({ gym_name: '', full_name: '', email: '', phone: '', password: '' });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(e) {
    e.preventDefault();
    setBusy(true); setError('');
    try {
      await register({ ...form });
      nav('/settings');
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
        <p className="rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-sm text-center">Account creation is free. After registering, activate your 7-day free trial or choose Monthly Rs. 299 / Annual Rs. 2,999 to unlock your dashboard.</p>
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
          {busy ? 'Creating account…' : 'Create free account'}
        </button>
        <p className="text-center text-sm text-slate-500">
          Already registered? <Link className="font-semibold text-emerald-700" to="/login">Sign in</Link>
        </p>
      </form>
    </main>
  );
}

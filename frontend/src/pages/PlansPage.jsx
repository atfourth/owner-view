import React, { useEffect, useState } from 'react';
import { Plus, Check, Users, Pencil } from 'lucide-react';
import { api, requireEntitled } from '../api/client';
import { useAuth } from '../context/AuthContext';
import Modal from '../components/Modal';

const emptyForm = { name: '', description: '', duration_days: 30, price: 1000, featuresText: 'Gym access\nLocker access', is_active: true };

export default function PlansPage() {
  const { isAdmin } = useAuth();
  const [plans, setPlans] = useState([]);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(null);
  const [form, setForm] = useState(emptyForm);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const load = () => api.getPlans().then((x) => setPlans(x.plans));
  useEffect(() => { load().catch(console.error); }, []);

  function openCreate() {
    setEditing(null);
    setForm(emptyForm);
    setError('');
    setOpen(true);
  }

  function openEdit(plan) {
    setEditing(plan);
    setForm({
      name: plan.name || '',
      description: plan.description || '',
      duration_days: plan.duration_days,
      price: Number(plan.price),
      featuresText: (plan.features || []).join('\n'),
      is_active: plan.is_active !== false,
    });
    setError('');
    setOpen(true);
  }

  async function submit(e) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    const payload = {
      name: form.name.trim(),
      description: form.description,
      duration_days: Number(form.duration_days),
      price: Number(form.price),
      features: form.featuresText.split('\n').map((x) => x.trim()).filter(Boolean),
      is_active: form.is_active,
    };
    try {
      if (editing) await api.updatePlan(editing.id, payload);
      else await api.createPlan(payload);
      setOpen(false);
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">Membership plans</h1>
          <p className="text-sm text-slate-500">Set your own duration and pricing in INR.</p>
        </div>
        {isAdmin && (
          <button className="btn-primary" onClick={async()=>{if(await requireEntitled())openCreate();}}>
            <Plus size={16} /> New plan
          </button>
        )}
      </div>

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {plans.map((p) => (
          <article className={`card p-5 transition-shadow hover:shadow-md ${p.is_active === false ? 'opacity-60' : ''}`} key={p.id}>
            <div className="flex items-center justify-between">
              <span className="text-sm font-semibold text-emerald-700">{p.duration_days} days</span>
              <span className="flex items-center gap-2 text-xs text-slate-500">
                <span><Users size={13} className="inline" /> {p.active_subscribers || 0}</span>
                {p.is_active === false && (
                  <span className="rounded-full bg-slate-100 px-2 py-0.5 font-medium text-slate-600">Inactive</span>
                )}
              </span>
            </div>
            <h2 className="mt-2 text-xl font-bold">{p.name}</h2>
            <p className="mt-1 text-sm text-slate-500">{p.description}</p>
            <p className="mt-4 text-3xl font-bold">₹{Number(p.price).toLocaleString('en-IN')}</p>
            <ul className="mt-4 space-y-2 text-sm">
              {(p.features || []).map((f, i) => (
                <li key={i}><Check className="inline text-emerald-600" size={15} /> {f}</li>
              ))}
            </ul>
            {isAdmin && (
              <button className="btn-secondary mt-5 w-full" onClick={() => openEdit(p)}>
                <Pencil size={14} /> Edit plan
              </button>
            )}
          </article>
        ))}
      </div>
      {plans.length === 0 && (
        <p className="py-10 text-center text-sm text-slate-500">No membership plans yet. Create your first plan to start adding members.</p>
      )}

      <Modal isOpen={open} onClose={() => setOpen(false)} title={editing ? 'Edit membership plan' : 'Create membership plan'}>
        <form className="space-y-3" onSubmit={submit}>
          {error && <p className="rounded-lg bg-rose-50 p-3 text-sm text-rose-700">{error}</p>}
          <input className="input-field" placeholder="Plan name" required value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          <input className="input-field" placeholder="Description" value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
          <div className="grid grid-cols-2 gap-3">
            <label className="text-sm">
              Duration (days)
              <input className="input-field mt-1" type="number" min="1" required value={form.duration_days} onChange={(e) => setForm({ ...form, duration_days: e.target.value })} />
            </label>
            <label className="text-sm">
              Price (₹)
              <input className="input-field mt-1" type="number" min="0" required value={form.price} onChange={(e) => setForm({ ...form, price: e.target.value })} />
            </label>
          </div>
          <textarea className="input-field" rows="4" placeholder="One feature per line" value={form.featuresText} onChange={(e) => setForm({ ...form, featuresText: e.target.value })} />
          <label className="flex items-center justify-between gap-3 rounded-xl border p-3 text-sm font-medium">
            Plan is active (available for new memberships)
            <input
              type="checkbox"
              className="h-4 w-4 accent-emerald-600"
              checked={form.is_active}
              onChange={(e) => setForm({ ...form, is_active: e.target.checked })}
            />
          </label>
          {editing && (
            <p className="rounded-lg bg-slate-50 p-3 text-xs leading-5 text-slate-500">
              Editing a plan only affects new memberships and renewals from now on.
              Existing members keep the price, duration and expiry they already paid for.
            </p>
          )}
          <button className="btn-primary w-full" disabled={busy}>
            {busy ? 'Saving…' : editing ? 'Save changes' : 'Save plan'}
          </button>
        </form>
      </Modal>
    </div>
  );
}

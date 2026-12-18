import React, { useEffect, useRef, useState } from 'react';
import { Plus, Search, RefreshCw, CalendarCheck, Receipt, IndianRupee, Snowflake, Play } from 'lucide-react';
import { api } from '../api/client';
import StatusBadge from '../components/StatusBadge';
import Modal from '../components/Modal';

export default function MembersPage() {
  const [members, setMembers] = useState([]);
  const [plans, setPlans] = useState([]);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [loading, setLoading] = useState(true);

  const [isAddOpen, setIsAddOpen] = useState(false);
  const [renewMember, setRenewMember] = useState(null);
  const [attendanceMember,setAttendanceMember]=useState(null);
  const [attendanceRows,setAttendanceRows]=useState([]);
  const [paymentMember,setPaymentMember]=useState(null);
  const [paymentRows,setPaymentRows]=useState([]);
  const [newMember, setNewMember] = useState({
    full_name: '',
    email: '',
    phone: '',
    fitness_goal: '',
    plan_id: '',
    amount_paid: '',
    payment_method: 'cash',
    whatsapp_opt_in: false,
  });
  const [renewForm, setRenewForm] = useState({ plan_id: '', amount_paid: '', payment_method: 'cash' });
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  // Record-payment modal (collect outstanding balance without renewing)
  const [collectMember, setCollectMember] = useState(null);
  const [collectForm, setCollectForm] = useState({ amount: '', payment_method: 'cash', payment_date: '', reference: '' });
  const [collectError, setCollectError] = useState('');
  const [collecting, setCollecting] = useState(false);
  const collectGuard = useRef(false);

  async function loadData() {
    setLoading(true);
    try {
      const [mRes, pRes] = await Promise.all([
        api.getMembers({ search, status: statusFilter }),
        api.getPlans(),
      ]);
      setMembers(mRes.members);
      setPlans(pRes.plans.filter((p) => p.is_active));
    } catch (err) {
      console.error(err);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    loadData();
  }, [search, statusFilter]);

  function planPrice(planId) {
    const plan = plans.find((p) => p.id === planId);
    return plan ? Number(plan.price) : 0;
  }

  // Returns an error message, or null when amount_paid is within 0..price.
  function validateAmountPaid(planId, amountPaid) {
    const amount = Number(amountPaid || 0);
    if (!Number.isFinite(amount) || amount < 0) {
      return 'Amount paid cannot be negative.';
    }
    const price = planPrice(planId);
    if (amount > price) {
      return `Amount paid cannot exceed the plan price of ₹${price.toLocaleString('en-IN')}.`;
    }
    return null;
  }

  async function handleCreateMember(e) {
    e.preventDefault();
    setError('');
    const validationError = validateAmountPaid(newMember.plan_id, newMember.amount_paid);
    if (validationError) {
      setError(validationError);
      return;
    }
    try {
      const payload = { ...newMember, amount_paid: Number(newMember.amount_paid || 0) };
      if (!payload.plan_id) {
        delete payload.plan_id;
        delete payload.amount_paid;
      }
      await api.createMember(payload);
      setIsAddOpen(false);
      setNewMember({ full_name: '', email: '', phone: '', fitness_goal: '', plan_id: '', amount_paid: '', payment_method: 'cash', whatsapp_opt_in: false });
      loadData();
    } catch (err) {
      setError(err.message);
    }
  }

  async function toggleWhatsapp(member){try{await api.updateMember(member.id,{whatsapp_opt_in:!member.whatsapp_opt_in});loadData();}catch(e){setError(e.message);}}
  async function showPayments(member){setPaymentMember(member);try{const r=await api.getMemberPayments(member.id);setPaymentRows(r.payments||[]);}catch(e){setError(e.message);}}
  async function showAttendance(member){setAttendanceMember(member);try{const r=await api.getMemberAttendance(member.id);setAttendanceRows(r.attendance||[]);}catch(e){setError(e.message);}}

  function todayLocal() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  function openCollect(member) {
    setCollectError('');
    setCollectMember(member);
    setCollectForm({
      amount: String(Number(member.pending_amount || 0)),
      payment_method: 'cash',
      payment_date: todayLocal(),
      reference: '',
    });
  }

  async function handleCollectSubmit(e) {
    e.preventDefault();
    if (!collectMember || collectGuard.current) return;
    const outstanding = Number(collectMember.pending_amount || 0);
    const amount = Math.round(Number(collectForm.amount) * 100) / 100;
    if (!Number.isFinite(amount) || amount <= 0) {
      setCollectError('Enter an amount greater than ₹0.');
      return;
    }
    if (amount > outstanding) {
      setCollectError(`Amount cannot exceed the outstanding balance of ₹${outstanding.toLocaleString('en-IN')}.`);
      return;
    }
    if (collectForm.payment_date && collectForm.payment_date > todayLocal()) {
      setCollectError('Payment date cannot be in the future.');
      return;
    }
    collectGuard.current = true;
    setCollecting(true);
    setCollectError('');
    try {
      const result = await api.createPayment({
        member_id: collectMember.id,
        amount,
        payment_method: collectForm.payment_method,
        status: 'paid',
        payment_date: collectForm.payment_date || undefined,
        reference: collectForm.reference.trim() || undefined,
        description: 'Membership balance payment',
      });
      const remaining = Number(result.pending_amount ?? Math.max(outstanding - amount, 0));
      setNotice(
        remaining > 0
          ? `Payment recorded for ${collectMember.full_name}. ₹${remaining.toLocaleString('en-IN')} still outstanding.`
          : `Payment recorded for ${collectMember.full_name}. Membership fully paid.`
      );
      setCollectMember(null);
      await loadData();
      // Keep an open payment-history modal in sync with the new receipt.
      if (paymentMember && paymentMember.id === collectMember.id) {
        const r = await api.getMemberPayments(collectMember.id);
        setPaymentRows(r.payments || []);
      }
    } catch (err) {
      setCollectError(err.message);
    } finally {
      collectGuard.current = false;
      setCollecting(false);
    }
  }

  async function handleStatusToggle(member, nextStatus) {
    try {
      await api.updateMember(member.id, { status: nextStatus });
      loadData();
    } catch (err) {
      alert(err.message);
    }
  }

  async function handleRenewSubmit(e) {
    e.preventDefault();
    setError('');
    const validationError = validateAmountPaid(renewForm.plan_id, renewForm.amount_paid);
    if (validationError) {
      setError(validationError);
      return;
    }
    try {
      await api.assignSubscription(renewMember.id, {
        ...renewForm,
        amount_paid: Number(renewForm.amount_paid || 0),
      });
      setRenewMember(null);
      loadData();
    } catch (err) {
      setError(err.message);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-white">Members Directory</h1>
          <p className="text-sm text-slate-400">Manage member profiles, subscriptions, freezes, and renewals</p>
        </div>
        <button onClick={() => setIsAddOpen(true)} className="btn-primary">
          <Plus className="w-4 h-4" />
          Register Member
        </button>
      </div>

      {notice && <p className="rounded-lg bg-emerald-50 text-emerald-800 p-3 text-sm">{notice}</p>}

      {/* Filters */}
      <div className="card p-4 flex flex-col sm:flex-row gap-3">
        <div className="relative flex-1">
          <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            placeholder="Search by name, email, or member code (e.g. MEM-1001)..."
            className="input-field pl-10"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        <select
          className="input-field sm:w-48"
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
        >
          <option value="all">All Statuses</option>
          <option value="active">Active</option>
          <option value="frozen">Frozen</option>
          <option value="expired">Expired</option>
        </select>
      </div>

      {/* Members Table */}
      <div className="card overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[800px] table-fixed text-left text-sm">
            <colgroup>
              <col className="w-[150px]" />
              <col className="w-[80px]" />
              <col className="w-[88px]" />
              <col className="w-[88px]" />
              <col className="w-[82px]" />
              <col className="w-[78px]" />
              <col className="w-[234px]" />
            </colgroup>
            <thead className="bg-slate-900 border-b border-slate-800 text-xs uppercase text-slate-400">
              <tr>
                <th className="whitespace-nowrap px-4 py-3">Member</th>
                <th className="whitespace-nowrap px-4 py-3">Active Plan</th>
                <th className="whitespace-nowrap px-4 py-3">Expiry Date</th>
                <th className="whitespace-nowrap px-4 py-3">Paid / Due</th>
                <th className="whitespace-nowrap px-4 py-3">WhatsApp</th>
                <th className="whitespace-nowrap px-4 py-3">Status</th>
                <th className="whitespace-nowrap px-4 py-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800">
              {members.map((m) => (
                <tr key={m.id} className="hover:bg-slate-800/40">
                  <td className="px-4 py-3">
                    <p className="truncate font-semibold text-white" title={m.full_name}>{m.full_name}</p>
                    <p className="truncate text-xs text-slate-400" title={`${m.member_code} · ${m.phone}${m.email ? ` · ${m.email}` : ''}`}>
                      <span className="font-mono text-emerald-700">{m.member_code}</span> &bull; {m.phone} {m.email?` · ${m.email}`:''}
                    </p>
                  </td>
                  <td className="truncate px-4 py-3 text-slate-300" title={m.plan_name || 'No active plan'}>{m.plan_name || 'No active plan'}</td>
                  <td className="whitespace-nowrap px-4 py-3 text-slate-400">
                    {m.end_date ? new Date(m.end_date).toLocaleDateString() : '—'}
                  </td>
                  <td className="px-4 py-3"><p className="whitespace-nowrap font-semibold text-emerald-700">₹{Number(m.total_paid||0).toLocaleString('en-IN')}</p>{Number(m.pending_amount||0)>0&&<p className="text-[11px] leading-tight text-amber-700" title="Total due across all memberships, including old balances">₹{Number(m.pending_amount).toLocaleString('en-IN')} total due</p>}</td>
                  <td className="px-4 py-3"><button className="text-left text-xs font-medium leading-snug text-emerald-700" onClick={()=>toggleWhatsapp(m)}>{m.whatsapp_opt_in?<><span className="block">Opted in</span><span className="block">Turn off</span></>:<><span className="block">Not opted in</span><span className="block">Turn on</span></>}</button></td>
                  <td className="whitespace-nowrap px-4 py-3">
                    <StatusBadge status={m.status} />
                  </td>
                  <td className="px-4 py-3">
                    <div className="ml-auto grid w-full max-w-[202px] grid-cols-2 gap-1.5">
                      {Number(m.pending_amount || 0) > 0 && (
                        <button onClick={() => openCollect(m)} className="btn-action btn-action-primary col-span-2 w-full">
                          <IndianRupee className="w-3.5 h-3.5" />
                          Record Payment
                        </button>
                      )}
                      <button onClick={() => showPayments(m)} className="btn-action btn-action-neutral w-full">
                        <Receipt className="w-3.5 h-3.5" />
                        Payments
                      </button>
                      <button onClick={() => showAttendance(m)} className="btn-action btn-action-neutral w-full">
                        <CalendarCheck className="w-3.5 h-3.5" />
                        Attendance
                      </button>
                      <button
                        onClick={() => {
                          setRenewMember(m);
                          setRenewForm({ plan_id: m.plan_id || plans[0]?.id || '', amount_paid: '', payment_method: 'cash' });
                        }}
                        className="btn-action btn-action-neutral w-full"
                      >
                        <RefreshCw className="w-3.5 h-3.5" />
                        Assign / Renew
                      </button>
                      {m.status === 'active' ? (
                        <button onClick={() => handleStatusToggle(m, 'frozen')} className="btn-action btn-action-subtle w-full">
                          <Snowflake className="w-3.5 h-3.5" />
                          Freeze
                        </button>
                      ) : (
                        <button onClick={() => handleStatusToggle(m, 'active')} className="btn-action btn-action-subtle w-full">
                          <Play className="w-3.5 h-3.5" />
                          Activate
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
              {loading && members.length === 0 && (
                <tr>
                  <td colSpan={7} className="px-5 py-8 text-center text-slate-500">
                    Loading members…
                  </td>
                </tr>
              )}
              {!loading && members.length === 0 && (
                <tr>
                  <td colSpan={7} className="px-5 py-8 text-center text-slate-500">
                    No members match your current filters.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      <Modal isOpen={!!attendanceMember} onClose={()=>setAttendanceMember(null)} title={`Attendance — ${attendanceMember?.full_name||''}`}>
        <div className="space-y-2 max-h-96 overflow-y-auto">{attendanceRows.length?attendanceRows.map(row=><div key={row.id} className="flex items-center justify-between border-b py-3 text-sm"><div><p className="font-medium">{new Date(row.check_in_time).toLocaleDateString()}</p><p className="text-xs text-slate-500">{row.check_in_method?.replace('_',' ')}</p></div><div className="text-right"><p>In: {new Date(row.check_in_time).toLocaleTimeString()}</p><p className="text-xs text-slate-500">Out: {row.check_out_time?new Date(row.check_out_time).toLocaleTimeString():'Still in gym'}</p></div></div>):<p className="py-8 text-center text-sm text-slate-500">No attendance recorded for this member yet.</p>}</div>
      </Modal>

      <Modal isOpen={!!paymentMember} onClose={() => setPaymentMember(null)} title={`Payment history — ${paymentMember?.full_name || ''}`}>
        {paymentMember && (
          <div className="mb-3 grid grid-cols-3 gap-2 rounded-lg bg-slate-50 p-3 text-center">
            <div>
              <p className="text-xs text-slate-500">Total amount</p>
              <p className="font-semibold">₹{(Number(paymentMember.total_paid || 0) + Number(paymentMember.pending_amount || 0)).toLocaleString('en-IN')}</p>
            </div>
            <div>
              <p className="text-xs text-slate-500">Collected</p>
              <p className="font-semibold text-emerald-700">₹{Number(paymentMember.total_paid || 0).toLocaleString('en-IN')}</p>
            </div>
            <div>
              <p className="text-xs text-slate-500">Outstanding</p>
              <p className="font-semibold text-amber-700">₹{Number(paymentMember.pending_amount || 0).toLocaleString('en-IN')}</p>
            </div>
          </div>
        )}
        <div className="max-h-96 space-y-2 overflow-y-auto">
          {(() => {
            // History shows money actually received. Pending/balance rows
            // are dues, not collections, so they stay in the summary above.
            const receipts = paymentRows.filter((row) => row.entry_type === 'payment' && row.status === 'paid');
            if (!receipts.length) {
              return <p className="py-8 text-center text-sm text-slate-500">No payments received yet.</p>;
            }
            return receipts.map((row) => (
              <div key={row.id} className="flex items-center justify-between border-b py-3 text-sm">
                <div>
                  <p className="font-medium">{row.description || row.invoice_number}</p>
                  <p className="text-xs text-slate-500">
                    {row.invoice_number} · {row.paid_at ? new Date(row.paid_at).toLocaleDateString() : '—'} · {(row.payment_method || '').replace('_', ' ')}
                  </p>
                </div>
                <div className="text-right">
                  <p className="font-semibold">₹{Number(row.total_amount).toLocaleString('en-IN')}</p>
                  <StatusBadge status={row.status} />
                </div>
              </div>
            ));
          })()}
        </div>
      </Modal>

      {/* Record Payment Modal — collect outstanding balance, no renewal */}
      <Modal
        isOpen={Boolean(collectMember)}
        onClose={() => { if (!collecting) setCollectMember(null); }}
        title={`Record Payment — ${collectMember?.full_name || ''}`}
        footer={collectMember && (
          <>
            <button type="button" disabled={collecting} onClick={() => setCollectMember(null)} className="btn-secondary">
              Cancel
            </button>
            <button type="submit" form="record-payment-form" disabled={collecting} className="btn-primary">
              {collecting ? 'Recording…' : 'Record Payment'}
            </button>
          </>
        )}
      >
        {collectMember && (
          <form id="record-payment-form" onSubmit={handleCollectSubmit} className="space-y-3">
            <div className="rounded-lg bg-slate-50 p-3 text-sm">
              <p className="font-medium">
                {collectMember.plan_name || 'Membership'}
                {collectMember.end_date ? ` · expires ${new Date(collectMember.end_date).toLocaleDateString()}` : ''}
              </p>
              <div className="mt-2 grid grid-cols-3 gap-2 text-center">
                <div>
                  <p className="text-xs text-slate-500">Total amount</p>
                  <p className="font-semibold">₹{(Number(collectMember.total_paid || 0) + Number(collectMember.pending_amount || 0)).toLocaleString('en-IN')}</p>
                </div>
                <div>
                  <p className="text-xs text-slate-500">Already paid</p>
                  <p className="font-semibold text-emerald-700">₹{Number(collectMember.total_paid || 0).toLocaleString('en-IN')}</p>
                </div>
                <div>
                  <p className="text-xs text-slate-500">Outstanding</p>
                  <p className="font-semibold text-amber-700">₹{Number(collectMember.pending_amount || 0).toLocaleString('en-IN')}</p>
                </div>
              </div>
            </div>
            {collectError && <p className="rounded-lg bg-rose-50 text-rose-700 p-3 text-sm">{collectError}</p>}
            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1">Amount received now (₹)</label>
              <input
                type="number"
                min="0.01"
                max={Number(collectMember.pending_amount || 0)}
                step="0.01"
                required
                className="input-field"
                value={collectForm.amount}
                onChange={(e) => setCollectForm({ ...collectForm, amount: e.target.value })}
              />
              <p className="text-xs text-slate-400 mt-1">
                Full outstanding amount is pre-filled. Enter a smaller amount for a partial payment.
              </p>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">Payment method</label>
                <select
                  className="input-field"
                  value={collectForm.payment_method}
                  onChange={(e) => setCollectForm({ ...collectForm, payment_method: e.target.value })}
                >
                  <option value="cash">Cash</option>
                  <option value="upi">UPI</option>
                  <option value="bank_transfer">Bank Transfer</option>
                  <option value="card">Card</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">Payment date</label>
                <input
                  type="date"
                  max={todayLocal()}
                  className="input-field"
                  value={collectForm.payment_date}
                  onChange={(e) => setCollectForm({ ...collectForm, payment_date: e.target.value })}
                />
              </div>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1">Reference / transaction ID (optional)</label>
              <input
                type="text"
                maxLength={80}
                className="input-field"
                placeholder="e.g. UPI ref 1234567890"
                value={collectForm.reference}
                onChange={(e) => setCollectForm({ ...collectForm, reference: e.target.value })}
              />
            </div>
          </form>
        )}
      </Modal>

      {/* Add Member Modal */}
      <Modal isOpen={isAddOpen} onClose={() => setIsAddOpen(false)} title="Register New Gym Member">
        {error && <p className="mb-3 text-sm text-rose-400">{error}</p>}
        <form onSubmit={handleCreateMember} className="space-y-4">
          <div>
            <label className="block text-xs font-medium text-slate-300 mb-1">Full Name</label>
            <input
              type="text"
              required
              className="input-field"
              value={newMember.full_name}
              onChange={(e) => setNewMember({ ...newMember, full_name: e.target.value })}
            />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1">Email</label>
              <input
                type="email"
                className="input-field"
                value={newMember.email}
                onChange={(e) => setNewMember({ ...newMember, email: e.target.value })}
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1">Phone</label>
              <input
                type="tel"
                required
                className="input-field"
                value={newMember.phone}
                onChange={(e) => setNewMember({ ...newMember, phone: e.target.value })}
              />
            </div>
          </div>
          <label className="flex items-start gap-2 text-sm text-slate-600"><input type="checkbox" className="mt-1 accent-emerald-600" checked={newMember.whatsapp_opt_in} onChange={e=>setNewMember({...newMember,whatsapp_opt_in:e.target.checked})}/><span>Member has explicitly agreed to receive gym updates and renewal reminders on WhatsApp.</span></label>
          <div>
            <label className="block text-xs font-medium text-slate-300 mb-1">Initial Membership Plan</label>
            <select
              className="input-field"
              value={newMember.plan_id}
              onChange={(e) => setNewMember({ ...newMember, plan_id: e.target.value, amount_paid: e.target.value ? newMember.amount_paid : '' })}
            >
              <option value="">-- None (Assign later) --</option>
              {plans.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} - ₹{Number(p.price).toLocaleString('en-IN')}
                </option>
              ))}
            </select>
          </div>
          {newMember.plan_id && (
            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1">Amount paid (₹)</label>
              <input
                type="number"
                min="0"
                max={planPrice(newMember.plan_id)}
                step="0.01"
                className="input-field"
                placeholder="0"
                value={newMember.amount_paid}
                onChange={(e) => setNewMember({ ...newMember, amount_paid: e.target.value })}
              />
              <p className="text-xs text-slate-400 mt-1">
                Plan price ₹{planPrice(newMember.plan_id).toLocaleString('en-IN')} · Pending ₹{Math.max(planPrice(newMember.plan_id) - Number(newMember.amount_paid || 0), 0).toLocaleString('en-IN')}
              </p>
            </div>
          )}
          <div>
            <label className="block text-xs font-medium text-slate-300 mb-1">Payment Method</label>
            <select
              className="input-field"
              value={newMember.payment_method}
              onChange={(e) => setNewMember({ ...newMember, payment_method: e.target.value })}
            >
              <option value="card">Credit / Debit Card</option>
              <option value="cash">Cash</option>
              <option value="bank_transfer">Bank Transfer</option>
              <option value="upi">UPI / Digital Wallet</option>
            </select>
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setIsAddOpen(false)} className="btn-secondary">
              Cancel
            </button>
            <button type="submit" className="btn-primary">
              Create Member
            </button>
          </div>
        </form>
      </Modal>

      {/* Renew / Assign Subscription Modal */}
      <Modal
        isOpen={Boolean(renewMember)}
        onClose={() => setRenewMember(null)}
        title={`Assign Plan — ${renewMember?.full_name || ''}`}
      >
        {error && <p className="mb-3 text-sm text-rose-400">{error}</p>}
        <form onSubmit={handleRenewSubmit} className="space-y-4">
          <div>
            <label className="block text-xs font-medium text-slate-300 mb-1">Membership Tier</label>
            <select
              required
              className="input-field"
              value={renewForm.plan_id}
              onChange={(e) => setRenewForm({ ...renewForm, plan_id: e.target.value })}
            >
              {plans.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} (₹{Number(p.price).toLocaleString('en-IN')} / {p.duration_days} days)
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-300 mb-1">Amount paid (₹)</label>
            <input
              type="number"
              min="0"
              max={planPrice(renewForm.plan_id)}
              step="0.01"
              className="input-field"
              placeholder="0"
              value={renewForm.amount_paid}
              onChange={(e) => setRenewForm({ ...renewForm, amount_paid: e.target.value })}
            />
            <p className="text-xs text-slate-400 mt-1">
              Plan price ₹{planPrice(renewForm.plan_id).toLocaleString('en-IN')} · Pending ₹{Math.max(planPrice(renewForm.plan_id) - Number(renewForm.amount_paid || 0), 0).toLocaleString('en-IN')}
            </p>
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-300 mb-1">Payment Method</label>
            <select
              className="input-field"
              value={renewForm.payment_method}
              onChange={(e) => setRenewForm({ ...renewForm, payment_method: e.target.value })}
            >
              <option value="card">Card</option>
              <option value="cash">Cash</option>
              <option value="bank_transfer">Bank Transfer</option>
              <option value="upi">UPI</option>
            </select>
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setRenewMember(null)} className="btn-secondary">
              Cancel
            </button>
            <button type="submit" className="btn-primary">
              Confirm & Record Payment
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
}

import React,{useEffect,useState}from'react';import{Plus,Link2,CheckCircle}from'lucide-react';import{api}from'../api/client';import{useAuth}from'../context/AuthContext';import StatusBadge from'../components/StatusBadge';import Modal from'../components/Modal';
export default function PaymentsPage(){const{isStaffOrAdmin}=useAuth();const[payments,setPayments]=useState([]);const[members,setMembers]=useState([]);const[open,setOpen]=useState(false);const[mode,setMode]=useState('manual');const[form,setForm]=useState({user_id:'',amount:'',payment_method:'cash',status:'paid',description:'Membership payment'});const[notice,setNotice]=useState('');const[error,setError]=useState('');const[onlineEnabled,setOnlineEnabled]=useState(false);
const[partialTarget,setPartialTarget]=useState(null);
const[partialAmount,setPartialAmount]=useState('');
const[partialMethod,setPartialMethod]=useState('cash');async function load(){try{const p=await api.getPayments();setPayments(p.payments||[]);const modules=await api.getModules();setOnlineEnabled(!!modules.modules?.find(x=>x.module_key==='online_payments')?.enabled);if(isStaffOrAdmin){const m=await api.getMembers();setMembers(m.members||[]);}}catch(e){setError(e.message)}}useEffect(()=>{load()},[isStaffOrAdmin]);async function submit(e){e.preventDefault();setError('');setNotice('');try{if(mode==='manual'){await api.createPayment({...form,amount:Number(form.amount)});setNotice('Payment record saved.');}else{const r=await api.createPaymentLink({member_id:form.user_id,amount:Number(form.amount),description:form.description});setNotice(r.whatsapp_sent?`Payment link created and WhatsApp message sent: ${r.short_url}`:`Payment link created. Copy and share it with the member: ${r.short_url}`);}setOpen(false);load();}catch(e){setError(e.message)}}async function markPaid(id){try{await api.markPaymentPaid(id,'cash');load()}catch(e){setError(e.message)}}async function submitPartialPayment(e){
  e.preventDefault();
  setError('');
  setNotice('');
  if(!partialTarget)return;

  try{
    const amount=Number(partialAmount);
    const outstanding=Number(partialTarget.total_amount);

    if(!Number.isFinite(amount)||amount<=0||amount>outstanding){
      setError(`Enter an amount greater than 0 and no more than ₹${outstanding.toFixed(2)}`);
      return;
    }

    const result=await api.recordPartialPayment(
      partialTarget.id,
      amount,
      partialMethod
    );

    setPartialTarget(null);
    setPartialAmount('');
    setNotice(result.message||'Partial payment recorded successfully.');
    await load();
  }catch(e){
    setError(e.message);
  }
}return <div className="space-y-5"><div className="flex items-center justify-between"><div><h1 className="text-2xl font-bold">Payments & invoices</h1><p className="text-sm text-slate-500">Track cash and UPI payments or create online payment links.</p></div>{isStaffOrAdmin&&<button className="btn-primary" onClick={()=>{setMode('manual');setForm({...form,user_id:members[0]?.id||''});setOpen(true)}}><Plus size={16}/>Record payment</button>}</div>{notice&&<p className="rounded-lg bg-emerald-50 text-emerald-800 p-3 text-sm">{notice}</p>}{error&&<p className="rounded-lg bg-rose-50 text-rose-700 p-3 text-sm">{error}</p>}<div className="card overflow-hidden"><div className="p-4 border-b font-semibold">Payment history</div><div className="overflow-x-auto"><table className="w-full text-sm text-left"><thead className="bg-slate-50 text-slate-500"><tr>{['Invoice','Member','Description','Method','Amount','Status',''].map((x,i)=><th key={i} className="p-3">{x}</th>)}</tr></thead><tbody>{payments.map(p=><tr className="border-t" key={p.id}><td className="p-3 font-mono text-xs">{p.invoice_number}</td><td className="p-3">{p.full_name}<div className="text-xs text-slate-500">{p.member_code}</div></td><td className="p-3">{p.description}</td><td className="p-3 capitalize">{p.payment_method?.replace('_',' ')}</td><td className="p-3 font-semibold">₹{Number(p.total_amount).toLocaleString('en-IN')}</td><td className="p-3"><StatusBadge status={p.status}/></td><td className="p-3">{p.status==='pending'&&isStaffOrAdmin&&<div className="flex gap-2">
<button className="btn-secondary text-xs" onClick={()=>{setPartialTarget(p);setPartialAmount('');setPartialMethod('cash');setError('');setNotice('');}}>Partial payment</button>
<button className="btn-secondary text-xs" onClick={()=>markPaid(p.id)}><CheckCircle size={14}/>Mark paid</button>
</div>}</td></tr>)}</tbody></table></div>{!payments.length&&<p className="p-10 text-center text-slate-500">No payments recorded yet.</p>}</div><Modal isOpen={open} onClose={()=>setOpen(false)} title="Add a payment"><div className="flex gap-2 mb-4"><button className={`btn-secondary flex-1 ${mode==='manual'?'!bg-emerald-50 !border-emerald-300':''}`} onClick={()=>setMode('manual')}>Record received payment</button>{onlineEnabled&&<button className={`btn-secondary flex-1 ${mode==='link'?'!bg-emerald-50 !border-emerald-300':''}`} onClick={()=>setMode('link')}><Link2 size={14}/>Send online link</button>}</div><form onSubmit={submit} className="space-y-3"><label className="block text-sm">Member<select required className="input-field mt-1" value={form.user_id} onChange={e=>setForm({...form,user_id:e.target.value})}><option value="">Select member</option>{members.map(m=><option key={m.id} value={m.id}>{m.full_name} · {m.phone}{Number(m.pending_amount||0)>0?` · ₹${Number(m.pending_amount).toLocaleString('en-IN')} due`:''}</option>)}</select></label><label className="block text-sm">Amount (₹)<input className="input-field mt-1" type="number" min="1" step="0.01" required value={form.amount} onChange={e=>setForm({...form,amount:e.target.value})}/></label><label className="block text-sm">Description<input className="input-field mt-1" value={form.description} onChange={e=>setForm({...form,description:e.target.value})}/></label>{mode==='manual'&&<><label className="block text-sm">Payment method<select className="input-field mt-1" value={form.payment_method} onChange={e=>setForm({...form,payment_method:e.target.value})}><option value="cash">Cash</option><option value="upi">UPI</option><option value="bank_transfer">Bank transfer</option><option value="card">Card</option></select></label><label className="block text-sm">Status<select className="input-field mt-1" value={form.status} onChange={e=>setForm({...form,status:e.target.value})}><option value="paid">Paid</option><option value="pending">Pending</option></select></label></>}<button className="btn-primary w-full">{mode==='manual'?'Save payment record':'Create link & send WhatsApp'}</button>{mode==='link'&&<p className="text-xs text-slate-500">Requires Razorpay to be configured and online payments enabled in Settings. WhatsApp is optional; without it, copy the returned link and share it manually.</p>}</form></Modal>

<Modal isOpen={!!partialTarget} onClose={()=>setPartialTarget(null)} title="Record partial payment">
{partialTarget&&<form onSubmit={submitPartialPayment} className="space-y-3">
<p className="text-sm text-slate-600">
Outstanding balance: <strong>₹{Number(partialTarget.total_amount).toLocaleString('en-IN')}</strong>
</p>

<label className="block text-sm">Amount received (₹)
<input className="input-field mt-1" type="number" min="0.01" max={Number(partialTarget.total_amount)} step="0.01" required value={partialAmount} onChange={e=>setPartialAmount(e.target.value)}/>
</label>

<label className="block text-sm">Payment method
<select className="input-field mt-1" value={partialMethod} onChange={e=>setPartialMethod(e.target.value)}>
<option value="cash">Cash</option>
<option value="upi">UPI</option>
<option value="bank_transfer">Bank transfer</option>
<option value="card">Card</option>
</select>
</label>

<button className="btn-primary w-full">Record payment</button>
</form>}
</Modal>
</div>}

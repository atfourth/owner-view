import React,{useEffect,useState}from'react';
import{api}from'../api/client';
export default function WhatsAppMessagesPage(){
 const[items,setItems]=useState([]);const[error,setError]=useState('');
 const load=()=>api.whatsappPending().then(d=>setItems(d.pending||[])).catch(e=>setError(e.message));
 useEffect(()=>{load();},[]);
 return <div className="space-y-5"><div><h1 className="text-2xl font-bold">WhatsApp Messages</h1>
 <p className="text-sm text-slate-500">Pending and due messages. Opening WhatsApp does not prove delivery — mark sent only after you press Send.</p></div>
 {error&&<p className="text-sm text-rose-700">{error}</p>}
 {!items.length&&<div className="card p-10 text-center text-slate-500">No pending WhatsApp messages.</div>}
 <div className="space-y-3">{items.map(x=><div key={x.id} className="card p-4 flex flex-wrap items-center justify-between gap-3">
 <div className="text-sm"><p className="font-semibold capitalize">{x.kind.replaceAll('_',' ')} · {x.phone}</p>
 <p className="text-slate-500">{x.message}</p><p className="text-xs text-slate-400">{x.status} · {new Date(x.created_at).toLocaleString('en-IN')}</p></div>
 <div className="flex gap-2"><a className="btn-primary" target="_blank" rel="noreferrer" href={`https://wa.me/${x.phone}?text=${encodeURIComponent(x.message)}`}>Open WhatsApp</a>
 <button className="btn-secondary" onClick={async()=>{await api.whatsappMarkSent(x.id);load();}}>Mark manually sent</button></div></div>)}</div></div>;
}

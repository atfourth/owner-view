import React,{useEffect,useState}from'react';
import{api}from'../api/client';
export default function WhatsappFallback(){
 const[items,setItems]=useState([]);
 const load=()=>api.whatsappPending().then(d=>setItems(d.pending||[])).catch(()=>{});
 useEffect(()=>{load();},[]);
 if(!items.length)return null;
 return <section className="card p-5"><h2 className="font-semibold text-lg">WhatsApp messages to send</h2>
 <p className="text-sm text-slate-500 mt-1">Automatic delivery is pending Meta approval. Open WhatsApp, press Send, then mark sent.</p>
 <div className="mt-4 space-y-3">{items.map(x=><div key={x.id} className="flex flex-wrap items-center justify-between gap-3 border rounded-lg p-3">
 <div className="text-sm"><p className="font-medium capitalize">{x.kind.replaceAll('_',' ')} · {x.phone}</p><p className="text-slate-500">{x.message}</p></div>
 <div className="flex gap-2"><a className="btn-primary" target="_blank" rel="noreferrer" href={`https://wa.me/${x.phone}?text=${encodeURIComponent(x.message)}`}>Open WhatsApp</a>
 <button className="btn-secondary" onClick={async()=>{await api.whatsappMarkSent(x.id);load();}}>Mark sent</button></div></div>)}</div></section>;
}

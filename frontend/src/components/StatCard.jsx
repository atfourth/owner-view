import React from 'react';

export default function StatCard({ title, value, subtitle, icon: Icon, accent = 'orange' }) {
  const accentClasses = {
    orange: 'bg-emerald-50 text-emerald-700 border-emerald-200',
    emerald: 'bg-emerald-50 text-emerald-700 border-emerald-200',
    sky: 'bg-amber-50 text-amber-700 border-amber-200',
    amber: 'bg-slate-50 text-slate-600 border-slate-200',
  };

  return (
    <div className="card flex items-start justify-between p-5 transition-shadow duration-200 hover:shadow-md">
      <div>
        <p className="text-xs font-medium uppercase tracking-wider text-slate-400">{title}</p>
        <p className="mt-2 text-[28px] font-bold leading-none tracking-tight text-slate-900">{value}</p>
        {subtitle && <p className="mt-1 text-xs text-slate-400">{subtitle}</p>}
      </div>
      {Icon && (
        <div className={`p-3 rounded-xl border ${accentClasses[accent] || accentClasses.orange}`}>
          <Icon className="w-5 h-5" />
        </div>
      )}
    </div>
  );
}

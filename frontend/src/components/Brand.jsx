import React from 'react';

// Single source for the IronPulse brand. Previously there was no logo
// asset at all: every surface used the lucide `Activity` icon plus text,
// and there was no animated loader. BrandMark is the static mark used in
// headers/sidebars (never animated); BrandLoader reuses the same pulse
// path with a draw animation for loading states only.

export function BrandMark({ size = 26, className = '' }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      fill="none"
      aria-hidden="true"
      className={className}
    >
      <rect x="1" y="1" width="30" height="30" rx="8" className="fill-emerald-600" />
      <path
        d="M5 17h5l2.5-7 4 12 2.5-5H27"
        stroke="#fff"
        strokeWidth="2.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function Brand({ size = 26, textClassName = 'text-lg font-bold tracking-tight' }) {
  return (
    <span className="inline-flex items-center gap-2.5">
      <BrandMark size={size} />
      <span className={textClassName}>IronPulse</span>
    </span>
  );
}

export function BrandLoader({ label = 'Loading…' }) {
  return (
    <div role="status" aria-label={label} className="flex flex-col items-center gap-3">
      <svg width="72" height="40" viewBox="0 0 72 40" fill="none" aria-hidden="true">
        <path
          d="M4 22h14l5-14 8 24 5-10h32"
          className="brand-loader-path stroke-emerald-600"
          strokeWidth="3.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          pathLength="64"
        />
      </svg>
      <span className="text-sm font-medium text-slate-500">{label}</span>
    </div>
  );
}

export default Brand;

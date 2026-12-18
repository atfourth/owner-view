import React from 'react';
import { X } from 'lucide-react';

// Shared modal: header and optional footer stay fixed, body scrolls.
// `footer` (optional) renders in an always-visible bar below the body,
// so primary actions never scroll out of reach on short viewports.
export default function Modal({ isOpen, onClose, title, children, footer }) {
  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4">
      <div className="card flex max-h-[calc(100dvh-2rem)] w-full max-w-lg flex-col overflow-hidden">
        <div className="flex shrink-0 items-center justify-between border-b border-slate-800 px-6 pb-4 pt-5">
          <h3 className="text-lg font-semibold text-white">{title}</h3>
          <button
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800"
          >
            <X className="w-5 h-5" />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-6 pb-6 pt-5">{children}</div>
        {footer && (
          <div className="flex shrink-0 justify-end gap-2 border-t border-slate-200 bg-white px-6 py-4">
            {footer}
          </div>
        )}
      </div>
    </div>
  );
}

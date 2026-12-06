// In-app replacements for the browser's prompt()/confirm()/alert().
//
// The 2026-12-06 test report (bug 7, recommendation 6) found that native
// dialogs are unreliable inside the app — a window.prompt closed itself
// before the reason could be typed, which made reversing a journal
// impossible — and that they show no context. These dialogs render inside
// the page, keep errors inline, and never depend on the browser chrome.
import React, { useEffect, useRef, useState } from 'react';

export interface PromptDialogProps {
  open: boolean;
  title: string;
  /** Context shown above the field: what is about to happen and to what. */
  description?: React.ReactNode;
  label: string;
  /** A reason/confirmation value the caller cannot work without. */
  required?: boolean;
  inputType?: 'text' | 'password' | 'number';
  placeholder?: string;
  initialValue?: string;
  confirmLabel?: string;
  /** Validation or service error supplied by the caller, shown in the dialog. */
  error?: string | null;
  busy?: boolean;
  /** Rendered instead of a single-line input (e.g. a textarea for a reason). */
  multiline?: boolean;
  onSubmit: (value: string) => void;
  onCancel: () => void;
}

export const PromptDialog: React.FC<PromptDialogProps> = ({
  open, title, description, label, required, inputType = 'text', placeholder,
  initialValue = '', confirmLabel = 'تأكيد', error, busy, multiline,
  onSubmit, onCancel,
}) => {
  const [value, setValue] = useState(initialValue);
  const [localError, setLocalError] = useState<string | null>(null);
  const firstField = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (open) {
      setValue(initialValue);
      setLocalError(null);
      const t = setTimeout(() => firstField.current?.focus(), 50);
      return () => clearTimeout(t);
    }
  }, [open, initialValue]);

  if (!open) return null;

  const submit = () => {
    const v = value.trim();
    if (required && !v) {
      setLocalError(inputType === 'password' ? 'كلمة المرور إلزامية.' : 'هذا الحقل إلزامي ولا يمكن المتابعة بدونه.');
      return;
    }
    setLocalError(null);
    onSubmit(v);
  };

  const shown = localError || error;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 backdrop-blur-xs p-4 animate-fade-in">
      <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-lg p-6 text-right space-y-3">
        <div className="flex items-center justify-between pb-3 border-b border-slate-200">
          <h3 className="font-bold text-base text-slate-900">{title}</h3>
          <button onClick={onCancel} className="text-slate-400 hover:text-slate-700" aria-label="إغلاق">✕</button>
        </div>

        {description && <div className="text-xs text-slate-600 space-y-1">{description}</div>}

        <div>
          <label className="block text-xs font-bold text-slate-700 mb-1">{label}{required ? ' *' : ''}</label>
          {multiline ? (
            <textarea
              ref={el => { firstField.current = el; }}
              value={value}
              onChange={e => setValue(e.target.value)}
              rows={3}
              placeholder={placeholder}
              className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs"
            />
          ) : (
            <input
              ref={el => { firstField.current = el; }}
              type={inputType}
              value={value}
              onChange={e => setValue(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') submit(); }}
              placeholder={placeholder}
              className="w-full p-2 rounded-xl bg-slate-50 border border-slate-300 text-xs font-mono"
            />
          )}
        </div>

        {shown && (
          <div className="rounded-xl bg-rose-50 border border-rose-200 px-3 py-2 text-[11px] text-rose-800 font-bold whitespace-pre-line">
            {shown}
          </div>
        )}

        <div className="flex justify-end gap-2 pt-3 border-t border-slate-200">
          <button onClick={onCancel} className="px-4 py-2 rounded-xl bg-slate-100 text-slate-700 font-bold text-xs">
            إلغاء
          </button>
          <button
            onClick={submit}
            disabled={busy}
            className="px-5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 disabled:opacity-50 text-white font-bold text-xs shadow-md"
          >
            {busy ? 'جارٍ التنفيذ…' : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
};

export interface ConfirmDialogProps {
  open: boolean;
  title: string;
  message: React.ReactNode;
  confirmLabel?: string;
  danger?: boolean;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export const ConfirmDialog: React.FC<ConfirmDialogProps> = ({
  open, title, message, confirmLabel = 'تأكيد', danger, busy, onConfirm, onCancel,
}) => {
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 backdrop-blur-xs p-4 animate-fade-in">
      <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-lg p-6 text-right space-y-3">
        <div className="flex items-center justify-between pb-3 border-b border-slate-200">
          <h3 className="font-bold text-base text-slate-900">{title}</h3>
          <button onClick={onCancel} className="text-slate-400 hover:text-slate-700" aria-label="إغلاق">✕</button>
        </div>
        <div className="text-xs text-slate-700 whitespace-pre-line">{message}</div>
        <div className="flex justify-end gap-2 pt-3 border-t border-slate-200">
          <button onClick={onCancel} className="px-4 py-2 rounded-xl bg-slate-100 text-slate-700 font-bold text-xs">
            إلغاء
          </button>
          <button
            onClick={onConfirm}
            disabled={busy}
            className={`px-5 py-2 rounded-xl text-white font-bold text-xs shadow-md disabled:opacity-50 ${danger ? 'bg-rose-600 hover:bg-rose-700' : 'bg-slate-900 hover:bg-slate-800'}`}
          >
            {busy ? 'جارٍ التنفيذ…' : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
};

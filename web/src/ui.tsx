import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type InputHTMLAttributes, type ReactNode } from 'react';
import { setLang, useStore, useT } from './store.ts';

const Icon = ({ size = 20, width = 1.8, children }: { size?: number; width?: number; children: ReactNode }) => (
  <svg aria-hidden="true" width={size} height={size} viewBox={size === 24 ? '0 0 24 24' : '0 0 20 20'} fill="none" stroke="currentColor" strokeWidth={width} strokeLinecap="round" strokeLinejoin="round">{children}</svg>
);
export const BackIcon = () => <Icon><path d="M12.5 4L6.5 10l6 6" /></Icon>;
export const NextIcon = () => <Icon size={18}><path d="M7.5 4l6 6-6 6" /></Icon>;
export const DownIcon = () => <Icon size={16} width={2}><path d="M5 7.5l5 5 5-5" /></Icon>;
export const GearIcon = () => <Icon width={1.7}><path d="M3 6h7M14 6h3M3 14h3M10 14h7" /><circle cx="12" cy="6" r="2" /><circle cx="8" cy="14" r="2" /></Icon>;
export const KeyIcon = () => <Icon width={1.7}><circle cx="7" cy="7" r="4" /><path d="M10 10l7 7M14 14l2-2" /></Icon>;
export const MicIcon = () => <Icon width={1.7}><rect x="7.5" y="2.5" width="5" height="9" rx="2.5" /><path d="M4.5 9.5a5.5 5.5 0 0 0 11 0M10 15v2.500" /></Icon>;
export const CameraIcon = () => <Icon size={24}><path d="M3 8.500A1.500 1.500 0 0 1 4.500 7H7l1.700-2.500h6.600L17 7h2.500A1.500 1.500 0 0 1 21 8.500v9a1.500 1.500 0 0 1-1.500 1.500h-15A1.500 1.500 0 0 1 3 17.500z" /><circle cx="12" cy="12.700" r="3.500" /></Icon>;
export const PhotosIcon = () => <Icon width={1.7}><rect x="2.5" y="3.5" width="15" height="13" rx="2" /><circle cx="7" cy="8" r="1.3" /><path d="M3 14.5l4-3.500 2.500 2 3.500-4 4.500 4.500" /></Icon>;
export const Logo = ({ size }: { size: number }) => <img src="/icon.svg" width={size} height={size} alt="" />;

declare const __VERSION__: string;
export function Product() {
  const t = useT();
  return <div className="product"><Logo size={28} /><span><b>BadgeToLead</b><span className="m s">Version {__VERSION__}</span><span className="m s">{t.maker}</span></span></div>;
}

export function Field({ label, hint, ...input }: { label: string; hint?: ReactNode } & InputHTMLAttributes<HTMLInputElement>) {
  const id = useId();
  return (
    <div className="f">
      <label htmlFor={id}>{label}</label>
      <input id={id} className="in" autoComplete="off" {...input} />
      {hint && <div className="m">{hint}</div>}
    </div>
  );
}

export function Select({ label, hint, value, options, onChange }: { label: string; hint?: string; value: string; options: [string, string][]; onChange: (value: string) => void }) {
  const id = useId();
  return (
    <div className="f">
      <label htmlFor={id}>{label}</label>
      <select id={id} className="in" value={value} onChange={(event) => onChange(event.target.value)}>{options.map(([key, name]) => <option key={key} value={key}>{name}</option>)}</select>
      {hint && <div className="m">{hint}</div>}
    </div>
  );
}

export function Switch({ label, hint, on, onChange }: { label: string; hint?: string; on: boolean; onChange: (on: boolean) => void }) {
  const id = useId();
  return (
    <div className="c between">
      <span><span className="lb" id={id}>{label}</span>{hint && <span className="m"><br />{hint}</span>}</span>
      <button type="button" className={`sw ${on ? 'on' : ''}`} role="switch" aria-checked={on} aria-labelledby={id} onClick={() => onChange(!on)}><span /></button>
    </div>
  );
}

/** A button that shows it is working and cannot be pressed twice. */
export function Action({ className = 'b1', work, disabled, children }: { className?: string; work: () => Promise<unknown>; disabled?: boolean; children: ReactNode }) {
  const [busy, setBusy] = useState(false);
  return (
    <button type="button" className={className} disabled={disabled || busy} aria-busy={busy} onClick={async () => {
      setBusy(true);
      try { await work(); } finally { setBusy(false); }
    }}>{children}</button>
  );
}

export function Language() {
  const t = useT();
  const { lang } = useStore();
  return (
    <div className="wrap" role="group" aria-label={t.lang}>
      {([['de', 'Deutsch'], ['en', 'English']] as const).map(([key, name]) => <button key={key} type="button" lang={key} className={`chip ${lang === key ? 'on' : ''}`} aria-pressed={lang === key} onClick={() => setLang(key)}>{name}</button>)}
    </div>
  );
}

export function Toast() {
  const { toast } = useStore();
  return <div role={toast?.bad ? 'alert' : 'status'}>{toast && <div className="toast">{toast.text}</div>}</div>;
}

// ---- Addresses inside the app: "#/lead/…" also makes the back button and the back gesture work ----

// The address of a form with unsaved input. However someone leaves it (arrow, back gesture, another lead),
// the address changes at once, but the form stays on screen until they have decided.
let unsaved: string | null = null;
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((listener) => listener());
addEventListener('hashchange', changed);
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
const leaving = () => unsaved !== null && location.hash !== unsaved;

function guard(address: string | null) {
  unsaved = address;
  changed();
}

/** Ends the protection, after saving or deleting. True if the person was already on the way to another page. */
export function release() {
  const left = leaving();
  guard(null);
  return left;
}

/** Asks what to do with unsaved input before the form disappears. "save" returns true once everything is safe. */
export function AskToSave({ active, title, discard, disabled, save }: { active: boolean; title: string; discard: string; disabled?: boolean; save: () => Promise<unknown> }) {
  const [address] = useState(() => location.hash);
  useLayoutEffect(() => {
    if (!active) return;
    guard(address);
    return () => guard(null);
  }, [active, address]);
  return useSyncExternalStore(subscribe, leaving) ? <Question title={title} discard={discard} disabled={disabled} save={save} /> : null;
}

function Question({ title, discard, disabled, save }: { title: string; discard: string; disabled?: boolean; save: () => Promise<unknown> }) {
  const t = useT();
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => dialog.current?.showModal(), []);
  const stay = () => { if (unsaved !== null) location.hash = unsaved; changed(); };
  return (
    <dialog ref={dialog} className="ask" aria-labelledby={id} onClose={stay} onClick={(event) => event.target === event.currentTarget && stay()}>
      <div className="stack">
        <h2 id={id}>{title}</h2>
        <p className="m">{t.askSave}</p>
        <Action disabled={disabled} work={async () => { if (!(await save())) stay(); }}>{t.save}</Action>
        <button type="button" className="b2" onClick={stay}>{t.keepOn}</button>
        <button type="button" className="b3" onClick={release}>{discard}</button>
      </div>
    </dialog>
  );
}

export const useRoute = () => useSyncExternalStore(subscribe, () => (unsaved ?? location.hash).replace(/^#\/?/, '')).split('/').filter(Boolean).map(decodeURIComponent);
export const go = (path = '') => { location.hash = `/${path}`; };
/** Replaces the current step, so "back" does not return to a form that is done. */
export const goInstead = (path = '') => location.replace(`#/${path}`);

const wide = matchMedia('(min-width: 900px) and (min-height: 500px)');
export const useWide = () => useSyncExternalStore((listener) => (wide.addEventListener('change', listener), () => wide.removeEventListener('change', listener)), () => wide.matches);

/** Keeps the layout inside the area above the on-screen keyboard. iPhones do not shrink the page themselves. */
export function useVisibleHeight() {
  useEffect(() => {
    const view = window.visualViewport;
    if (!view) return;
    const update = () => {
      if (view.scale > 1.01) return;
      document.documentElement.style.setProperty('--visible', `${Math.round(view.height)}px`);
      // Only the phone screens fit themselves above the keyboard. Other pages scroll normally, and iOS moves the field into view.
      if (!document.querySelector('.phone')) return;
      if (view.offsetTop || window.scrollY) window.scrollTo(0, 0);
      const field = document.activeElement;
      if (field instanceof HTMLElement && field.matches('input, textarea')) field.scrollIntoView({ block: 'nearest' });
    };
    update();
    view.addEventListener('resize', update);
    view.addEventListener('scroll', update);
    return () => { view.removeEventListener('resize', update); view.removeEventListener('scroll', update); };
  }, []);
}

export function useLeave(message: string, active: boolean) {
  useEffect(() => {
    if (!active) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); return message; };
    addEventListener('beforeunload', warn);
    return () => removeEventListener('beforeunload', warn);
  }, [message, active]);
}

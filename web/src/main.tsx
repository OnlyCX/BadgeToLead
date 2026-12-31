import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import './style.css';
import { Login, OneTimeLink, Setup } from './entry.tsx';
import {
  Capture, EventPicker, LeadActions, LeadEdit, LeadFacts, LeadItem, leadName, LeadTitle, isLocal, stateText, statusName, StatusSelect, tint, useEvent, useLeads,
} from './leads.tsx';
import { Settings, settingsTitle, useSections } from './settings.tsx';
import { attempt, clearToast, flush, patchLead, startStore, sync, useStore, useT, type Lead, type Status } from './store.ts';
import type { Key } from './i18n.ts';
import { BackIcon, CameraIcon, GearIcon, go, goInstead, Logo, Product, Toast, useRoute, useVisibleHeight, useWide } from './ui.tsx';

const linkToken = () => (/^\/(setup|einladung)\/?$/.test(location.pathname) ? location.hash.slice(1) : '');

function App() {
  const { phase } = useStore();
  const [token, setToken] = useState(linkToken);
  const route = useRoute();
  const wide = useWide();
  useVisibleHeight();
  const path = route.join('/');
  useEffect(() => { clearToast(); scrollTo(0, 0); }, [path]);
  let page = null;
  if (token) page = <OneTimeLink token={token} onDone={() => setToken('')} />;
  else if (phase === 'login') page = <Login />;
  else if (phase === 'app') page = route[0] === 'setup' ? <Setup step={Number(route[1]) || 2} /> : wide ? <Desk route={route} /> : <Phone route={route} />;
  return <>{page}<Toast /></>;
}

function Empty() {
  const t = useT();
  const { data } = useStore();
  const closed = !data!.events.some((event) => !event.archived);
  return <div className="c m center" style={{ padding: '28px 16px' }}>{!closed ? t.noLeads : data!.user.role === 'admin' ? t.noEvAdmin : t.noEvUser}</div>;
}

// ---- Phone ----

function Phone({ route }: { route: string[] }) {
  const t = useT();
  const { data, online } = useStore();
  const { leads, waiting } = useLeads();
  const [event, setEvent] = useEvent();
  const [tab, setTab] = useState<'all' | Status>('all');
  const scroll = useRef(0);
  const [first, id, mode] = route;
  const lead = first === 'lead' ? leads.find((entry) => entry.id === id) : undefined;
  const canCapture = data!.events.some((entry) => !entry.archived);
  const gone = first === 'lead' && !lead;
  useEffect(() => { if (gone) goInstead(); }, [gone]);

  if (first === 'new' && canCapture) {
    return <div className="phone"><SubHead title={t.newLead} up="" /><Capture start={event} /></div>;
  }
  if (lead && mode === 'edit' && !isLocal(lead)) {
    return <div className="phone"><SubHead title={t.edit} up={`lead/${id}`} /><div className="scroll end"><LeadEdit lead={lead} onDone={() => goInstead(`lead/${id}`)} /></div></div>;
  }
  if (lead) {
    return (
      <div className="phone">
        <SubHead title="" up=""><StatusSelect lead={lead} /></SubHead>
        <div className="scroll"><LeadTitle lead={lead} />{lead.note && <div className="c rows"><h2>{t.note}</h2><p className="pre" style={{ paddingBottom: 8 }}>{lead.note}</p></div>}<LeadFacts lead={lead} /></div>
        <div className="foot"><LeadActions lead={lead} /></div>
      </div>
    );
  }
  if (first === 'settings') {
    const path = route.slice(1);
    return <div className="phone"><SubHead title={settingsTitle(t, path)} up={path.length ? ['settings', ...path.slice(0, -1)].join('/') : ''} /><div className="scroll end"><Settings path={path} /></div></div>;
  }

  const shown = leads.filter((entry) => event === 'all' || entry.eventId === event);
  const names = Object.fromEntries(data!.events.map((entry) => [entry.id, entry.name]));
  return (
    <div className="phone">
      <div className="head">
        <div className="grow"><h1>Leads</h1><EventPicker value={event} onChange={(next) => { setEvent(next); setTab('all'); }} /></div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button type="button" className="chip" onClick={() => void sync(true).then(() => flush(true))}>{online ? `● ${t.online}` : `○ ${t.offline}`}{waiting > 0 && ` · ${waiting} ${t.waiting}`}</button>
          <button type="button" className="ic" aria-label={t.settings} onClick={() => go('settings')}><GearIcon /></button>
        </div>
      </div>
      <div className="tabs" role="group" aria-label={t.status}>{(['all', 'new', 'done', 'meet'] as const).map((key) => (
        <button key={key} type="button" className={`chip ${tab === key ? 'on' : ''}`} aria-pressed={tab === key} onClick={() => setTab(key)}>{key === 'all' ? t.all : statusName(t, key)} {shown.filter((entry) => key === 'all' || entry.status === key).length}</button>
      ))}</div>
      <div className="scroll list" ref={(element) => { if (element) element.scrollTop = scroll.current; }} onScroll={(change) => { scroll.current = change.currentTarget.scrollTop; }}>
        {!shown.length && <Empty />}
        {shown.filter((entry) => tab === 'all' || entry.status === tab).map((entry) => <LeadItem key={entry.id} lead={entry} event={event === 'all' ? names[entry.eventId] : undefined} />)}
      </div>
      <div className="foot"><button type="button" className="b1" style={{ minHeight: 60 }} disabled={!canCapture} onClick={() => go('new')}><CameraIcon />{t.shoot}</button></div>
    </div>
  );
}

function SubHead({ title, up, children }: { title: string; up: string; children?: React.ReactNode }) {
  const t = useT();
  return <div className="sub-head"><button type="button" className="ic" aria-label={t.back} onClick={() => go(up)}><BackIcon /></button><h1 className="grow">{title}</h1>{children}</div>;
}

// ---- Laptop ----

const DASH: Record<Status, string> = { new: '0 12.6', done: '6.3 12.6', meet: '12.6 12.6' };

function Desk({ route }: { route: string[] }) {
  const t = useT();
  const { data, lang } = useStore();
  const { leads } = useLeads();
  const [event, setEvent] = useEvent();
  const [query, setQuery] = useState('');
  const [over, setOver] = useState<Status | ''>('');
  const sections = useSections();
  const [first, id, mode] = route;

  if (first === 'settings') {
    const path = route.length > 1 ? route.slice(1) : [sections[0]];
    return (
      <div className="desk desk-set">
        <nav aria-label={t.settings}><button type="button" className="b2" onClick={() => go()}><BackIcon />Leads</button>{sections.map((key) => <button key={key} type="button" className={`nav ${path[0] === key ? 'on' : ''}`} aria-current={path[0] === key ? 'page' : undefined} onClick={() => go(`settings/${key}`)}>{t[`m_${key}` as Key]}</button>)}<Product /></nav>
        <main><h1>{settingsTitle(t, path)}</h1><Settings path={path} wide /></main>
      </div>
    );
  }

  const inEvent = leads.filter((lead) => event === 'all' || lead.eventId === event);
  const needle = query.trim().toLowerCase();
  const shown = needle ? inEvent.filter((lead) => `${lead.first} ${lead.last} ${lead.company}`.toLowerCase().includes(needle)) : inEvent;
  const lead = (first === 'lead' && leads.find((entry) => entry.id === id)) || shown[0];
  const names = Object.fromEntries(data!.events.map((entry) => [entry.id, entry.name]));
  const drop = (status: Status, dropped: string) => {
    setOver('');
    const moved = leads.find((entry) => entry.id === dropped);
    if (!moved || isLocal(moved)) return;
    goInstead(`lead/${dropped}`);
    if (moved.status !== status) void attempt(() => patchLead(dropped, { status }));
  };
  const csv = `/api/leads.csv?${new URLSearchParams({ lang, ...(event !== 'all' && { event }) })}`;
  return (
    <div className="desk">
      <div className="desk-top">
        <div><Logo size={36} /><h1>Leads</h1><EventPicker value={event} onChange={(next) => { setEvent(next); go(); }} /></div>
        <div>
          <input className="in" type="search" aria-label={t.search} placeholder={t.search} value={query} onChange={(change) => setQuery(change.target.value)} />
          <button type="button" className="b2" disabled={!data!.events.some((entry) => !entry.archived)} onClick={() => go('new')}>{t.newLead}</button>
          <a className="b2" href={csv} download>{t.csv}</a>
          <button type="button" className="ic" aria-label={t.settings} onClick={() => go('settings')}><GearIcon /></button>
        </div>
      </div>
      <div className="desk-main">
        <div className="cols">{(['new', 'done', 'meet'] as const).map((status) => {
          const items = shown.filter((entry) => entry.status === status);
          return (
            <section key={status} className={`col ${over === status ? 'over' : ''}`} aria-label={statusName(t, status)}
              onDragOver={(drag) => { drag.preventDefault(); setOver(status); }} onDragLeave={(drag) => { if (!drag.currentTarget.contains(drag.relatedTarget as Node | null)) setOver(''); }}
              onDrop={(drag) => { drag.preventDefault(); drop(status, drag.dataTransfer.getData('text/plain')); }}>
              <header>
                <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6.500" fill="none" stroke="#6B35C9" strokeWidth="2" /><circle cx="8" cy="8" r="2" fill="none" stroke="#6B35C9" strokeWidth="4" strokeDasharray={DASH[status]} transform="rotate(-90 8 8)" /></svg>
                <h2>{statusName(t, status)}</h2><span className="m">{items.length}</span>
              </header>
              {items.map((entry) => <Card key={entry.id} lead={entry} on={entry.id === lead?.id} event={event === 'all' ? names[entry.eventId] : undefined} />)}
            </section>
          );
        })}</div>
        <aside className="side" aria-label={t.selLead}>
          {first === 'new' && data!.events.some((entry) => !entry.archived)
            ? <><h2 style={{ fontSize: '1.375rem' }}>{t.newLead}</h2><Capture start={event} /><button type="button" className="b2" onClick={() => goInstead()}>{t.cancel}</button></>
            : !lead ? <Empty /> : mode === 'edit' && !isLocal(lead)
            ? <><h2 style={{ fontSize: '1.375rem' }}>{t.edit}</h2><LeadEdit key={lead.id} lead={lead} onDone={() => goInstead(`lead/${lead.id}`)} /><button type="button" className="b2" onClick={() => goInstead(`lead/${lead.id}`)}>{t.cancel}</button></>
            : <><LeadTitle lead={lead} /><div className="f"><label htmlFor="status">{t.status}</label><StatusSelect id="status" lead={lead} /></div><QuickNote key={lead.id} lead={lead} /><LeadFacts key={`facts-${lead.id}`} lead={lead} /><LeadActions key={`do-${lead.id}`} lead={lead} /></>}
        </aside>
      </div>
    </div>
  );
}

function Card({ lead, on, event }: { lead: Lead; on: boolean; event?: string }) {
  const t = useT();
  const name = leadName(t, lead);
  const state = stateText(t, lead);
  return (
    <button type="button" draggable={!isLocal(lead)} className={`card ${on ? 'sel' : ''}`} aria-pressed={on} onClick={() => go(`lead/${lead.id}`)} onDragStart={(drag) => { drag.dataTransfer.setData('text/plain', lead.id); drag.dataTransfer.effectAllowed = 'move'; }}>
      <span className="tagtop" aria-hidden="true"><span className="mini"><span style={{ background: tint(lead.id) }} /><span>{name}</span><span>{lead.company}</span></span></span>
      <span className="body"><b>{name}</b>{(lead.first || lead.last) && <span className="m">{lead.company}</span>}{event && <span className="s accent">{event}</span>}{lead.note && <span className="note">{lead.note}</span>}{state && <span className="warn">{state}</span>}</span>
    </button>
  );
}

/** Saves when the field is left. New text from the server only appears while nothing is being typed. */
function QuickNote({ lead }: { lead: Lead }) {
  const t = useT();
  const [draft, setDraft] = useState<string | null>(null);
  const base = useRef('');
  const save = async () => {
    if (draft !== null && draft !== lead.note && !(await attempt(() => patchLead(lead.id, { note: draft, noteBase: base.current }).then(() => true)))) return;
    setDraft(null);
  };
  return <div className="f"><label htmlFor="note">{t.note}</label><textarea id="note" className="in" readOnly={isLocal(lead)} value={draft ?? lead.note} onChange={(event) => { if (draft === null) base.current = lead.note; setDraft(event.target.value); }} onBlur={save} /></div>;
}

void startStore();
createRoot(document.getElementById('root')!).render(<App />);
if ('serviceWorker' in navigator && import.meta.env.PROD) void navigator.serviceWorker.register('/sw.js');

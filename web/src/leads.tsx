import { useEffect, useMemo, useRef, useState, type ChangeEvent, type ReactNode } from 'react';
import { errorText, type Key, type Texts } from './i18n.ts';
import { preparePhoto, useVoice } from './media.ts';
import {
  api, attempt, dropDraft, dropQueued, loadDraft, saveDraft, enqueue, flush, getState, type Contact, myQueue, patchLead, say, sync, useStore, useT, type FairEvent, type Fact, type Lead, type Status,
} from './store.ts';
import { Action, AskToSave, CameraIcon, DownIcon, Field, go, goInstead, MicIcon, PhotosIcon, release } from './ui.tsx';

const STATUSES: Status[] = ['new', 'done', 'meet'];
const TINTS = ['#6B35C9', '#2456B8', '#D9822B', '#1D1629'];
export const statusName = (t: Texts, status: Status) => t[`s_${status}`];
export const leadName = (t: Texts, lead: Lead) => `${lead.first} ${lead.last}`.trim() || lead.company || lead.email || lead.phone || (lead.hasPhoto ? t.newPhoto : t.newLead);
export const tint = (id: string) => TINTS[[...id].reduce((sum, char) => sum + char.charCodeAt(0), 0) % TINTS.length];
export const fieldName = (t: Texts, field: { key: string; label: string; builtin: boolean }) => (field.builtin ? (t as Record<string, string>)[field.key] ?? field.label : field.label);

export function stateText(t: Texts, lead: Lead) {
  if (lead.state === 'queue') return t.st_queue;
  if (lead.state === 'reject') return t.st_reject;
  if (lead.state === 'read') return lead.unread ? t.st_read : t.st_readNote;
  if (lead.state === 'find') return t.st_find;
  if (lead.state === 'err') return lead.unread ? t.st_errRead : lead.company ? t.st_err : t.st_errNote;
  if (lead.voice) return lead.voice === 'failed' ? t.st_voiceErr : t.st_voice;
  return '';
}

export function dates(lang: string, event: FairEvent) {
  if (!event.from) return '';
  const day = (value: string) => new Date(`${value}T12:00`);
  const format = new Intl.DateTimeFormat(lang, { day: 'numeric', month: 'short', year: 'numeric' });
  return event.to > event.from ? format.formatRange(day(event.from), day(event.to)) : format.format(day(event.from));
}

function when(lang: string, t: Texts, time: number, long = false) {
  const date = new Date(time);
  const clock = date.toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit' });
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  if (time >= start.getTime()) return long ? `${t.today}, ${clock}` : clock;
  if (time >= start.getTime() - 86_400_000) return long ? `${t.yest}, ${clock}` : t.yest;
  return date.toLocaleDateString(lang, { day: 'numeric', month: 'short', ...(long && { year: 'numeric' }) }) + (long ? `, ${clock}` : '');
}

const NOBODY: Contact = { first: '', last: '', company: '', position: '', email: '', phone: '' };

/** Leads from the server plus those still waiting on this phone. */
export function useLeads() {
  const state = useStore();
  const queue = myQueue(state);
  const leads = useMemo(() => {
    const known = new Set(state.data?.leads.map((lead) => lead.id));
    const waiting = queue.filter((item) => !known.has(item.id)).map((item): Lead => ({
      id: item.id, eventId: item.eventId, status: 'new', ...(item.contact ?? NOBODY), note: item.note, manual: [], fromNote: [], facts: {},
      state: item.error ? 'reject' : 'queue', error: item.error ?? '', hasPhoto: !!item.photo, unread: !!item.photo, voice: item.audio ? 'pending' : '', by: state.data?.user.name ?? '', capturedAt: item.capturedAt,
    }));
    return [...waiting, ...(state.data?.leads ?? [])].sort((a, b) => b.capturedAt - a.capturedAt);
  }, [state.data, state.queue]);
  return { leads, waiting: queue.length };
}

// ---- Which event is shown. Everyone chooses for themselves, on each device. ----

const eventKey = () => `event:${getState().data?.user.id}`;
export function useEvent(): [string, (id: string) => void] {
  const { data } = useStore();
  const [, redraw] = useState(0);
  const stored = localStorage.getItem(eventKey());
  const today = new Date().toLocaleDateString('sv');
  const open = data?.events.filter((event) => !event.archived) ?? [];
  const usual = open.find((event) => event.from && event.from <= today && event.to >= today) ?? open.find((event) => event.from >= today) ?? open.at(-1);
  const current = stored === 'all' || data?.events.some((event) => event.id === stored) ? stored! : usual?.id ?? 'all';
  return [current, (id) => { localStorage.setItem(eventKey(), id); redraw((n) => n + 1); }];
}

export function EventPicker({ value, onChange, field }: { value: string; onChange: (id: string) => void; field?: boolean }) {
  const t = useT();
  const { data, lang } = useStore();
  const { leads } = useLeads();
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const events = (data?.events ?? []).filter((event) => !field || !event.archived || event.id === value);
  const close = () => { setOpen(false); button.current?.focus(); };
  const pick = (id: string) => { close(); onChange(id); };
  const name = value === 'all' ? t.allEv : data?.events.find((event) => event.id === value)?.name ?? '–';
  return (
    <div className="pick" onKeyDown={(event) => event.key === 'Escape' && open && close()}>
      <button ref={button} type="button" className={field ? 'in pick-field' : 'pick-head'} aria-expanded={open} aria-label={`${t.ev}: ${name}`} onClick={() => setOpen(!open)}><span className="line" style={{ margin: 0, fontSize: 'inherit' }}>{name}</span><DownIcon /></button>
      {open && <>
        <button type="button" className="veil" aria-label={t.close} tabIndex={-1} onClick={close} />
        <div className={`menu ${field ? 'full' : ''}`}>
          {!field && <button type="button" className={`nav ${value === 'all' ? 'on' : ''}`} aria-pressed={value === 'all'} onClick={() => pick('all')}><span>{t.allEv}</span><span className="m">{leads.length}</span></button>}
          {events.map((event) => (
            <button type="button" key={event.id} className={`nav ${value === event.id ? 'on' : ''}`} aria-pressed={value === event.id} onClick={() => pick(event.id)}>
              <span><span>{event.name}</span><span className="m s">{[dates(lang, event), event.archived && t.archived].filter(Boolean).join(', ')}</span></span>
              {!field && <span className="m">{leads.filter((lead) => lead.eventId === event.id).length}</span>}
            </button>
          ))}
          {!field && data?.user.role === 'admin' && <button type="button" className="nav new" onClick={() => { setOpen(false); go('settings/events/new'); }}>+ {t.newEv}</button>}
        </div>
      </>}
    </div>
  );
}

// ---- List on the phone ----

export function LeadItem({ lead, event }: { lead: Lead; event?: string }) {
  const t = useT();
  const { lang } = useStore();
  const state = stateText(t, lead);
  return (
    <button type="button" className="li lead" onClick={() => go(`lead/${lead.id}`)}>
      <span className="badge" aria-hidden="true"><i /><span><span style={{ background: tint(lead.id) }} /><span>{`${lead.first[0] ?? ''}${lead.last[0] ?? ''}` || lead.company[0] || '…'}</span></span></span>
      <span className="grow">
        <span className="top"><b>{leadName(t, lead)}</b><span className="m s">{when(lang, t, lead.capturedAt)}</span></span>
        {(lead.first || lead.last) && <span className="m">{lead.company}</span>}
        {event && <span className="s accent">{event}</span>}
        {lead.note && <span className="line">{lead.note}</span>}
        {state && <span className="warn">{state}</span>}
      </span>
    </button>
  );
}

// ---- Capture ----

export function Capture({ start }: { start: string }) {
  const t = useT();
  const { data, online } = useStore();
  const open = data?.events.filter((event) => !event.archived) ?? [];
  const [eventId, setEventId] = useState(open.some((event) => event.id === start) ? start : open.at(-1)?.id ?? '');
  const [photo, setPhoto] = useState<Blob | null>(null);
  const [reading, setReading] = useState(false);
  const [note, setNote] = useState('');
  const [contact, setContact] = useState(NOBODY);
  const typed = Object.values(contact).some((value) => value.trim());
  const voice = useVoice((text) => setNote((old) => (old.trim() ? `${old.trim()} ${text}` : text)));
  const preview = useMemo(() => (photo ? URL.createObjectURL(photo) : ''), [photo]);
  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview); }, [preview]);

  // The camera can push the app out of memory, and a login can expire: the unfinished lead is kept on the device.
  const [restored, setRestored] = useState(false);
  useEffect(() => {
    void loadDraft().then((draft) => {
      if (draft) {
        setPhoto((now) => now ?? (draft.photo ? new Blob([draft.photo], { type: 'image/jpeg' }) : null));
        setNote((now) => now || draft.note);
        if (draft.contact) setContact(draft.contact);
      }
      setRestored(true);
    });
    return () => { if (getState().phase === 'app') void dropDraft(); };
  }, []);
  useEffect(() => { if (restored && (photo || note || typed)) void saveDraft(photo, note, contact); }, [restored, photo, note, contact]);

  const choose = async (file?: File) => {
    if (!file) return;
    setReading(true);
    await attempt(async () => setPhoto(await preparePhoto(file)));
    setReading(false);
  };

  const save = () => attempt(async () => {
    const audio = await voice.take();
    await enqueue({
      id: crypto.randomUUID(), userId: data!.user.id, eventId, note: note.trim(), capturedAt: Date.now(),
      contact: Object.fromEntries(Object.entries(contact).map(([key, value]) => [key, value.trim()])) as Contact,
      ...(photo && { photo: await photo.arrayBuffer() }),
      ...(audio && { audio: await audio.arrayBuffer(), audioType: audio.type }),
    });
    const [key, shown] = [eventKey(), localStorage.getItem(eventKey())];
    if (shown !== 'all') localStorage.setItem(key, eventId);
    if (!release()) goInstead();
    return true;
  });

  const clock = `${Math.floor(voice.seconds / 60)}:${String(voice.seconds % 60).padStart(2, '0')}`;
  const later = voice.mode === 'later';
  const noted = !!note.trim() || voice.mode !== 'idle';
  const picked = (event: ChangeEvent<HTMLInputElement>) => { void choose(event.target.files?.[0]); event.target.value = ''; };
  const input = (key: keyof Contact, extra = {}) => <Field label={t[key]} value={contact[key]} maxLength={300} onChange={(event) => setContact((old) => ({ ...old, [key]: event.target.value }))} {...extra} />;
  return <>
    <div className="scroll">
      <label className="shoot">
        {photo ? <img src={preview} alt={t.photoOf} /> : <><CameraIcon />{reading ? '…' : t.takePhoto}<small>{t.takeHint}</small></>}
        {photo && <span className="chip">{t.again}</span>}
        <input type="file" accept="image/*" capture="environment" aria-label={photo ? t.again : t.takePhoto} onChange={picked} />
      </label>
      {/* Without "capture" the phone offers its photo library. The camera app itself has no way to get there. */}
      <label className="b2 pick"><PhotosIcon />{t.fromLibrary}<input type="file" accept="image/*" onChange={picked} /></label>
      <div className="f"><div className="lb">{t.ev}</div><EventPicker field value={eventId} onChange={setEventId} /></div>
      <div className="f"><label htmlFor="about">{t.about}</label><textarea id="about" className="in" value={note} onChange={(event) => setNote(event.target.value)} /></div>
      {data?.stt && typeof MediaRecorder !== 'undefined' && <>
        <button type="button" className={`b2 ${voice.mode === 'on' ? 'rec' : ''}`} aria-pressed={voice.mode === 'on'} disabled={voice.mode === 'work'} onClick={voice.toggle}><MicIcon />{voice.mode === 'on' ? `${t.micStop} · ${clock}` : later ? t.micAgain : t.mic}</button>
        <div className="m" role="status">{{ idle: '', on: t.micRec, work: t.micWork, later: t.micLater }[voice.mode]}</div>
      </>}
      <div><h2 className="lb">{t.byHand}</h2><p className="m">{photo ? t.byHandPhoto : t.byHandHint}</p></div>
      <div className="two">{input('first')}{input('last')}</div>
      {input('company')}{input('position')}
      {input('email', { type: 'email', autoCapitalize: 'none' })}{input('phone', { type: 'tel' })}
    </div>
    <div className="foot"><div className="m center">{!online ? t.hintOff : photo ? t.hintOn : typed ? t.hintTyped : noted ? t.hintNote : t.hintNeed}</div><Action work={save} disabled={(!photo && !typed && !noted) || !eventId || reading}>{t.save}</Action></div>
    <AskToSave active={!!photo || typed || noted || reading} title={t.askLead} discard={t.askDelete} disabled={!eventId || reading} save={save} />
  </>;
}

// ---- One lead ----

export function StatusSelect({ lead, id }: { lead: Lead; id?: string }) {
  const t = useT();
  return (
    <select id={id} className="in" aria-label={t.status} value={lead.status} disabled={isLocal(lead)} onChange={(event) => attempt(() => patchLead(lead.id, { status: event.target.value as Status }))}>
      {STATUSES.map((status) => <option key={status} value={status}>{statusName(t, status)}</option>)}
    </select>
  );
}

export const isLocal = (lead: Lead) => lead.state === 'queue' || lead.state === 'reject';

export function LeadTitle({ lead }: { lead: Lead }) {
  const t = useT();
  const { data, lang } = useStore();
  const event = data?.events.find((entry) => entry.id === lead.eventId)?.name;
  return (
    <div className="title">
      <h2>{leadName(t, lead)}</h2>
      {(lead.first || lead.last) && <div>{lead.company}</div>}
      <p className="m">{[event, when(lang, t, lead.capturedAt, true), `${t.by} ${lead.by}`].filter(Boolean).join(', ')}</p>
    </div>
  );
}

function Photo({ lead }: { lead: Lead }) {
  const t = useT();
  const { queue } = useStore();
  const [big, setBig] = useState(false);
  const local = queue.find((item) => item.id === lead.id)?.photo;
  const url = useMemo(() => (local ? URL.createObjectURL(new Blob([local], { type: 'image/jpeg' })) : ''), [local]);
  useEffect(() => () => { if (url) URL.revokeObjectURL(url); }, [url]);
  if (!lead.hasPhoto) return null;
  return <button type="button" className={`photo ${big ? 'big' : ''}`} aria-expanded={big} onClick={() => setBig(!big)}><img src={url || `/api/leads/${lead.id}/photo`} alt={t.photoOf} loading="lazy" /></button>;
}

function Source({ fact }: { fact?: Fact }) {
  const t = useT();
  if (!fact) return <span className="tag x">{t.none}</span>;
  const name = { website: t.website, imprint: t.imprint, search: t.websearch, estimated: t.estimated, manual: t.manual }[fact.source];
  if (fact.url) return <a className="tag" href={fact.url} target="_blank" rel="noopener noreferrer" title={fact.url} aria-label={`${name}, ${t.openSource}`}>{name}</a>;
  return <span className={`tag ${fact.source === 'estimated' ? 'g' : ''}`}>{name}</span>;
}

const Row = ({ name, value, children }: { name: string; value?: ReactNode; children: ReactNode }) => (
  <div className="row"><div><div className="m s">{name}</div><div className="v">{value || '–'}</div></div>{children}</div>
);

export function LeadFacts({ lead }: { lead: Lead }) {
  const t = useT();
  const { data } = useStore();
  const fields = data?.fields.filter((field) => field.enabled) ?? [];
  const read = !!(lead.first || lead.last || lead.company || lead.position || lead.email || lead.phone);
  const heard = (['first', 'last', 'company'] as const).some((key) => lead.fromNote.includes(key) && !lead.manual.includes(key));
  const retry = () => attempt(async () => { await api('POST', `/leads/${lead.id}/retry`); await sync(true); });
  const contact = (key: 'position' | 'email' | 'phone') => {
    const value = lead[key];
    const href = key === 'email' ? `mailto:${encodeURIComponent(value).replace('%40', '@')}` : key === 'phone' ? `tel:${value.replace(/[^\d+]/g, '')}` : '';
    return (
      <Row key={key} name={t[key]} value={value && (href ? <a href={href}>{value}</a> : value)}>
        {(value || lead.hasPhoto) && <span className={`tag ${value ? '' : 'x'}`}>{!value ? t.none : lead.manual.includes(key) ? t.manual : lead.fromNote.includes(key) ? t.note : t.photo}</span>}
      </Row>
    );
  };
  return <>
    {(lead.state === 'read' || lead.state === 'find' || lead.state === 'queue') && <div className="c m busy" role="status">{stateText(t, lead)}</div>}
    {lead.state === 'reject' && <div className="c stack problem"><div>{errorText(t, lead.error)}</div><Action className="b2" work={() => flush(true)}>{t.retry}</Action></div>}
    {lead.state === 'err' && <div className="c stack problem"><div>{lead.unread ? t.errRead : lead.company ? t.errFind : t.errNote}</div><div className="m">{errorText(t, lead.error)}</div><Action className="b2" work={retry}>{t.retry}</Action></div>}
    {!isLocal(lead) && lead.voice === 'pending' && <div className="c m busy" role="status">{t.st_voice}</div>}
    {lead.voice === 'failed' && <div className="c stack problem"><div>{t.errVoice}</div><audio controls preload="none" src={`/api/leads/${lead.id}/audio`} /><Action className="b2" work={retry}>{t.retry}</Action></div>}
    <Photo lead={lead} />
    {heard && <div className="c m">{t.heard}</div>}
    {read && <div className="c rows"><h2>{lead.hasPhoto ? t.contact : t.contactPlain}</h2>{(['position', 'email', 'phone'] as const).map(contact)}</div>}
    {(lead.state === 'ok' || Object.keys(lead.facts).length > 0) && fields.length > 0 && (
      <div className="c rows"><h2>{t.auto}</h2>{fields.map((field) => <Row key={field.key} name={fieldName(t, field)} value={lead.facts[field.key]?.value}><Source fact={lead.facts[field.key]} /></Row>)}</div>
    )}
  </>;
}

export function LeadActions({ lead }: { lead: Lead }) {
  const t = useT();
  if (isLocal(lead)) return <DeleteLead lead={lead} />;
  const follow = () => attempt(async () => {
    await patchLead(lead.id, { status: lead.status === 'meet' ? 'meet' : 'done' });
    if (lead.email) location.href = `mailto:${encodeURIComponent(lead.email).replace('%40', '@')}`;
    else say(t.noMail);
  });
  return <div className="pair" style={{ display: 'flex', gap: 10 }}><Action className="b1 grow" work={follow}>{t.follow}</Action><button type="button" className="b2 grow" onClick={() => go(`lead/${lead.id}/edit`)}>{t.edit}</button></div>;
}

function DeleteLead({ lead }: { lead: Lead }) {
  const t = useT();
  const [sure, setSure] = useState(false);
  const remove = async () => {
    if (!sure) return setSure(true);
    await attempt(async () => {
      if (isLocal(lead)) await dropQueued(lead.id);
      else { await api('DELETE', `/leads/${lead.id}`); await sync(true); }
      release();
      goInstead();
      say(t.deleted);
    });
  };
  return <Action className="b3" work={remove}>{sure ? t.del2 : t.del}</Action>;
}

const EDITABLE = ['first', 'last', 'company', 'position', 'email', 'phone'] as const;

export function LeadEdit({ lead, onDone }: { lead: Lead; onDone: () => void }) {
  const t = useT();
  const { data } = useStore();
  const fields = data?.fields.filter((field) => field.enabled) ?? [];
  const [form, setForm] = useState(() => Object.fromEntries([...EDITABLE, 'note', 'eventId'].map((key) => [key, lead[key as 'first']])) as Record<(typeof EDITABLE)[number] | 'note' | 'eventId', string>);
  const [facts, setFacts] = useState<Record<string, string>>(() => Object.fromEntries(fields.map((field) => [field.key, lead.facts[field.key]?.value ?? ''])));
  // Compared with what was shown at the start: values that arrived while the form was open are not touched.
  const [start] = useState({ form, facts });
  const change = (key: keyof typeof form) => (value: string) => setForm((old) => ({ ...old, [key]: value }));
  const input = (key: (typeof EDITABLE)[number], extra = {}) => <Field label={t[key as Key]} value={form[key]} maxLength={300} onChange={(event) => change(key)(event.target.value)} {...extra} />;

  const edited = Object.entries(form).some(([key, value]) => value !== start.form[key as 'note']) || Object.entries(facts).some(([key, value]) => value.trim() !== (start.facts[key] ?? ''));

  const save = () => attempt(async () => {
    // Only what was really changed is sent. A colleague's or the research's newer values stay.
    const patch: Parameters<typeof patchLead>[1] = {};
    for (const key of [...EDITABLE, 'note', 'eventId'] as const) if (form[key] !== start.form[key]) patch[key] = form[key];
    if (patch.note !== undefined) patch.noteBase = start.form.note;
    const changed = Object.entries(facts).filter(([key, value]) => value.trim() !== (start.facts[key] ?? ''));
    if (changed.length) patch.facts = Object.fromEntries(changed);
    if (Object.keys(patch).length) await patchLead(lead.id, patch);
    if (!release()) onDone();
    say(t.saved);
    return true;
  });

  return <>
    <div className="f"><div className="lb">{t.ev}</div><EventPicker field value={form.eventId} onChange={change('eventId')} /></div>
    <div className="two">{input('first')}{input('last')}</div>
    {input('company')}{input('position')}
    {input('email', { type: 'email', autoCapitalize: 'none' })}{input('phone', { type: 'tel' })}
    <div className="f"><label htmlFor="edit-note">{t.note}</label><textarea id="edit-note" className="in" value={form.note} onChange={(event) => change('note')(event.target.value)} /></div>
    {fields.length > 0 && <><h2 className="lb">{t.auto}</h2><div className="two">{fields.map((field) => <Field key={field.key} label={fieldName(t, field)} value={facts[field.key] ?? ''} maxLength={300} onChange={(event) => setFacts((old) => ({ ...old, [field.key]: event.target.value }))} />)}</div></>}
    <Action work={save}>{t.save}</Action>
    <DeleteLead lead={lead} />
    <AskToSave active={edited} title={t.askEdit} discard={t.askDiscard} save={save} />
  </>;
}

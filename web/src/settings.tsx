import { useCallback, useEffect, useState } from 'react';
import { errorText, type Key } from './i18n.ts';
import { dates, fieldName, useEvent, useLeads } from './leads.tsx';
import { addPasskey, api, attempt, fresh, myQueue, say, signOut, sync, useStore, useT, type FairEvent } from './store.ts';
import { Action, BackIcon, Field, go, goInstead, Language, NextIcon, Product, Select, Switch } from './ui.tsx';

export const SECTIONS = ['events', 'prompt', 'providers', 'users', 'general'] as const;
export const useSections = () => (useStore().data?.user.role === 'admin' ? SECTIONS : (['general'] as const));

/** Loads something from the server for one screen. */
function useLoad<T>(path: string): [T | null, () => Promise<void>] {
  const [value, setValue] = useState<T | null>(null);
  const load = useCallback(async () => { await attempt(async () => setValue(await api<T>('GET', path))); }, [path]);
  useEffect(() => { void load(); }, [load]);
  return [value, load];
}

export function settingsTitle(t: ReturnType<typeof useT>, [section = '', id = '']: string[]) {
  if (section === 'events' && id) return id === 'new' ? t.newEv : t.ev;
  if (section === 'users' && id === 'new') return t.addUser;
  return section ? t[`m_${section}` as Key] : t.settings;
}

export function Settings({ path: [section, id], wide }: { path: string[]; wide?: boolean }) {
  const t = useT();
  const allowed = useSections() as readonly string[];
  if (!section) {
    return <>{allowed.map((key) => (
      <button key={key} type="button" className="li" onClick={() => go(`settings/${key}`)}><span><b>{t[`m_${key}` as Key]}</b><span className="m">{t[`m_${key}2` as Key]}</span></span><NextIcon /></button>
    ))}<Product /></>;
  }
  if (!allowed.includes(section)) return null;
  return <>
    {wide && id && <button type="button" className="b2" style={{ alignSelf: 'flex-start' }} onClick={() => go(`settings/${section}`)}><BackIcon />{t.back}</button>}
    {section === 'events' && (id ? <EventForm key={id} id={id} /> : <Events />)}
    {section === 'prompt' && <PromptAndFields />}
    {section === 'providers' && (id ? <ProviderPage key={id} id={id} /> : <Providers />)}
    {section === 'users' && (id === 'new' ? <NewUser /> : <Users />)}
    {section === 'general' && <General />}
  </>;
}

// ---- Events ----

function Events() {
  const t = useT();
  const { data, lang } = useStore();
  const { leads } = useLeads();
  return <>
    <p className="m">{t.evIntro}</p>
    {data!.events.map((event) => (
      <button key={event.id} type="button" className="li" onClick={() => go(`settings/events/${event.id}`)}>
        <span><b>{event.name}</b><span className="m">{dates(lang, event)}</span><span className="m">{leads.filter((lead) => lead.eventId === event.id).length} Leads</span></span>
        <span className={`tag ${event.archived ? 'x' : ''}`}>{event.archived ? t.archived : t.active}</span>
      </button>
    ))}
    <button type="button" className="b1" onClick={() => go('settings/events/new')}>{t.newEv}</button>
  </>;
}

function EventForm({ id }: { id: string }) {
  const t = useT();
  const { data } = useStore();
  const { leads } = useLeads();
  const [, choose] = useEvent();
  const old = data!.events.find((event) => event.id === id);
  const [form, setForm] = useState<Omit<FairEvent, 'id'>>({ name: old?.name ?? '', from: old?.from ?? '', to: old?.to ?? '', archived: old?.archived ?? false });
  const change = (patch: Partial<typeof form>) => setForm((value) => ({ ...value, ...patch }));
  const save = () => attempt(async () => {
    if (old) await api('PUT', `/events/${id}`, form);
    else choose((await api<{ id: string }>('POST', '/events', form)).id);
    await sync(true);
    goInstead(old ? 'settings/events' : '');
    say(t.saved);
  });
  const remove = () => attempt(async () => {
    await api('DELETE', `/events/${id}`);
    await sync(true);
    goInstead('settings/events');
  });
  const used = leads.some((lead) => lead.eventId === id);
  if (!old && id !== 'new') return null;
  return <>
    <Field label={t.name} value={form.name} maxLength={100} onChange={(event) => change({ name: event.target.value })} />
    <div className="two">
      <Field label={t.from} type="date" value={form.from} onChange={(event) => change({ from: event.target.value, ...(!form.to && { to: event.target.value }) })} />
      <Field label={t.to} type="date" value={form.to} min={form.from} onChange={(event) => change({ to: event.target.value })} />
    </div>
    {old && <Switch label={t.archive} hint={t.archHint} on={form.archived} onChange={(archived) => change({ archived })} />}
    <Action work={save}>{t.save}</Action>
    {old && (used ? <p className="m">{t.delEvNo}</p> : <Action className="b3" work={remove}>{t.delEv}</Action>)}
  </>;
}

// ---- Prompt and fields ----

function PromptAndFields() {
  const t = useT();
  const { data } = useStore();
  const [settings] = useLoad<{ prompt: string }>('/settings');
  const [prompt, setPrompt] = useState<string | null>(null);
  const [name, setName] = useState('');
  const text = prompt ?? settings?.prompt ?? '';
  const own = data!.fields.filter((field) => !field.builtin);
  const add = () => attempt(async () => {
    await api('POST', '/fields', { label: name });
    setName('');
    await sync(true);
  });
  return <>
    <div className="f">
      <label htmlFor="prompt">{t.prompt}</label>
      <textarea id="prompt" className="in" style={{ minHeight: 206 }} maxLength={8000} value={text} disabled={!settings} onChange={(event) => setPrompt(event.target.value)} />
      <div className="m">{t.promptHint}</div>
      <Action className="b2" disabled={!settings || !text.trim() || text === settings.prompt && prompt === null} work={() => attempt(async () => { await api('PUT', '/settings', { prompt: text }); say(t.saved); })}>{t.save}</Action>
    </div>
    <div className="f">
      <h2 className="lb">{t.fields}</h2>
      <div className="wrap">{data!.fields.map((field) => (
        <button key={field.key} type="button" className={`chip ${field.enabled ? 'on' : ''}`} aria-pressed={field.enabled} onClick={() => attempt(async () => { await api('PUT', `/fields/${field.key}`, { enabled: !field.enabled }); await sync(true); })}>{fieldName(t, field)}</button>
      ))}</div>
      <form style={{ display: 'flex', gap: 8, marginTop: 4 }} onSubmit={(event) => { event.preventDefault(); void add(); }}>
        <input className="in" aria-label={t.newField} placeholder={t.newField} maxLength={60} value={name} onChange={(event) => setName(event.target.value)} />
        <button className="b2">{t.add}</button>
      </form>
      <div className="m">{t.fieldsHint}</div>
    </div>
    {own.length > 0 && <div className="c rows"><h2>{t.delField}</h2>{own.map((field) => (
      <div className="row" key={field.key}><div className="v">{field.label}</div><Action className="link" work={async () => { if (confirm(t.delFieldAsk)) await attempt(async () => { await api('DELETE', `/fields/${field.key}`); await sync(true); }); }}>{t.remove}</Action></div>
    ))}</div>}
  </>;
}

// ---- AI providers ----

export type Provider = { id: 'anthropic' | 'openai' | 'whisper' | 'deepgram'; task: 'llm' | 'stt'; name: string; baseUrl: string; model: string; research: '' | 'search' | 'site'; active: boolean; hasKey: boolean; ready: boolean };
type Preset = { name: string; url: string; research?: 'search' | 'site' };
const PRESETS: Partial<Record<Provider['id'], Preset[]>> = {
  openai: [{ name: 'OpenAI', url: 'https://api.openai.com/v1', research: 'search' }, { name: 'Hetzner', url: 'https://inference.hetzner.com/v1', research: 'site' }, { name: 'Ollama', url: 'http://ollama:11434/v1', research: 'site' }],
  deepgram: [{ name: 'EU', url: 'https://api.eu.deepgram.com/v1' }, { name: 'Global', url: 'https://api.deepgram.com/v1' }],
};

function Providers() {
  const t = useT();
  const [list] = useLoad<Provider[]>('/providers');
  return <>{(['llm', 'stt'] as const).map((task) => (
    <div className="f" key={task}>
      <h2 className="lb">{t[`task_${task}`]}</h2>
      <p className="m">{task === 'llm' ? t.visIntro : t.sttIntro}</p>
      <div className="stack">{list?.filter((entry) => entry.task === task).map((entry) => (
        <button key={entry.id} type="button" className={`li ${entry.active ? 'sel' : ''}`} onClick={() => go(`settings/providers/${entry.id}`)}>
          <span className="grow"><b>{entry.name}</b><span className="m" style={{ overflowWrap: 'anywhere' }}>{entry.model || entry.baseUrl.replace(/^https?:\/\//, '')}</span></span>
          <span className={`tag ${!entry.active ? 'x' : entry.ready ? '' : 'g'}`}>{!entry.active ? t.off : entry.ready ? t.active : t.incomplete}</span>
        </button>
      ))}</div>
    </div>
  ))}</>;
}

function ProviderPage({ id }: { id: string }) {
  const [list] = useLoad<Provider[]>('/providers');
  const provider = list?.find((entry) => entry.id === id);
  return provider ? <ProviderForm provider={provider} /> : null;
}

/** Used in the settings and, with `setup`, in the first-run wizard. */
export function ProviderForm({ provider, setup, onDone }: { provider: Provider; setup?: boolean; onDone?: () => void }) {
  const t = useT();
  const [saved, setSaved] = useState(provider);
  const [form, setForm] = useState({ ...provider, active: setup ? true : provider.active, key: '' });
  const [result, setResult] = useState('');
  const change = (patch: Partial<typeof form>) => { setForm((value) => ({ ...value, ...patch })); setResult(''); };
  const optional = provider.id === 'whisper' || provider.id === 'openai';

  const save = async () => {
    const { name, baseUrl, model, research, active, key } = form;
    const next = await api<Provider & { keyDropped: boolean }>('PUT', `/providers/${provider.id}`, { name, baseUrl, model, research, active, ...(key && { key }) });
    setSaved(next);
    setForm({ ...next, key: '' });
    void sync(true);
    return next;
  };
  const test = async () => {
    const next = await save();
    setResult(t.testing);
    try {
      const answer = await api<{ ok: boolean; code?: string; detail?: string }>('POST', `/providers/${provider.id}/test`, undefined, AbortSignal.timeout(300_000));
      setResult(answer.ok ? (next.task === 'llm' ? t.testOkLlm : t.testOk) : `${t.testFail} ${errorText(t, answer.code ?? 'server')}${answer.detail ? ` (${answer.detail})` : ''}`);
      return answer.ok;
    } catch (error) {
      setResult('');
      throw error;
    }
  };

  return <>
    <p className="m">{t[`ab_${provider.id}`]}</p>
    {PRESETS[provider.id] && <div className="f"><div className="lb">{t.preset}</div><div className="wrap">{PRESETS[provider.id]!.map((preset) => (
      <button key={preset.name} type="button" className={`chip ${form.baseUrl === preset.url ? 'on' : ''}`} aria-pressed={form.baseUrl === preset.url} onClick={() => change({ baseUrl: preset.url, ...(preset.research && { research: preset.research }) })}>{preset.name}</button>
    ))}</div></div>}
    {!setup && <Field label={t.name} value={form.name} maxLength={60} onChange={(event) => change({ name: event.target.value })} />}
    <Field label={t.base} type="url" inputMode="url" autoCapitalize="none" spellCheck={false} value={form.baseUrl} onChange={(event) => change({ baseUrl: event.target.value })} />
    <Field label={optional ? t.keyOpt : t.key} type="password" autoComplete="new-password" placeholder={saved.hasKey ? t.keySaved : t.keyPh} hint={t.keyHint} value={form.key} onChange={(event) => change({ key: event.target.value })} />
    <Field label={t.model} autoCapitalize="none" spellCheck={false} placeholder={t.modelPh} value={form.model} onChange={(event) => change({ model: event.target.value })} />
    {provider.task === 'llm' && <Select label={t.research} hint={t.resHint} value={form.research} options={[['search', t.res_search], ['site', t.res_site]]} onChange={(research) => change({ research: research as Provider['research'] })} />}
    {!setup && <Switch label={t.active} on={form.active} onChange={(active) => change({ active })} />}
    {setup
      ? <Action work={() => attempt(async () => { if (await test()) onDone?.(); })}>{t.suNext}</Action>
      : <>
          <Action work={() => attempt(async () => say((await save()).keyDropped ? t.keyDropped : t.saved))}>{t.save}</Action>
          <Action className="b2" work={() => attempt(test)}>{t.test}</Action>
        </>}
    <div className="m" role="status" style={{ overflowWrap: 'anywhere' }}>{result}</div>
  </>;
}

// ---- Users ----

type Person = { id: string; name: string; email: string; role: 'user' | 'admin'; state: 'on' | 'open' | 'off' };

function InviteLink({ name, link, again, onDone }: { name: string; link: string; again?: boolean; onDone: () => void }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  return <>
    <div className="c stack"><b>{t.linkFor} {name}</b><div style={{ background: 'var(--bg)', borderRadius: 10, padding: 12, overflowWrap: 'anywhere', fontSize: '.875rem', userSelect: 'all' }}>{link}</div><div className="m">{again ? t.relinkHint : t.linkHint}</div></div>
    <button type="button" className="b1" onClick={() => navigator.clipboard.writeText(link).then(() => setCopied(true), () => {})}>{copied ? t.copied : t.copy}</button>
    <button type="button" className="b2" onClick={onDone}>{t.done}</button>
  </>;
}

function Users() {
  const t = useT();
  const { data } = useStore();
  const [people, reload] = useLoad<Person[]>('/users');
  const [invite, setInvite] = useState<{ name: string; link: string } | null>(null);
  if (invite) return <InviteLink {...invite} again onDone={() => { setInvite(null); void reload(); }} />;
  return <>
    <p className="m">{t.usersIntro}</p>
    {people?.map((person) => (
      <div className="c" key={person.id}>
        <div className="between"><div className="grow"><b>{person.name}</b><div className="m" style={{ overflowWrap: 'anywhere' }}>{person.email}</div></div><span className={`tag ${{ on: '', open: 'g', off: 'x' }[person.state]}`}>{{ on: t.active, open: t.open, off: t.locked }[person.state]}</span></div>
        <div className="between" style={{ minHeight: 44 }}>
          <span className="m">{t[`r_${person.role}`]}</span>
          {person.id !== data!.user.id && <span style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'flex-end', columnGap: 16 }}>
            {person.state !== 'off' && <Action className="link" work={() => attempt(async () => setInvite({ name: person.name, link: (await fresh(() => api<{ link: string }>('POST', `/users/${person.id}/link`))).link }))}>{t.newLink}</Action>}
            <Action className="link" work={() => attempt(async () => { await api('POST', `/users/${person.id}/blocked`, { blocked: person.state !== 'off' }); await reload(); })}>{person.state === 'off' ? t.unlock : t.lock}</Action>
            <Action className="link danger" work={async () => {
              if (confirm(t.delUserAsk.replace('{name}', person.name))) await attempt(async () => { await fresh(() => api('DELETE', `/users/${person.id}`)); await reload(); say(t.userDeleted); });
            }}>{t.delUser}</Action>
          </span>}
        </div>
      </div>
    ))}
    <button type="button" className="b1" onClick={() => go('settings/users/new')}>{t.addUser}</button>
  </>;
}

function NewUser() {
  const t = useT();
  const [form, setForm] = useState({ name: '', email: '', role: 'user' });
  const [link, setLink] = useState('');
  if (link) return <InviteLink name={form.name} link={link} onDone={() => goInstead('settings/users')} />;
  return <>
    <Field label={t.name} value={form.name} maxLength={100} onChange={(event) => setForm({ ...form, name: event.target.value })} />
    <Field label={t.email} type="email" autoCapitalize="none" value={form.email} maxLength={200} onChange={(event) => setForm({ ...form, email: event.target.value })} />
    <Select label={t.role} hint={t.roleHint} value={form.role} options={[['user', t.r_user], ['admin', t.r_admin]]} onChange={(role) => setForm({ ...form, role })} />
    <Action disabled={!form.name.trim()} work={() => attempt(async () => setLink((await fresh(() => api<{ link: string }>('POST', '/users', form))).link))}>{t.makeLink}</Action>
  </>;
}

// ---- General ----

/** The AGPL asks every operator to offer the source to the users. Put the address of the repository here, or of your fork. */
const SOURCE_URL = 'https://github.com/OnlyCX/BadgeToLead';

function General() {
  const t = useT();
  const state = useStore();
  const [passkeys, reload] = useLoad<{ id: string; label: string; createdAt: number; current: boolean }[]>('/me/passkeys');
  return <>
    <div className="f"><div className="lb">{t.lang}</div><Language /></div>
    {state.data!.user.role === 'admin' && <Retention />}
    <div className="c rows"><h2>{t.myPass}</h2>
      {passkeys?.map((entry) => (
        <div className="row" key={entry.id}><div><div className="v">{entry.label}</div><div className="m s">{new Date(entry.createdAt).toLocaleDateString(state.lang)}</div></div>
          {entry.current ? <span className="tag x">{t.thisDev}</span> : <Action className="link" work={() => attempt(async () => { await fresh(() => api('DELETE', `/me/passkeys/${entry.id}`)); await reload(); })}>{t.remove}</Action>}
        </div>
      ))}
    </div>
    <Action className="b2" work={() => attempt(async () => { await addPasskey(); await reload(); say(t.passAdded); })}>{t.addPass}</Action>
    <Action className="b2" work={async () => { if (!myQueue(state).length || confirm(t.logoutQueue)) await attempt(signOut); }}>{t.logout}</Action>
    <p className="m center">{t.free}{SOURCE_URL && <> <a href={SOURCE_URL} target="_blank" rel="noopener noreferrer">{t.source}</a></>}</p>
  </>;
}

function Retention() {
  const t = useT();
  const [settings, reload] = useLoad<{ keepDays: number }>('/settings');
  return <Select label={t.keep} hint={t.keepHint} value={String(settings?.keepDays ?? 90)} options={[['30', t.k30], ['90', t.k90], ['0', t.k0]]} onChange={(value) => attempt(async () => { await api('PUT', '/settings', { keepDays: Number(value) }); await reload(); say(t.saved); })} />;
}

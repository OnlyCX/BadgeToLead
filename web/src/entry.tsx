import { useEffect, useState } from 'react';
import { errorText } from './i18n.ts';
import { ProviderForm, type Provider } from './settings.tsx';
import { api, ApiError, attempt, register, signIn, sync, useStore, useT } from './store.ts';
import { Action, Field, go, goInstead, KeyIcon, Language, Logo } from './ui.tsx';

export function Login() {
  const t = useT();
  return (
    <div className="entry-page"><div className="entry">
      <div className="stack" style={{ gap: 20 }}><Logo size={64} /><div><h1>BadgeToLead</h1><p className="claim">{t.claim}</p></div></div>
      <div className="stack" style={{ gap: 14 }}><Action work={() => attempt(signIn)}><KeyIcon />{t.login}</Action><p className="m center">{t.loginHint}</p><div style={{ alignSelf: 'center' }}><Language /></div></div>
    </div></div>
  );
}

const leaveLink = (path: string) => { history.replaceState(null, '', `/#/${path}`); dispatchEvent(new HashChangeEvent('hashchange')); };

/** Opened from a one-time link: a new user, a replaced device or the very first admin. */
export function OneTimeLink({ token, onDone }: { token: string; onDone: () => void }) {
  const t = useT();
  const [link, setLink] = useState<{ kind: 'setup' | 'invite'; name: string } | null>(null);
  const [problem, setProblem] = useState('');
  const [person, setPerson] = useState({ name: '', email: '' });
  useEffect(() => {
    api<{ kind: 'setup' | 'invite'; name: string }>('POST', '/auth/link', { token }).then(setLink, (error) => setProblem(error instanceof ApiError ? error.code : 'server'));
  }, [token]);

  const create = (next: string) => attempt(async () => {
    await register(token, link!.kind === 'setup' ? person : {});
    leaveLink(next);
    onDone();
  });

  if (link?.kind === 'setup') {
    return (
      <SetupFrame step={0}>
        <h2>{t.su1}</h2><p>{t.suAdmin}</p>
        <Field label={t.name} autoComplete="name" value={person.name} maxLength={100} onChange={(event) => setPerson({ ...person, name: event.target.value })} />
        <Field label={t.email} type="email" autoComplete="email" autoCapitalize="none" value={person.email} maxLength={200} onChange={(event) => setPerson({ ...person, email: event.target.value })} />
        <Action disabled={!person.name.trim()} work={() => create('setup/2')}><KeyIcon />{t.makePass}</Action>
        <p className="m">{t.suLost}</p>
      </SetupFrame>
    );
  }
  return (
    <div className="entry-page"><div className="entry">
      <div className="stack" style={{ gap: 20 }}><Logo size={64} />
        <div>{link && <><h1>{t.inviteTitle} {link.name.split(' ')[0]}</h1><p className="claim">{t.inviteText}</p></>}{problem && <p className="claim" role="alert">{errorText(t, problem)}</p>}</div>
      </div>
      <div className="stack" style={{ gap: 14 }}>
        {link && <Action work={() => create('')}><KeyIcon />{t.makePass}</Action>}
        {problem && <button type="button" className="b1" onClick={() => { leaveLink(''); onDone(); }}>{t.toLogin}</button>}
        <div style={{ alignSelf: 'center' }}><Language /></div>
      </div>
    </div></div>
  );
}

function SetupFrame({ step, children }: { step: number; children: React.ReactNode }) {
  const t = useT();
  return (
    <div className="setup">
      <nav aria-label={t.setup}>
        <div className="brand"><Logo size={36} />BadgeToLead</div><h1>{t.setup}</h1>
        <ol>{[t.su1, t.su2, t.su3, t.su4].map((name, index) => <li key={name} className={`nav ${index === step ? 'on' : ''}`} aria-current={index === step ? 'step' : undefined}>{index + 1}. {name}</li>)}</ol>
        <Language />
      </nav>
      <main>{children}</main>
    </div>
  );
}

function Choice({ on, title, text, onClick }: { on: boolean; title: string; text: string; onClick: () => void }) {
  return <button type="button" className={`li ${on ? 'sel' : ''}`} aria-pressed={on} onClick={onClick}><span><b>{title}</b><span className="m">{text}</span></span></button>;
}

/** Steps 2 to 4 run with the new admin's normal login. */
export function Setup({ step }: { step: number }) {
  const t = useT();
  const { data } = useStore();
  const [providers, setProviders] = useState<Provider[] | null>(null);
  const [llm, setLlm] = useState<'anthropic' | 'openai'>('anthropic');
  const [stt, setStt] = useState<'whisper' | 'deepgram' | 'none' | ''>('');
  const [event, setEvent] = useState('');
  useEffect(() => { void attempt(async () => setProviders(await api<Provider[]>('GET', '/providers'))); }, [step]);
  if (!providers) return <SetupFrame step={step - 1}>…</SetupFrame>;
  const find = (id: string) => providers.find((entry) => entry.id === id)!;
  const speech = stt || (['whisper', 'deepgram'] as const).find((id) => find(id).active) || 'none';
  const next = () => go(`setup/${step + 1}`);

  if (step === 2) {
    return (
      <SetupFrame step={1}>
        <h2>{t.su2}</h2><p>{t.suLlm}</p>
        <Choice on={llm === 'anthropic'} title="Anthropic" text="Claude" onClick={() => setLlm('anthropic')} />
        <Choice on={llm === 'openai'} title={find('openai').name} text="OpenAI, Hetzner, Ollama …" onClick={() => setLlm('openai')} />
        <ProviderForm key={llm} provider={find(llm)} setup onDone={next} />
        <button type="button" className="b2" onClick={next}>{t.later}</button>
      </SetupFrame>
    );
  }
  if (step === 3) {
    const none = () => attempt(async () => {
      for (const entry of providers.filter((one) => one.task === 'stt' && one.active)) await api('PUT', `/providers/${entry.id}`, { name: entry.name, baseUrl: entry.baseUrl, model: entry.model, active: false });
      next();
    });
    return (
      <SetupFrame step={2}>
        <h2>{t.su3}</h2><p>{t.suStt}</p>
        <Choice on={speech === 'whisper'} title="Whisper" text={t.ab_whisper} onClick={() => setStt('whisper')} />
        <Choice on={speech === 'deepgram'} title="Deepgram" text={t.ab_deepgram} onClick={() => setStt('deepgram')} />
        <Choice on={speech === 'none'} title={t.suNoStt} text={t.suNoStt2} onClick={() => setStt('none')} />
        {speech === 'none' ? <Action work={none}>{t.next}</Action> : <><ProviderForm key={speech} provider={find(speech)} setup onDone={next} /><button type="button" className="b2" onClick={next}>{t.later}</button></>}
      </SetupFrame>
    );
  }
  const status = (task: 'llm' | 'stt') => providers.find((entry) => entry.task === task && entry.active);
  const finish = () => attempt(async () => {
    if (!data!.events.length) await api('POST', '/events', { name: event });
    await sync(true);
    goInstead();
  });
  return (
    <SetupFrame step={3}>
      <h2>{t.suReady}</h2><p>{t.suReady2}</p>
      {!data!.events.length && <Field label={t.suEvent} value={event} maxLength={100} onChange={(change) => setEvent(change.target.value)} />}
      <div>{([['llm', t.su2], ['stt', t.su3]] as const).map(([task, name]) => {
        const entry = status(task);
        return <div className="row" key={task}><span>{name}</span><span className={`tag ${entry?.ready ? '' : 'x'}`}>{entry ? (entry.ready ? `${entry.name}, ${entry.model}` : t.incomplete) : t.off}</span></div>;
      })}</div>
      <Action disabled={!data!.events.length && !event.trim()} work={finish}>{t.suGo}</Action>
    </SetupFrame>
  );
}

import { brainLimitSentence } from '../../plans/features';
import { useEffect, useRef, useState, type FocusEvent } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { apiErrorMessage } from '../../core/api/client';
import { SaveStatus } from '../../shared/autosave/SaveStatus';
import { inTurn, useDraft } from '../../shared/autosave/useDraft';
import { InlineTitle } from '../../shared/inline-edit/InlineTitle';
import { brainName, brainGeneration, refreshBrains, selectBrain, useBrainSelection } from '../todo-gtd/brainSelection';
import { ExtensionCard } from '../../plans/offers';
import { useSession } from '../todo-gtd/session';
import { getBrains, saveBrain, setBrainStatus, type Brain, type BrainSettings, type BrainsView } from './api';

// The ready-made rules: the chip's label, and the sentence the AI reads.
const PRESETS: [string, string][] = [
  ['Work only', 'Work only: no personal life, family, health or money.'],
  ['Personal only', 'Personal only: nothing about work or the company.'],
];

export const brainField = 'block w-full min-w-0 rounded-lg border border-line bg-sand px-3 py-2 text-sm text-charcoal';
const BRAINS = '/connect/brains';

/** Settings › Brains: the open brain's name, rules and AI access, archiving and restoring,
 *  and at ?new (where the old /brains/new lands) a new brain. */
export function BrainsSection() {
  const creating = new URLSearchParams(useLocation().search).has('new');
  const { id } = useBrainSelection();
  const session = useSession().session;
  const [data, setData] = useState<BrainsView | null>(null);
  const [error, setError] = useState('');
  const navigate = useNavigate();
  // Reads can answer out of order: only the newest one's answer is shown. Never throws.
  const reads = useRef(0);
  const load = () => {
    const n = ++reads.current;
    return getBrains().then(
      (d) => {
        if (n !== reads.current) return;
        setData(d);
        refreshBrains(d.brains);
      },
      (e) => {
        if (n === reads.current) setError(apiErrorMessage(e, 'Could not load brains.'));
      },
    );
  };
  useEffect(() => {
    void load();
  }, []);
  const current = data?.brains.find((b) => b.id === id);
  const full = data && data.brains.filter((b) => b.status === 'active').length >= data.caps.brains;
  const status = async (b: Brain) => {
    try {
      await setBrainStatus(b.id, b.status === 'active' ? 'archive' : 'restore');
      await load();
    } catch (e) {
      setError(apiErrorMessage(e, 'Could not change this brain.'));
    }
  };
  return (
    <div className="space-y-5">
      {creating ? (
        <h3 className="font-heading text-lg font-bold text-white">New brain</h3>
      ) : (
        current && (
          <p className="text-sm text-muted">
            Editing <b className="text-charcoal">{brainName(current)}</b>. Pick another brain at the top, or{' '}
            <Link to={`${BRAINS}?new`} className="text-brand-ink underline underline-offset-2">
              add a brain
            </Link>
            .
          </p>
        )
      )}
      {error && <p role="alert">{error}</p>}
      {!data ? (
        <p>Loading…</p>
      ) : creating && full ? (
        <>
          <p>{brainLimitSentence(data.caps.raisable, session)}</p>
          <ExtensionCard />
        </>
      ) : (
        (creating || current) && (
          <BrainForm
            key={creating ? 'new' : current!.id}
            brain={creating ? undefined : current}
            onSaved={async (b) => {
              await load(); // a failed read is not a failed save
              if (creating) {
                selectBrain(b.id);
                navigate(BRAINS);
              }
            }}
          />
        )
      )}
      {!creating && current && (
        <button
          type="button"
          className="cb-btn-ghost"
          disabled={data!.brains.filter((b) => b.status === 'active').length < 2}
          onClick={() => {
            if (window.confirm(`Archive ${brainName(current)}? Its links will stop carrying it.`)) void status(current);
          }}
        >
          Archive this brain
        </button>
      )}
      {!creating && data?.brains.some((b) => b.status === 'archived') && (
        <section className="cb-panel p-4">
          <h2 className="font-heading font-bold">Archived brains</h2>
          {data.brains
            .filter((b) => b.status === 'archived')
            .map((b) => (
              <div key={b.id} className="flex items-center gap-3 py-2">
                <span className="min-w-0 flex-1 break-words">{brainName(b)}</span>
                <button type="button" className="cb-btn-ghost" onClick={() => void status(b)}>
                  Restore
                </button>
              </div>
            ))}
        </section>
      )}
    </div>
  );
}

/** A rule as the form holds it: its own id, so removing one never hands its editor to the next. */
interface Rule {
  id: number;
  text: string;
}
interface Values extends Omit<BrainSettings, 'rules'> {
  rules: Rule[];
}
let ruleIds = 0;
const values = (b?: Brain): Values => ({
  name: b?.name ?? '',
  description: b?.description ?? '',
  rules: (b?.rules ?? []).map((text) => ({ id: ++ruleIds, text })),
  ai_access: b?.ai_access ?? 'write',
});
const texts = (rules: Rule[]) => rules.map((r) => r.text.trim()).filter(Boolean);

function BrainForm({ brain, onSaved }: { brain?: Brain; onSaved: (b: Brain) => Promise<void> }) {
  return brain ? <BrainSettingsForm brain={brain} onSaved={onSaved} /> : <NewBrainForm onSaved={onSaved} />;
}

function NewBrainForm({ onSaved }: { onSaved: (b: Brain) => Promise<void> }) {
  const [draft, setDraft] = useState(values);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const change = (patch: Partial<Values>) => setDraft((d) => ({ ...d, ...patch }));
  return (
    <form
      className="cb-panel space-y-4 p-5"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setError('');
        try {
          const generation = brainGeneration();
          const b = await saveBrain({ ...draft, rules: texts(draft.rules) });
          if (generation === brainGeneration()) await onSaved(b);
        } catch (err) {
          setError(apiErrorMessage(err, 'Could not save it.'));
        } finally {
          setBusy(false);
        }
      }}
    >
      <BrainFields
        draft={draft}
        change={change}
        pick={change}
        rule={async (id, text) => {
          setDraft((d) => ({ ...d, rules: d.rules.map((r) => (r.id === id ? { ...r, text } : r)) }));
          return true;
        }}
      />
      <button type="submit" className="cb-btn" disabled={busy}>
        Create brain
      </button>
      {error && <p role="alert">{error}</p>}
    </form>
  );
}

/** A brain's settings, saved as you go: the name and description when you leave them (the
 *  name also on Enter; its first one fixes the folder for good), the rules and AI access at
 *  once. Only what changed is sent; a brain has no version, so the last write wins. */
function BrainSettingsForm({ brain, onSaved }: { brain: Brain; onSaved: (b: Brain) => Promise<void> }) {
  const key = `brain:${brain.id}`;
  const d = useDraft(key, {
    record: brain,
    open: values,
    payload: (v) => ({
      name: v.name.trim(),
      description: v.description,
      rules: texts(v.rules),
      ai_access: v.ai_access,
    }),
    write: async (fields, latest) => {
      const generation = brainGeneration();
      const b = await saveBrain(fields, latest.id);
      // Outside the queue; an answer after a brain switch is not this screen's.
      if (generation === brainGeneration()) void onSaved(b);
      return b;
    },
    settle: (next, sent) => ('name' in sent && next.name !== sent.name ? ['name'] : []),
  });
  // What the form holds now, for a rule whose editor saves after a render, or after the page closed.
  const draft = useRef(d.draft);
  const live = useRef(true);
  useEffect(() => {
    draft.current = d.draft;
  });
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const pick = (patch: Partial<Values>) => {
    draft.current = { ...draft.current, ...patch };
    d.edit(patch);
    void d.save(...Object.keys(patch));
  };
  const rule = async (id: number, text: string) => {
    if (!draft.current.rules.some((r) => r.id === id)) return true; // removed meanwhile: dropped
    const rules = draft.current.rules.map((r) => (r.id === id ? { ...r, text } : r));
    draft.current = { ...draft.current, rules };
    if (live.current) {
      d.edit({ rules });
      return d.save('rules');
    }
    // The page closed with this rule open: it still goes out, in turn with the form's last writes.
    try {
      await inTurn(key, () => saveBrain({ rules: texts(rules) }, brain.id));
      return true;
    } catch {
      return false;
    }
  };
  return (
    <div className="cb-panel space-y-4 p-5">
      <BrainFields
        brain={brain}
        draft={d.draft}
        change={(patch) => d.edit(patch)}
        pick={pick}
        leave={(e, k) => d.leave(e, k)}
        enter={() => void d.save('name')}
        rule={rule}
      />
      <SaveStatus
        status={d.status}
        errorMessage={d.error}
        onRetry={d.retry ? () => void d.save() : undefined}
        onDiscard={d.discard}
      />
    </div>
  );
}

function BrainFields({
  brain,
  draft,
  change,
  pick,
  leave,
  enter,
  rule,
}: {
  brain?: Brain;
  draft: Values;
  /** Typing: kept, sent later. */
  change: (patch: Partial<Values>) => void;
  /** A pick: sent at once. */
  pick: (patch: Partial<Values>) => void;
  leave?: (e: FocusEvent, key: string) => void;
  enter?: () => void;
  /** A rule's editor saved; true when it is kept. */
  rule: (id: number, text: string) => Promise<boolean>;
}) {
  return (
    <>
      <label className="block text-sm">
        Name
        <input
          className={brainField}
          aria-label="Brain name"
          placeholder={brain ? brainName(brain) : 'Leave blank for an automatic name'}
          maxLength={60}
          value={draft.name}
          onChange={(e) => change({ name: e.target.value })}
          onBlur={(e) => leave?.(e, 'name')}
          onKeyDown={(e) => {
            if (!enter || e.key !== 'Enter' || e.nativeEvent.isComposing) return;
            e.preventDefault();
            enter();
          }}
        />
      </label>
      {!brain && (
        <p className="text-sm text-muted">
          Leave the name blank for an automatic name, such as Brain 2. Your AI can name it once.
        </p>
      )}
      <label className="block text-sm">
        Description
        <textarea
          className={brainField}
          value={draft.description}
          onChange={(e) => change({ description: e.target.value })}
          onBlur={(e) => leave?.(e, 'description')}
        />
      </label>
      <fieldset className="min-w-0 space-y-2">
        <legend className="text-sm">Rules</legend>
        {draft.rules.map((r, i) => (
          <div key={r.id} className="flex min-w-0 items-center gap-2">
            <InlineTitle
              title={r.text}
              label={`Rule ${i + 1}`}
              placeholder="Write a rule"
              variant="body"
              onSave={(text) => rule(r.id, text)}
              className="min-w-0 flex-1 text-sm"
            />
            <button
              type="button"
              aria-label={`Remove rule ${i + 1}`}
              className="cb-btn-ghost"
              onClick={() => pick({ rules: draft.rules.filter((x) => x.id !== r.id) })}
            >
              ×
            </button>
          </div>
        ))}
        <div className="flex flex-wrap gap-2">
          {PRESETS.map(([label, text]) => (
            <button
              type="button"
              key={label}
              className="cb-btn-ghost rounded-full text-sm"
              disabled={draft.rules.some((r) => r.text === text)}
              onClick={() => pick({ rules: [...draft.rules, { id: ++ruleIds, text }] })}
            >
              {label}
            </button>
          ))}
          <button
            type="button"
            className="cb-btn-ghost text-sm"
            onClick={() => change({ rules: [...draft.rules, { id: ++ruleIds, text: '' }] })}
          >
            + Add a rule
          </button>
        </div>
      </fieldset>
      <label className="block text-sm">
        AI access
        <select
          className={brainField}
          value={draft.ai_access}
          onChange={(e) => pick({ ai_access: e.target.value as BrainSettings['ai_access'] })}
        >
          <option value="write">AIs can write</option>
          <option value="read">AIs can only read</option>
          <option value="inbox">AIs write only into inbox</option>
        </select>
      </label>
    </>
  );
}

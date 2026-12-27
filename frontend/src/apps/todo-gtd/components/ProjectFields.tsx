import type { FocusEvent } from 'react';
import { useDraft } from '../../../shared/autosave/useDraft';
import { updateProject } from '../api';
import type { TodoProject } from '../types';
import { withOwnArea } from '../util';

/** The fields that turn a project name into something you can steer by. */
export interface ProjectFieldValues {
  area_id: number | null;
  purpose: string;
  outcome: string;
}

export const EMPTY_PROJECT_FIELDS: ProjectFieldValues = { area_id: null, purpose: '', outcome: '' };

type Area = { id: number; name: string };

const fieldCls =
  'min-w-0 rounded-lg border border-line bg-cream px-2 py-1.5 text-sm text-charcoal placeholder:text-muted focus:border-brand focus:outline-none disabled:opacity-50';

/** Area, purpose and outcome as plain controlled inputs. `onCommit` fires when a
 *  value is settled: on blur for the text fields (with the blur), at once for the area. */
export function ProjectFields({
  values,
  areas,
  disabled,
  onChange,
  onCommit,
}: {
  values: ProjectFieldValues;
  areas: Area[];
  disabled?: boolean;
  onChange: (next: ProjectFieldValues) => void;
  onCommit?: (field: keyof ProjectFieldValues, blur?: FocusEvent<HTMLElement>) => void;
}) {
  return (
    <div className="grid w-full gap-2 sm:grid-cols-2" data-project-fields>
      <select
        aria-label="Project area"
        value={values.area_id ?? ''}
        disabled={disabled}
        onChange={(e) => {
          const next = { ...values, area_id: e.target.value ? Number(e.target.value) : null };
          onChange(next);
          onCommit?.('area_id');
        }}
        className={`${fieldCls} sm:col-span-2`}
      >
        <option value="">No area</option>
        {areas.map((a) => (
          <option key={a.id} value={a.id}>
            {a.name}
          </option>
        ))}
      </select>
      {(['purpose', 'outcome'] as const).map((f) => (
        <input
          key={f}
          aria-label={f === 'purpose' ? 'Project purpose' : 'Project outcome'}
          placeholder={f === 'purpose' ? 'Purpose — why does this matter?' : 'Outcome — what does done look like?'}
          value={values[f]}
          disabled={disabled}
          onChange={(e) => onChange({ ...values, [f]: e.target.value })}
          onBlur={(e) => onCommit?.(f, e)}
          className={fieldCls}
        />
      ))}
    </div>
  );
}

const valuesOf = (p: TodoProject): ProjectFieldValues => ({
  area_id: p.area_id ?? null,
  purpose: p.purpose ?? '',
  outcome: p.outcome ?? '',
});

/** The same fields bound to an EXISTING project, saved as they settle: the area at once,
 *  purpose and outcome on leaving (and when the card goes). `onSaved` lets the caller
 *  refresh its cached project list. */
export function ProjectDetails({
  project,
  areas,
  disabled,
  onSaved,
}: {
  project: TodoProject;
  areas: Area[];
  disabled?: boolean;
  onSaved: () => void;
}) {
  const d = useDraft(`project:${project.id}`, {
    record: project,
    open: valuesOf,
    payload: (v: ProjectFieldValues) => ({ ...v }),
    write: (fields, latest) => updateProject(latest.id, fields),
    onSaved,
  });
  const options = withOwnArea(areas, project.area_id, project.area_name);

  return (
    <div data-hold-refresh={d.status !== 'saved' || undefined}>
      <ProjectFields
        values={d.draft}
        areas={options}
        disabled={disabled}
        onChange={d.edit}
        onCommit={(field, blur) => (blur ? d.leave(blur, field) : void d.save(field))}
      />
      {d.error && (
        <p role="alert" className="mt-1 text-sm text-brand-ink">
          {d.error}
        </p>
      )}
    </div>
  );
}

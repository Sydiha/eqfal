import { ReactNode, useId } from 'react';
import { GroupApiError } from './groupApi';

type ControlProps = { id: string; 'aria-invalid'?: true; 'aria-describedby'?: string };

/** Label + control + inline error. The error sits directly under the control and is linked to it for assistive tech. */
export function Field({ label, error, hint, children, className }: { label: string; error?: string | null; hint?: string; children: (p: ControlProps) => ReactNode; className?: string }) {
  const id = useId();
  const errId = `${id}-err`, hintId = `${id}-hint`;
  const described = [error ? errId : '', hint ? hintId : ''].filter(Boolean).join(' ') || undefined;
  return <div className={`ga-field${error ? ' has-error' : ''}${className ? ` ${className}` : ''}`}>
    <label htmlFor={id}>{label}</label>
    {children({ id, ...(error ? { 'aria-invalid': true as const } : {}), ...(described ? { 'aria-describedby': described } : {}) })}
    {hint && !error && <p className="ga-hint" id={hintId}>{hint}</p>}
    {error && <p className="ga-field-error" id={errId} role="alert">{error}</p>}
  </div>;
}

export type FieldErrors<K extends string = string> = Partial<Record<K, string>>;
export const hasErrors = (e: FieldErrors) => Object.keys(e).length > 0;

/** Moves focus to the first invalid control after a failed submit so the person lands on what to fix. */
export function focusFirstInvalid(root: HTMLElement | null) {
  window.setTimeout(() => root?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus(), 0);
}

export const isRangeError = (e: unknown) => e instanceof GroupApiError && e.code === 'GROUP_DATE_RANGE_INVALID';

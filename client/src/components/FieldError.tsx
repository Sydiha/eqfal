import { ReactNode, useId } from 'react';

type ControlProps = { id: string; 'aria-invalid'?: true; 'aria-describedby'?: string };

/** Inline error under a control, linked to it for assistive technology. Shared across screens (AUD-04). */
export function FieldError({ id, children }: { id: string; children: ReactNode }) {
  return <p className="eq-field-error" id={id} role="alert">{children}</p>;
}

/** Label + control + inline error. Existing screens that use their own label markup can use `fieldA11y` instead. */
export function FormField({ label, error, hint, children, className }: { label: string; error?: string | null; hint?: string; children: (p: ControlProps) => ReactNode; className?: string }) {
  const id = useId();
  const errId = `${id}-err`, hintId = `${id}-hint`;
  const described = [error ? errId : '', hint ? hintId : ''].filter(Boolean).join(' ') || undefined;
  return <div className={`eq-field${error ? ' has-error' : ''}${className ? ` ${className}` : ''}`}>
    <label htmlFor={id}>{label}</label>
    {children({ id, ...(error ? { 'aria-invalid': true as const } : {}), ...(described ? { 'aria-describedby': described } : {}) })}
    {hint && !error && <p className="eq-field-hint" id={hintId}>{hint}</p>}
    {error && <FieldError id={errId}>{error}</FieldError>}
  </div>;
}

/** Accessibility attributes for a control whose error is rendered by `<FieldError id={`${name}-error`}>`. */
export const fieldA11y = (name: string, invalid: boolean) =>
  invalid ? { 'aria-invalid': true as const, 'aria-describedby': `${name}-error` } : {};

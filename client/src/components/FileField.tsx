import { ChangeEvent, InputHTMLAttributes, useState } from 'react';
import { useTranslation } from 'react-i18next';

/**
 * File picker whose button and "nothing chosen" text follow the app language (the native control follows the browser's language, so it showed
 * "Choose File / No file chosen" inside Arabic screens). The real input stays in the page for assistive technology and keeps every attribute passed in.
 */
export function FileField({ onChange, className, ...rest }: Omit<InputHTMLAttributes<HTMLInputElement>, 'type'>) {
  const { t } = useTranslation();
  const [name, setName] = useState('');
  const handle = (event: ChangeEvent<HTMLInputElement>) => { setName(event.target.files?.[0]?.name ?? ''); onChange?.(event); };
  return (
    <span className={['file-field', rest.disabled ? 'is-disabled' : '', className].filter(Boolean).join(' ')}>
      <input {...rest} type="file" className="file-field__input" onChange={handle} />
      <span className="file-field__button" aria-hidden="true">{t('common.chooseFileButton')}</span>
      <span className="file-field__name" dir="auto">{name || t('common.noFileChosen')}</span>
    </span>
  );
}

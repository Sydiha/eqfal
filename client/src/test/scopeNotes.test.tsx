import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { IndependentScopeNote, type IndependentScopePage } from '../components/IndependentScopeNote';
import i18n from '../i18n';

describe('AUD-07 independent date scopes are named', () => {
  const pages: IndependentScopePage[] = ['vat', 'corrections', 'sourceAuthority'];
  it.each(pages)('%s has a distinct, translated scope note in Arabic and English', async (page) => {
    for (const lang of ['en', 'ar']) {
      await i18n.changeLanguage(lang);
      const { unmount } = render(<IndependentScopeNote page={page} />);
      const note = screen.getByTestId(`independent-scope-${page}`);
      expect(note.textContent).not.toContain('independentScope.');
      expect(note.textContent!.length).toBeGreaterThan(40);
      if (lang === 'ar') expect(note.textContent).toMatch(/[؀-ۿ]{3,}/);
      unmount();
    }
    await i18n.changeLanguage('en');
  });
});

import { beforeEach, describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import App from '../App';
import { AuthProvider } from '../context/AuthContext';

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 401 })));
});

describe('Login password visibility', () => {
  it('hides the password by default and toggles it with an accessible button', async () => {
    render(<AuthProvider><App /></AuthProvider>);
    const input = await screen.findByPlaceholderText(/Password|كلمة المرور/);
    expect(input).toHaveAttribute('type', 'password');
    const toggle = screen.getByRole('button', { name: /Show password|إظهار كلمة المرور/ });
    fireEvent.click(toggle);
    expect(input).toHaveAttribute('type', 'text');
    fireEvent.click(screen.getByRole('button', { name: /Hide password|إخفاء كلمة المرور/ }));
    expect(input).toHaveAttribute('type', 'password');
  });
});

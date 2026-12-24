import { expect, it, vi } from 'vitest';
import { todoFetch } from '../todo-gtd/api';
import { copySite } from './api';

vi.mock('../todo-gtd/api', () => ({ todoFetch: vi.fn() }));

it('copies through the session fetch with a bodyless POST', async () => {
  const copy = { id: 4, address: 'https://sites.example/newaddress' };
  vi.mocked(todoFetch).mockResolvedValue(copy);
  expect(await copySite(3)).toBe(copy);
  expect(todoFetch).toHaveBeenCalledWith('/sites/3/copy', { method: 'POST', body: undefined });
});

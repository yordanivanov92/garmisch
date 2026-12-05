import { expect, test } from 'vitest';
import { createBackStack } from '../../src/ui/back';

test('Back closes the top-most open sheet first, and says it handled it', () => {
  const back = createBackStack();
  const open = { a: true, b: true };
  back.add(() => { if (!open.a) return false; open.a = false; return true; });
  back.add(() => { if (!open.b) return false; open.b = false; return true; });
  expect(back.handle()).toBe(true);
  expect(open).toEqual({ a: true, b: false }); // the last added sits on top
  expect(back.handle()).toBe(true);
  expect(open).toEqual({ a: false, b: false });
});

test('with nothing open, Back is left to the system (the app closes as before)', () => {
  const back = createBackStack();
  back.add(() => false);
  expect(back.handle()).toBe(false);
  expect(createBackStack().handle()).toBe(false);
});

test('a handler that throws does not keep Back from the system', () => {
  const back = createBackStack();
  back.add(() => { throw new Error('broken'); });
  expect(back.handle()).toBe(false);
});

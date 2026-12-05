import { test } from 'vitest';
import { memoryStore } from '../../../src/snow/store';
import { storeContract } from './storeContract';

// idbStore runs the same checks in the browser suite (tests/e2e/snow.spec.ts, Task 5).
for (const c of storeContract(() => memoryStore())) test(c.name, c.run);

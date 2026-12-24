// Runs around every test file. The draft store is module state: a draft one test leaves
// behind would otherwise be the next test's draft.
import { afterEach } from 'vitest';

import { resetDrafts } from './shared/autosave/useDraft';

afterEach(() => resetDrafts());

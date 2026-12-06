// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Two suites: this package's own doc/protocol gates, and the IMPORTED
    // WorldSync 2.0 legacy suite (evidence, not gospel — see MIGRATION.md).
    include: ['tests/**/*.test.ts', 'legacy/src/**/*.test.ts', 'legacy/test/**/*.test.ts'],
    environment: 'node',
    globals: true, // the legacy suite was authored with vitest globals
    testTimeout: 10_000,
    hookTimeout: 10_000,

    // Wall-clock timing assertions do NOT gate. The imported 2.0 suite
    // carries three `describe('performance')` blocks whose assertions compare
    // elapsed milliseconds to a constant -- entity-manager, world-sync-service
    // (1000 clients under 10ms), and persistence. Those record what one
    // machine did once; they are not evidence of behaviour, and as a gate on a
    // shared runner they are a coin flip: a loaded machine misses a 10ms or
    // 50ms bound without any change in behaviour.
    //
    // The FUNCTIONAL tests in the same files still run and still gate -- the
    // regression record is untouched, which is the point: legacy/ is evidence
    // (MIGRATION.md), so it is not edited to make a gate pass. The filter lives
    // here, in config, where it is greppable.
    //
    // Run them deliberately:  WORLDSYNC_PERF=1 pnpm --filter @fivesqd/worldsync test
    //
    // Residual, stated: this excludes by NAME, so a future test with
    // "performance" in its title would also be skipped. Narrow enough today --
    // the three blocks above are the only matches -- and loud enough here.
    testNamePattern:
      process.env.WORLDSYNC_PERF === '1' ? undefined : '^(?!.*\\bperformance\\b)',
  },
});

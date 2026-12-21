import { defineConfig } from 'vitest/config';
export default defineConfig({ test: { globalSetup: ['scripts/dev/checkNodeVersion.mjs'], projects: ['packages/*/vitest.config.ts', 'scripts/vitest.config.ts'], passWithNoTests: true } });

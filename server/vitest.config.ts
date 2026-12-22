import { configDefaults, defineConfig } from "vitest/config";

// The real-model DINOv2 e2e test downloads an ONNX model from Hugging Face
// on a cold cache, so it is opt-in via `npm run test:e2e` (which sets
// PLACARD_RUN_E2E=1) and excluded from the default suite that PR CI runs.
// Without this exclusion `npm test` silently included it, contradicting
// the CI workflow's stated intent to skip it on PRs.
const runE2e = process.env.PLACARD_RUN_E2E === "1";

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    exclude: runE2e
      ? [...configDefaults.exclude]
      : [...configDefaults.exclude, "test/e2e.*.test.ts"],
    // Cap parallelism at 2 workers. Several security tests allocate and
    // compress 100-250 MB payloads; with the default worker count
    // (cores - 1) they starve each other on small machines (1.5-CPU dev
    // VM, 2-4 core CI runners) and the 250 MB ZIP-bomb test times out
    // even though it passes solo. 2 workers keeps the suite parallel
    // without CPU starvation; no assertion or payload is weakened.
    minWorkers: 1,
    maxWorkers: 2,
  },
});

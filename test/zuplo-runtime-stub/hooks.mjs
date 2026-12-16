// Resolve the bare "@zuplo/runtime" specifier to the test-only stub and resolve
// extensionless relative imports (e.g. "./zuplo-consumer") to ".ts" files so
// unit tests run with plain `node --test` and no npm install.

import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const STUB_URL = new URL("./index.js", import.meta.url).href;

export async function resolve(specifier, context, nextResolve) {
  if (specifier === "@zuplo/runtime") {
    return { url: STUB_URL, shortCircuit: true, format: "module" };
  }
  if (
    context.parentURL &&
    (specifier.startsWith("./") || specifier.startsWith("../")) &&
    !/\.(ts|tsx|js|mjs|cjs|json)$/.test(specifier)
  ) {
    const candidate = new URL(`${specifier}.ts`, context.parentURL);
    if (existsSync(fileURLToPath(candidate))) {
      return nextResolve(candidate.href, context);
    }
  }
  return nextResolve(specifier, context);
}

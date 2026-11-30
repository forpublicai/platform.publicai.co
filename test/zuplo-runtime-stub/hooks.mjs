// Resolve the bare "@zuplo/runtime" specifier to the test-only stub so the
// unit tests run with plain `node --test` and no npm install.

const STUB_URL = new URL("./index.js", import.meta.url).href;

export async function resolve(specifier, context, nextResolve) {
  if (specifier === "@zuplo/runtime") {
    return { url: STUB_URL, shortCircuit: true, format: "module" };
  }
  return nextResolve(specifier, context);
}

import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith(".") && !specifier.endsWith(".ts") && !specifier.endsWith(".js") && !specifier.endsWith(".mjs")) {
      const candidate = new URL(`${specifier}.ts`, context.parentURL);
      if (existsSync(fileURLToPath(candidate))) {
        return { url: candidate.href, shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
});

const { default: policy } = await import("../modules/set-litellm-headers.ts");

function makeContext() {
  const logs: { level: string; msg: string }[] = [];
  return {
    logs,
    log: {
      info: (msg: string) => logs.push({ level: "info", msg }),
      error: (msg: string) => logs.push({ level: "error", msg }),
      warn: (msg: string) => logs.push({ level: "warn", msg }),
    },
  } as any;
}

test("returns 400 invalid_request_error when request body is malformed JSON", async () => {
  const context = makeContext();
  const request = {
    user: { sub: "auth0|abc123", data: { plan: "free" } },
    json: async () => {
      throw new SyntaxError('Unexpected token \'c\', "curl -X PO" is not valid JSON');
    },
  } as any;

  const response = await policy(request, context);
  assert.ok(response instanceof Response);
  assert.equal(response.status, 400);
  assert.equal(response.headers.get("Content-Type"), "application/json");

  const data = await response.json();
  assert.deepEqual(data, {
    error: {
      message: "Invalid JSON in request body",
      type: "invalid_request_error",
      param: null,
      code: "invalid_json",
    },
  });
});

test("returns 400 invalid_request_error when request body is empty", async () => {
  const context = makeContext();
  const request = {
    user: { sub: "auth0|abc123", data: { plan: "free" } },
    json: async () => {
      throw new SyntaxError("Unexpected end of JSON input");
    },
  } as any;

  const response = await policy(request, context);
  assert.ok(response instanceof Response);
  assert.equal(response.status, 400);

  const data = await response.json();
  assert.equal(data.error.type, "invalid_request_error");
  assert.equal(data.error.code, "invalid_json");
});

for (const invalidBody of [null, "hello", 123, true, []]) {
  test(`returns 400 invalid_request_error when request body is ${JSON.stringify(invalidBody)}`, async () => {
    const context = makeContext();
    const request = {
      user: { sub: "auth0|abc123", data: { plan: "free" } },
      json: async () => invalidBody,
    } as any;

    const response = await policy(request, context);
    assert.ok(response instanceof Response);
    assert.equal(response.status, 400);

    const data = await response.json();
    assert.equal(data.error.type, "invalid_request_error");
    assert.equal(data.error.message, "Request body must be a JSON object");
  });
}

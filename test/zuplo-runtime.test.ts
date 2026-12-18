import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { appendVaryOriginIfNeeded, runtimeInit } from "../modules/zuplo.runtime.ts";

test("appendVaryOriginIfNeeded leaves responses without Access-Control-Allow-Origin untouched", () => {
  const original = new Response("ok", { status: 200 });
  const result = appendVaryOriginIfNeeded(original);
  assert.equal(result, original);
  assert.equal(result.headers.get("vary"), null);
});

test("appendVaryOriginIfNeeded leaves wildcard Access-Control-Allow-Origin untouched", () => {
  const original = new Response("ok", {
    status: 200,
    headers: { "Access-Control-Allow-Origin": "*" },
  });
  const result = appendVaryOriginIfNeeded(original);
  assert.equal(result, original);
  assert.equal(result.headers.get("vary"), null);
});

test("appendVaryOriginIfNeeded appends Vary: Origin for specific origins and handles immutable headers", async () => {
  // Response.redirect produces a Response with immutable headers in Web Fetch
  const immutable = Response.redirect("https://platform.publicai.co/", 302);
  const proxied = new Response("hello", {
    status: 200,
    headers: {
      "Access-Control-Allow-Origin": "https://platform.publicai.co",
      "Vary": "Accept-Encoding",
    },
  });

  // Verify immutable headers check doesn't throw when wrapped via appendVaryOriginIfNeeded
  assert.equal(appendVaryOriginIfNeeded(immutable), immutable);

  const result = appendVaryOriginIfNeeded(proxied);
  assert.notEqual(result, proxied);
  assert.equal(result.status, 200);
  assert.equal(result.headers.get("vary"), "Accept-Encoding, Origin");
  assert.equal(await result.text(), "hello");
});

test("appendVaryOriginIfNeeded does not duplicate Origin if already in Vary", () => {
  const original = new Response("ok", {
    status: 200,
    headers: {
      "Access-Control-Allow-Origin": "https://platform.publicai.co",
      "Vary": "Accept-Encoding, Origin",
    },
  });
  const result = appendVaryOriginIfNeeded(original);
  assert.equal(result, original);
  assert.equal(result.headers.get("vary"), "Accept-Encoding, Origin");
});

test("runtimeInit registers the response sending hook", () => {
  const hooks: unknown[] = [];
  runtimeInit({
    addResponseSendingHook: (hook: unknown) => hooks.push(hook),
  } as any);
  assert.equal(hooks.length, 1);
});

test("OAS files contain no anything-goes CORS policies and all named policies exist in policies.json", () => {
  const configDir = path.resolve(import.meta.dirname, "../config");
  const policies = JSON.parse(fs.readFileSync(path.join(configDir, "policies.json"), "utf-8"));
  const definedCors = new Set<string>((policies.corsPolicies ?? []).map((p: any) => p.name));

  for (const file of fs.readdirSync(configDir).filter((f) => f.endsWith(".oas.json"))) {
    const oas = JSON.parse(fs.readFileSync(path.join(configDir, file), "utf-8"));
    for (const [routePath, methods] of Object.entries<any>(oas.paths ?? {})) {
      for (const [method, spec] of Object.entries<any>(methods ?? {})) {
        const corsPolicy = spec?.["x-zuplo-route"]?.corsPolicy;
        if (!corsPolicy) continue;
        assert.notEqual(corsPolicy, "anything-goes", `${file} ${method} ${routePath} still uses anything-goes`);
        if (corsPolicy !== "none") {
          assert.ok(
            definedCors.has(corsPolicy),
            `${file} ${method} ${routePath} references undefined corsPolicy "${corsPolicy}"`
          );
        }
      }
    }
  }
});

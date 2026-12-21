// Test-only stub for @zuplo/runtime.
// Real Zuplo deployments provide this package; it is unavailable to the
// offline test environment, so tests substitute this minimal shim.
// `environment` proxies process.env so tests can set values directly.
export const environment = new Proxy({}, {
  get(_target, key) {
    return process.env[key];
  }
});

// In-memory ZoneCache test double supporting TTL expiration and fault hooks.
const zoneStores = new Map();
let zoneCacheHooks = {
  onGet: null,
  onPut: null,
};

export function __resetZoneCacheStub() {
  zoneStores.clear();
  zoneCacheHooks = { onGet: null, onPut: null };
}

export function __setZoneCacheHooks(hooks = {}) {
  zoneCacheHooks = {
    onGet: hooks.onGet ?? null,
    onPut: hooks.onPut ?? null,
  };
}

export class ZoneCache {
  constructor(name, context) {
    this.name = name;
    this.context = context;
    if (!zoneStores.has(name)) {
      zoneStores.set(name, new Map());
    }
  }

  async get(key) {
    if (zoneCacheHooks.onGet) {
      return await zoneCacheHooks.onGet(this.name, key, this.context);
    }
    const store = zoneStores.get(this.name);
    const entry = store?.get(key);
    if (!entry) {
      return undefined;
    }
    if (Date.now() >= entry.expiresAt) {
      store.delete(key);
      return undefined;
    }
    return JSON.parse(entry.serialized);
  }

  async put(key, data, ttlSeconds) {
    if (zoneCacheHooks.onPut) {
      return await zoneCacheHooks.onPut(this.name, key, data, ttlSeconds, this.context);
    }
    const store = zoneStores.get(this.name);
    store.set(key, {
      serialized: JSON.stringify(data),
      expiresAt: Date.now() + ttlSeconds * 1000,
    });
  }

  async delete(key) {
    zoneStores.get(this.name)?.delete(key);
  }
}

// ZuploContext/ZuploRequest are TypeScript interfaces (types only) in the
// real package. Node's type-stripping does not elide named type imports
// without full type-checking, so we export harmless placeholders here to
// satisfy the runtime import.
export const ZuploContext = undefined;
export const ZuploRequest = undefined;

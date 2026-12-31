export interface ZuploContext {
  log: {
    debug?: (...args: any[]) => void;
    info: (...args: any[]) => void;
    error: (...args: any[]) => void;
    warn: (...args: any[]) => void;
  };
  waitUntil: (promise: Promise<any>) => void;
  [key: string]: any;
}

export interface ZuploRequest extends Request {
  user?: {
    sub?: string;
    data?: Record<string, any>;
  };
  [key: string]: any;
}

export declare class ZoneCache<T = unknown> {
  constructor(name: string, context: ZuploContext);
  get(key: string): Promise<T | undefined>;
  put(key: string, data: T, ttlSeconds: number): Promise<void>;
  delete(key: string): Promise<void>;
}

export const environment: Record<string, string | undefined>;

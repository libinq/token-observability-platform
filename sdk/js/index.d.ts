export declare const VERSION: string;

export interface InitOptions {
  /** 平台签发的 Agent Key（默认读取 AGENT_KEY / LANGFUSE_SECRET_KEY） */
  agentKey?: string;
  /** 平台地址（默认读取 LNV_TOKEN_HOST / LANGFUSE_HOST / LANGFUSE_BASE_URL，缺省 http://localhost:8080） */
  host?: string;
  flushInterval?: number;
  batchSize?: number;
  maxBuffer?: number;
  timeout?: number;
  enabled?: boolean;
  spoolDir?: string;
  release?: string;
  environment?: string;
}

export interface RemoteConfig {
  agent_id: string; agent_name: string; owner: string; org: string; public_key: string;
  prompt_capture: boolean; prompt_sample_rate: number;
  redact: { phone?: boolean; email?: boolean; idcard?: boolean; apikey?: boolean };
  refresh_interval_s: number;
}

export declare class Client {
  config: RemoteConfig;
  identity: { agentId?: string; agentName?: string; owner?: string; org?: string };
  stats: { sent: number; failedAttempts: number; dropped: number };
  ready: Promise<boolean>;
  refreshConfig(): Promise<boolean>;
  flush(): Promise<boolean>;
  shutdown(): Promise<void>;
}

export interface Usage { input?: number; output?: number; prompt_tokens?: number; completion_tokens?: number; input_tokens?: number; output_tokens?: number }

export interface ObservationHandle {
  id: string;
  traceId: string;
  update(u: { output?: unknown; input?: unknown; usage?: Usage; model?: string; metadata?: Record<string, unknown>; level?: 'DEBUG' | 'DEFAULT' | 'WARNING' | 'ERROR'; statusMessage?: string; completionStartTime?: Date | string }): this;
  firstToken(): void;
}
export interface TraceHandle {
  id: string;
  update(u: { name?: string; scenario?: string; userId?: string; sessionId?: string; metadata?: Record<string, unknown>; tags?: string[]; input?: unknown; output?: unknown }): this;
}

export declare function init(opts?: InitOptions): Client;
export declare function getClient(): Client | null;
export declare function observe<A extends unknown[], R>(opts: { name?: string; scenario?: string; kind?: 'task' | 'tool' | 'mcp' | 'retriever' | 'agent'; captureInput?: boolean; captureOutput?: boolean }, fn: (...args: A) => R | Promise<R>): (...args: A) => Promise<R>;
export declare function observe<A extends unknown[], R>(fn: (...args: A) => R | Promise<R>): (...args: A) => Promise<R>;
export declare function tag(t: { userId?: string; sessionId?: string; scenario?: string; tags?: string[]; [k: string]: unknown }): void;
export declare function trace<R>(opts: string | { name?: string; scenario?: string; userId?: string; sessionId?: string; metadata?: Record<string, unknown>; tags?: string[]; input?: unknown }, fn: (t: TraceHandle) => R | Promise<R>): Promise<R>;
export declare function span<R>(opts: string | { name: string; kind?: 'task' | 'tool' | 'mcp' | 'retriever' | 'agent'; input?: unknown; metadata?: Record<string, unknown> }, fn: (s: ObservationHandle) => R | Promise<R>): Promise<R>;
export declare function generation<R>(opts: string | { name?: string; model?: string; input?: unknown; metadata?: Record<string, unknown>; modelParameters?: Record<string, unknown> }, fn: (g: ObservationHandle) => R | Promise<R>): Promise<R>;
export declare function currentTraceId(): string | undefined;
export declare function injectHeaders(headers?: Record<string, string>): Record<string, string>;
export declare function continueTrace<R>(headers: Record<string, string | undefined> | { get(k: string): string | null }, fn: () => R): R;
export declare function flush(): Promise<boolean>;
export declare function shutdown(): Promise<void>;
export declare function wrapOpenAI<T>(client: T, opts?: { name?: string }): T;
export declare function wrapAnthropic<T>(client: T, opts?: { name?: string }): T;
export declare function redact(v: unknown, rules?: Record<string, boolean>): unknown;

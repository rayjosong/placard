import { Agent, type Dispatcher } from "undici";

export interface HttpPoolOptions {
  connections?: number;
  keepAliveTimeoutMs?: number;
  keepAliveMaxTimeoutMs?: number;
  connectTimeoutMs?: number;
}

let sharedDispatcher: Agent | null = null;

export function getSharedHttpDispatcher(options: HttpPoolOptions = {}): Dispatcher {
  if (!sharedDispatcher) {
    sharedDispatcher = new Agent({
      connections: options.connections ?? 64,
      keepAliveTimeout: options.keepAliveTimeoutMs ?? 30_000,
      keepAliveMaxTimeout: options.keepAliveMaxTimeoutMs ?? 60_000,
      connect: {
        timeout: options.connectTimeoutMs ?? 10_000,
      },
    });
  }
  return sharedDispatcher;
}

export async function closeSharedHttpDispatcher(): Promise<void> {
  if (sharedDispatcher) {
    const agent = sharedDispatcher;
    sharedDispatcher = null;
    await agent.close().catch(() => {});
  }
}

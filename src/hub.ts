import { DurableObject } from 'cloudflare:workers';
import { DEFAULT_STATION_ID, getStationStatus } from './db';
import type { StationStatus } from './types';

const encoder = new TextEncoder();
const KEEPALIVE_INTERVAL_MS = 25_000;

function encodeSseEvent(event: string, data: unknown): Uint8Array {
  return encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function encodeSsePing(): Uint8Array {
  return encoder.encode(': ping\n\n');
}

export class StationHub extends DurableObject<Env> {
  private dashboardClients = new Map<string, WritableStreamDefaultWriter<Uint8Array>>();
  private pingTimer: ReturnType<typeof setInterval> | null = null;

  private ensureKeepaliveTimer(): void {
    if (this.pingTimer !== null) return;
    this.pingTimer = setInterval(() => {
      void this.sendKeepalivePings();
    }, KEEPALIVE_INTERVAL_MS);
  }

  private stopKeepaliveTimerIfEmpty(): void {
    if (this.dashboardClients.size === 0 && this.pingTimer !== null) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private async writeToMap(
    map: Map<string, WritableStreamDefaultWriter<Uint8Array>>,
    chunk: Uint8Array
  ): Promise<void> {
    if (map.size === 0) return;
    const dead: string[] = [];
    await Promise.all(
      Array.from(map.entries()).map(async ([id, writer]) => {
        try {
          await writer.write(chunk);
        } catch {
          dead.push(id);
        }
      })
    );
    for (const id of dead) {
      const writer = map.get(id);
      map.delete(id);
      if (writer) {
        try {
          await writer.close();
        } catch {
          // ignore already closed stream
        }
      }
    }
    this.stopKeepaliveTimerIfEmpty();
  }

  private async sendKeepalivePings(): Promise<void> {
    await this.writeToMap(this.dashboardClients, encodeSsePing());
  }

  async broadcastPresence(payload: {
    server_time: number;
    station: StationStatus;
  }): Promise<void> {
    await this.writeToMap(this.dashboardClients, encodeSseEvent('presence', payload));
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const stationId = url.searchParams.get('station_id') || DEFAULT_STATION_ID;
    if (url.pathname !== '/connect/dashboard') {
      return new Response('Not found', { status: 404 });
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const station = await getStationStatus(this.env.DB, stationId, nowSec);

    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const writer = writable.getWriter();
    const clientId = crypto.randomUUID();
    this.dashboardClients.set(clientId, writer);
    this.ensureKeepaliveTimer();

    const cleanup = () => {
      if (this.dashboardClients.delete(clientId)) {
        writer.close().catch(() => {});
        this.stopKeepaliveTimerIfEmpty();
      }
    };
    request.signal.addEventListener('abort', cleanup, { once: true });

    const snapshotPayload = { server_time: nowSec, station };

    void writer.write(encodeSseEvent('snapshot', snapshotPayload)).catch(() => {
      cleanup();
    });

    return new Response(readable, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      },
    });
  }
}

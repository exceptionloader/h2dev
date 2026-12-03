/**
 * Messberichte der Clients (docs/design/M5.md 5.1, `POST /api/perf-report`): Nur mit dem Schalter
 * PERF_REPORT=on, nur mit Sitzung, 6 pro Stunde und Konto, höchstens 4 KB (BODY_LIMIT_BYTES).
 *
 * Ein Bericht hat keinen Einfluss auf das Spiel: Der Server schreibt ihn nur als Zeile
 * `client_perf` in die Telemetrie. Das Schema lässt keine Grafikkarten-Kennung und keinen
 * Gerätenamen zu (Kapitel 7, 8.9): Jedes Feld ist eine Zahl oder ein fester Name, unbekannte
 * Felder lehnt ajv ab.
 */
import type { SessionClaims } from '@heatrush/session';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

export type PerfProfile = 'low' | 'medium' | 'high';

/** Anfrage wie im Entwurf, Schreibweise der API (snake_case). */
export interface PerfReportBody {
  profile: PerfProfile;
  /** Geräteklasse des Clients (1 bis 3, wie im Grafikprofil), nie ein Gerätename. */
  device: 1 | 2 | 3;
  seconds: number;
  fps_avg: number;
  fps_p1: number;
  frame_ms_p99: number;
  draw_calls_max: number;
  triangles_max: number;
  /** Höchste Wärmestufe des Geräts im Messlauf, 0 bis 3. */
  thermal_max: number;
  heap_mb: number | null;
}

/** Zeile für die Telemetrie. Das Konto aus der Sitzung, nie eine Angabe des Clients. */
export interface ClientPerfEvent {
  type: 'client_perf';
  account: number;
  profile: PerfProfile;
  device: 1 | 2 | 3;
  seconds: number;
  fpsAvg: number;
  fpsP1: number;
  frameMsP99: number;
  drawCallsMax: number;
  trianglesMax: number;
  thermalMax: number;
  heapMb: number | null;
}

/** Ziel der Zeilen `client_perf`, wie die TelemetrySink des Game-Servers. */
export interface ApiTelemetrySink {
  emit(event: ClientPerfEvent): void;
}

/** Eine JSON-Zeile pro Ereignis auf stdout, im Format der ConsoleTelemetry des Game-Servers. */
export class ConsoleApiTelemetry implements ApiTelemetrySink {
  emit(event: ClientPerfEvent): void {
    process.stdout.write(`${JSON.stringify({ ts: Date.now(), ...event })}\n`);
  }
}

/**
 * Grenzen der Felder. Großzügig, aber endlich: Ein Messlauf dauert 5 oder 20 Minuten, mehr als
 * 1.000 Bilder pro Sekunde oder 10 Sekunden pro Bild sind Unsinn.
 */
export const PERF_FIELDS = {
  maxSeconds: 3600,
  maxFps: 1000,
  maxFrameMs: 10_000,
  maxDrawCalls: 1_000_000,
  maxTriangles: 1_000_000_000,
  maxHeapMb: 65_536,
} as const;

export const PERF_REPORT_BODY = {
  type: 'object',
  additionalProperties: false,
  required: [
    'profile',
    'device',
    'seconds',
    'fps_avg',
    'fps_p1',
    'frame_ms_p99',
    'draw_calls_max',
    'triangles_max',
    'thermal_max',
    'heap_mb',
  ],
  properties: {
    profile: { type: 'string', enum: ['low', 'medium', 'high'] },
    device: { type: 'integer', enum: [1, 2, 3] },
    seconds: { type: 'integer', minimum: 1, maximum: PERF_FIELDS.maxSeconds },
    fps_avg: { type: 'number', minimum: 0, maximum: PERF_FIELDS.maxFps },
    fps_p1: { type: 'number', minimum: 0, maximum: PERF_FIELDS.maxFps },
    frame_ms_p99: { type: 'number', minimum: 0, maximum: PERF_FIELDS.maxFrameMs },
    draw_calls_max: { type: 'integer', minimum: 0, maximum: PERF_FIELDS.maxDrawCalls },
    triangles_max: { type: 'integer', minimum: 0, maximum: PERF_FIELDS.maxTriangles },
    thermal_max: { type: 'integer', minimum: 0, maximum: 3 },
    heap_mb: {
      anyOf: [{ type: 'integer', minimum: 0, maximum: PERF_FIELDS.maxHeapMb }, { type: 'null' }],
    },
  },
} as const;

type Authenticate = (request: FastifyRequest, reply: FastifyReply) => Promise<SessionClaims | null>;

/**
 * Registriert die Route. `authenticate` prüft Sitzung, das Limit von 6 Berichten pro Stunde und
 * Konto und die Epoche (economy.ts). Ohne PERF_REPORT=on ruft app.ts das nicht auf: Die Route
 * gibt es dann nicht (404 wie jeder unbekannte Pfad).
 */
export function registerPerfReport(
  routes: FastifyInstance,
  authenticate: Authenticate,
  telemetry: ApiTelemetrySink,
  routeConfig: object,
): void {
  routes.post<{ Body: PerfReportBody }>(
    '/api/perf-report',
    { schema: { body: PERF_REPORT_BODY }, config: routeConfig },
    async (request, reply) => {
      const session = await authenticate(request, reply);
      if (session === null) return reply;
      const body = request.body;
      telemetry.emit({
        type: 'client_perf',
        account: session.account,
        profile: body.profile,
        device: body.device,
        seconds: body.seconds,
        fpsAvg: body.fps_avg,
        fpsP1: body.fps_p1,
        frameMsP99: body.frame_ms_p99,
        drawCallsMax: body.draw_calls_max,
        trianglesMax: body.triangles_max,
        thermalMax: body.thermal_max,
        heapMb: body.heap_mb,
      });
      return reply.code(204).send();
    },
  );
}

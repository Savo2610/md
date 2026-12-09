import type { Doc } from './doc';
import type { Registry } from './registry';
import type { Account } from './account';

/** Eingang „Sender“ des funk-Workers (Service Binding, siehe wrangler.jsonc). */
export interface FunkSender {
  publish(input: { text: string; files: { name: string; type: string; size: number; body: ReadableStream }[] }): Promise<{ ok: boolean; id: string; attachments: number; url: string }>;
}

export interface Env {
  DOC: DurableObjectNamespace<Doc>;
  REGISTRY: DurableObjectNamespace<Registry>;
  ACCOUNT: DurableObjectNamespace<Account>;
  IMAGES: R2Bucket;
  ASSETS: Fetcher;
  /** Fehlt lokal, wenn funk nicht mitläuft. */
  FUNK?: FunkSender;
  CREATE_LIMIT: RateLimit;
  UPLOAD_LIMIT: RateLimit;
  TURNSTILE_SITEKEY?: string;
  /** OAuth-Client (Google Cloud Console), öffentlich. */
  GOOGLE_CLIENT_ID?: string;
  /** Nur lokal: "1" meldet auf localhost ohne Google als Testkonto an. */
  DEV_LOGIN?: string;
  // Secrets
  TOTP_SECRET?: string;
  SESSION_SECRET?: string;
  API_KEY?: string;
  TURNSTILE_SECRET?: string;
  GOOGLE_CLIENT_SECRET?: string;
  /** Umzug aus der alten Packliste: Service-Account-Schlüssel (JSON) für Firebase, nur Lesen. */
  FIREBASE_SERVICE_ACCOUNT?: string;
  /** Google-Konto (E-Mail), das ohne 2FA-Code auf /admin darf. */
  ADMIN_EMAIL?: string;
}

export const registry = (env: Env) => env.REGISTRY.get(env.REGISTRY.idFromName('main'));
export const docStub = (env: Env, id: string) => env.DOC.get(env.DOC.idFromName(id));
export const accountStub = (env: Env, sub: string) => env.ACCOUNT.get(env.ACCOUNT.idFromName(`g:${sub}`));

/** Folgt einer Umbenennung (movedTo) einmal, damit API und MCP alte Links auflösen. */
export async function resolveDoc(env: Env, id: string, touch = false) {
  let stub = docStub(env, id);
  let info = await stub.info(touch);
  if (info.movedTo) {
    id = info.movedTo;
    stub = docStub(env, id);
    info = await stub.info(touch);
  }
  return { id, stub, info };
}

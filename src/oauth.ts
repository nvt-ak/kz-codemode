import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { OAuthClientProvider } from "@modelcontextprotocol/client";
import { withOAuthFileLock } from "./oauth-lock.js";


type ClientInfo = NonNullable<Awaited<ReturnType<OAuthClientProvider["clientInformation"]>>>;
type Tokens = NonNullable<Awaited<ReturnType<OAuthClientProvider["tokens"]>>>;
type Context = Parameters<OAuthClientProvider["tokens"]>[0];
type Discovery = NonNullable<Awaited<ReturnType<NonNullable<OAuthClientProvider["discoveryState"]>>>>;
type RecordData = { generation: string; clients: Record<string, ClientInfo>; tokens: Record<string, Tokens>; lastIssuer?: string; verifier?: string; discovery?: Discovery };
const empty = (): RecordData => ({ generation: randomUUID(), clients: {}, tokens: {} });

export class OAuthStore {
  private constructor(readonly directory: string, readonly key: string) {}
  static async open(directory: string, resource: string, scope: string, profile: string, trustedOrigins: string[] = []): Promise<OAuthStore> {
    if (!isAbsolute(directory) || directory.split(/[\\/]/).includes("..") || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(profile) || !scope || scope.length > 1024) throw new Error("Invalid OAuth store identity");
    const url = new URL(resource);
    if (url.username || url.password || url.hash || (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))) throw new Error("Invalid OAuth resource");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o777) !== 0o700 || (process.getuid && info.uid !== process.getuid())) throw new Error("OAuth directory must be private");
    const key = createHash("sha256").update(JSON.stringify([url.href, scope, profile, [...trustedOrigins].sort()])).digest("hex");
    return new OAuthStore(directory, key);
  }
  private async read(): Promise<RecordData | undefined> {
    const path = join(this.directory, `${this.key}.json`);
    try {
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || (info.mode & 0o777) !== 0o600 || (process.getuid && info.uid !== process.getuid())) throw new Error("OAuth credential file must be private");
      const data: unknown = JSON.parse(await readFile(path, "utf8"));
      if (!data || typeof data !== "object" || !("generation" in data) || typeof data.generation !== "string" || !("clients" in data) || !data.clients || typeof data.clients !== "object" || !("tokens" in data) || !data.tokens || typeof data.tokens !== "object") throw new Error("Invalid OAuth credential file");
      return data as RecordData;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }
  private async write(data: RecordData): Promise<void> {
    const target = join(this.directory, `${this.key}.json`);
    const temp = join(this.directory, `.${this.key}.${randomUUID()}.tmp`);
    try {
      const file = await open(temp, "wx", 0o600);
      try { await file.writeFile(JSON.stringify(data)); await file.sync(); } finally { await file.close(); }
      await rename(temp, target);
    } finally { await rm(temp, { force: true }); }
  }
  async transact<T>(fn: (data: RecordData) => Promise<T> | T): Promise<T> {
    return withOAuthFileLock(this.directory, `${this.key}.lock`, async () => {
      const data = await this.read() ?? empty();
      const result = await fn(data);
      await this.write(data);
      return result;
    });
  }
  async logout(): Promise<void> {
    await this.transact(data => { Object.assign(data, empty()); delete data.lastIssuer; delete data.verifier; delete data.discovery; });
  }
}

type ProviderOptions = { redirectUrl: string | URL; onAuthorization: (url: URL) => void | Promise<void>; state?: () => string };
export class StoredOAuthProvider implements OAuthClientProvider {
  readonly redirectUrl: string | URL;
  readonly clientMetadata;
  readonly sdkLogger = {};
  state?: () => string;
  private active = true;
  cancel(): void { this.active = false; }
  private constructor(private readonly store: OAuthStore, private readonly generation: string, private readonly onAuthorization: ProviderOptions["onAuthorization"], redirectUrl: string | URL) {
    this.redirectUrl = redirectUrl;
    this.clientMetadata = { redirect_uris: [String(redirectUrl)], client_name: "kz-codemode", token_endpoint_auth_method: "none" };
  }
  static async create(store: OAuthStore, options: ProviderOptions): Promise<StoredOAuthProvider> {
    const generation = await store.transact(data => data.generation);
    const provider = new StoredOAuthProvider(store, generation, options.onAuthorization, options.redirectUrl);
    provider.state = options.state;
    return provider;
  }
  private async access<T>(fn: (data: RecordData) => T): Promise<T> {
    return this.store.transact(data => { if (!this.active || data.generation !== this.generation) throw new Error("OAuth credentials revoked"); return fn(data); });
  }
  async clientInformation(ctx?: Context): Promise<ClientInfo | undefined> { return this.access(data => ctx ? data.clients[ctx.issuer] : data.lastIssuer ? data.clients[data.lastIssuer] : undefined); }
  async saveClientInformation(value: ClientInfo, ctx?: Context): Promise<void> { await this.access(data => { const issuer = ctx?.issuer ?? value.issuer; if (!issuer) throw new Error("Missing OAuth issuer"); data.clients[issuer] = value; }); }
  async tokens(ctx?: Context): Promise<Tokens | undefined> { return this.access(data => { const issuer = ctx?.issuer ?? data.lastIssuer; return issuer ? data.tokens[issuer] : undefined; }); }
  async saveTokens(value: Tokens, ctx?: Context): Promise<void> { await this.access(data => { const issuer = ctx?.issuer ?? value.issuer; if (!issuer) throw new Error("Missing OAuth issuer"); data.tokens[issuer] = value; data.lastIssuer = issuer; }); }
  async saveCodeVerifier(value: string): Promise<void> { await this.access(data => { data.verifier = value; }); }
  async codeVerifier(): Promise<string> { return this.access(data => { if (!data.verifier) throw new Error("Missing OAuth code verifier"); return data.verifier; }); }
  async saveDiscoveryState(value: Discovery): Promise<void> { await this.access(data => { data.discovery = value; }); }
  async discoveryState(): Promise<Discovery | undefined> { return this.access(data => data.discovery); }
  async invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): Promise<void> {
    await this.access(data => {
      if (scope === "all" || scope === "client") data.clients = {};
      if (scope === "all" || scope === "tokens") data.tokens = {};
      if (scope === "all" || scope === "verifier") delete data.verifier;
      if (scope === "all" || scope === "discovery") delete data.discovery;
    });
  }
  async redirectToAuthorization(url: URL): Promise<void> { await this.onAuthorization(url); }
}

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const browserStorage = new Map<string, string>();
let rejectNextRequest = false;
const requests: {
  path: string | undefined;
  clientId: string | null;
  grantType: string | null;
  auth?: { username: string; password: string };
}[] = [];

vi.mock("localforage", () => ({
  default: {
    getItem: async (key: string) => browserStorage.get(key) ?? null,
    setItem: async (key: string, value: string) =>
      browserStorage.set(key, value),
  },
}));
vi.mock("./after-login", () => ({ default: vi.fn() }));
vi.mock("antd", () => ({ message: { open: vi.fn() } }));

vi.mock(import("@rc-ex/core"), async (importOriginal) => {
  const { default: RingCentral } = await importOriginal();
  return {
    default: class extends RingCentral {
      constructor(...options: ConstructorParameters<typeof RingCentral>) {
        super(...options);
        this.rest.httpClient.defaults.adapter = async (config) => {
          const form = new URLSearchParams(config.data);
          requests.push({
            path: config.url,
            clientId: form.get("client_id"),
            grantType: form.get("grant_type"),
            auth: config.auth,
          });
          const status = rejectNextRequest ? 400 : 200;
          rejectNextRequest = false;
          return {
            status,
            statusText: status === 200 ? "OK" : "Bad Request",
            headers: {},
            config,
            data: {
              access_token: "test-access-token",
              refresh_token: "test-refresh-token",
            },
          };
        };
      }
    },
  };
});

const registerPopupCallback =
  vi.fn<
    (name: string, callback: (event: MessageEvent) => Promise<void>) => void
  >();

async function loadDemo() {
  vi.clearAllTimers();
  vi.resetModules();
  const { default: init } = await import("./init");
  const { default: store } = await import(".");
  await init();
  return store;
}

describe("OAuth client authentication", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("store", undefined);
    vi.stubGlobal("location", {
      origin: "https://demo.example",
      pathname: "/",
      reload: vi.fn(),
    });
    vi.stubGlobal("open", vi.fn());
    vi.stubGlobal("addEventListener", registerPopupCallback);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    registerPopupCallback.mockClear();
    browserStorage.clear();
    requests.length = 0;
    rejectNextRequest = false;
  });

  it("omits the saved JWT secret from PKCE refresh and logout, then reuses it for JWT login", async () => {
    let store = await loadDemo();
    const jwtAuth = { username: "jwt-app", password: "jwt-secret" };
    store.clientId = jwtAuth.username;
    store.clientSecret = jwtAuth.password;
    store.jwtToken = "test-jwt";
    await store.jwtFlow();
    store = await loadDemo();
    expect(requests.at(-1)).toMatchObject({
      grantType: "refresh_token",
      clientId: "jwt-app",
      auth: jwtAuth,
    });
    await store.logout();
    expect(requests.at(-1)).toMatchObject({
      path: "/restapi/oauth/revoke",
      clientId: "jwt-app",
      auth: jwtAuth,
    });

    store = await loadDemo();
    store.clientId = "pkce-app";
    await store.authCodeFlow();
    await registerPopupCallback.mock.lastCall?.[1](
      new MessageEvent("message", {
        data: { source: "oauth-callback", code: "test-code" },
      }),
    );
    expect(requests.at(-1)).toMatchObject({
      grantType: "authorization_code",
      clientId: "pkce-app",
      auth: undefined,
    });

    store = await loadDemo();
    expect(requests.at(-1)).toMatchObject({
      grantType: "refresh_token",
      clientId: "pkce-app",
      auth: undefined,
    });
    const beforePeriodicRefresh = requests.length;
    await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
    expect(requests.slice(beforePeriodicRefresh)).toMatchObject([
      { grantType: "refresh_token", clientId: "pkce-app", auth: undefined },
    ]);
    await store.logout();
    expect(requests.at(-1)).toMatchObject({
      path: "/restapi/oauth/revoke",
      clientId: "pkce-app",
      auth: undefined,
    });

    store = await loadDemo();
    store.clientId = "jwt-app";
    await store.jwtFlow();
    expect(requests.at(-1)).toMatchObject({
      grantType: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      clientId: "jwt-app",
      auth: jwtAuth,
    });
    await loadDemo();
    expect(requests.at(-1)).toMatchObject({
      grantType: "refresh_token",
      clientId: "jwt-app",
      auth: jwtAuth,
    });
  });

  it.each([
    {
      secret: "jwt-secret",
      auth: { username: "jwt-app", password: "jwt-secret" },
    },
    { secret: "", auth: undefined },
  ])(
    "refreshes cached tokens without a saved flow using the JWT default",
    async ({ secret, auth }) => {
      browserStorage.set("rcToken", "cached-access-token");
      browserStorage.set("refreshToken", "cached-refresh-token");
      browserStorage.set("clientId", "jwt-app");
      browserStorage.set("clientSecret", secret);

      await loadDemo();

      expect(requests.at(-1)).toMatchObject({
        grantType: "refresh_token",
        clientId: "jwt-app",
        auth,
      });
    },
  );

  it("keeps using PKCE for active tokens after a failed JWT login", async () => {
    browserStorage.set("authFlow", "pkce");
    browserStorage.set("rcToken", "cached-access-token");
    browserStorage.set("refreshToken", "cached-refresh-token");
    browserStorage.set("clientId", "pkce-app");
    browserStorage.set("clientSecret", "jwt-secret");
    browserStorage.set("jwtToken", "test-jwt");
    const store = await loadDemo();
    rejectNextRequest = true;

    await store.jwtFlow();
    await store.logout();

    expect(requests.at(-1)).toMatchObject({
      path: "/restapi/oauth/revoke",
      clientId: "pkce-app",
      auth: undefined,
    });
  });
});

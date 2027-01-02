/**
 * Unit tests for src/utils/identity-credential.ts: the server's one managed
 * identity credential for Azure Storage. `@azure/identity` is a stand-in: no
 * token endpoint is called.
 */

const identity = vi.hoisted(() => {
  const getToken = vi.fn(async (_scopes: string | string[]) => ({
    token: "synthetic-token",
    expiresOnTimestamp: Date.now() + 3_600_000,
  }));
  return {
    getToken,
    ManagedIdentityCredential: vi.fn(function () { return { getToken }; }),
    DefaultAzureCredential: vi.fn(function () { return { getToken }; }),
  };
});

vi.mock("@azure/identity", () => ({
  ManagedIdentityCredential: identity.ManagedIdentityCredential,
  DefaultAzureCredential: identity.DefaultAzureCredential,
}));

import {
  _resetIdentityCredentialForTesting,
  createIdentityCredential,
  identitySettingsFromEnv,
  loadManagedIdentityCredential,
  storageIdentityCredential,
} from "../../src/utils/identity-credential.js";

const SCOPE = "https://storage.azure.com/.default";
const CLIENT_ID = "00000000-0000-0000-0000-00000000c1d0";

const saved = { clientId: process.env.AZURE_CLIENT_ID, nodeEnv: process.env.NODE_ENV };

beforeEach(() => {
  vi.clearAllMocks();
  _resetIdentityCredentialForTesting();
});

afterEach(() => {
  for (const [name, value] of [["AZURE_CLIENT_ID", saved.clientId], ["NODE_ENV", saved.nodeEnv]] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  _resetIdentityCredentialForTesting();
});

describe("identitySettingsFromEnv", () => {
  it("reads the user-assigned identity's client id and production", () => {
    expect(identitySettingsFromEnv({ AZURE_CLIENT_ID: ` ${CLIENT_ID} `, NODE_ENV: "Production" })).toEqual({
      clientId: CLIENT_ID,
      production: true,
    });
  });

  it("has no client id (the system-assigned identity) when AZURE_CLIENT_ID is unset or blank", () => {
    expect(identitySettingsFromEnv({})).toEqual({ clientId: undefined, production: false });
    expect(identitySettingsFromEnv({ AZURE_CLIENT_ID: "  ", NODE_ENV: "test" })).toEqual({
      clientId: undefined,
      production: false,
    });
  });
});

describe("createIdentityCredential", () => {
  it("in production uses the managed identity alone, for the client id given", async () => {
    const credential = createIdentityCredential({ clientId: CLIENT_ID, production: true });
    // Nothing is loaded until a token is asked for.
    expect(identity.ManagedIdentityCredential).not.toHaveBeenCalled();

    const token = await credential.getToken(SCOPE);
    expect(token?.token).toBe("synthetic-token");
    expect(identity.ManagedIdentityCredential).toHaveBeenCalledTimes(1);
    expect(identity.ManagedIdentityCredential).toHaveBeenCalledWith({ clientId: CLIENT_ID });
    expect(identity.DefaultAzureCredential).not.toHaveBeenCalled();
    expect(identity.getToken).toHaveBeenCalledWith(SCOPE, undefined);
  });

  it("in production without a client id uses the system-assigned identity", async () => {
    await createIdentityCredential({ clientId: undefined, production: true }).getToken(SCOPE);
    expect(identity.ManagedIdentityCredential).toHaveBeenCalledTimes(1);
    expect(identity.ManagedIdentityCredential).toHaveBeenCalledWith();
  });

  it("outside production uses DefaultAzureCredential (a developer's sign-in), preferring the client id", async () => {
    await createIdentityCredential({ clientId: CLIENT_ID, production: false }).getToken(SCOPE);
    expect(identity.DefaultAzureCredential).toHaveBeenCalledWith({ managedIdentityClientId: CLIENT_ID });
    expect(identity.ManagedIdentityCredential).not.toHaveBeenCalled();

    await createIdentityCredential({ clientId: undefined, production: false }).getToken(SCOPE);
    expect(identity.DefaultAzureCredential).toHaveBeenLastCalledWith({});
  });

  it("makes the real credential once, however many requests ask at once", async () => {
    const credential = createIdentityCredential({ clientId: CLIENT_ID, production: true });
    await Promise.all(Array.from({ length: 20 }, () => credential.getToken(SCOPE)));
    await credential.getToken(SCOPE);
    expect(identity.ManagedIdentityCredential).toHaveBeenCalledTimes(1);
    expect(identity.getToken).toHaveBeenCalledTimes(21);
  });

  it("passes each request's options through", async () => {
    const options = { abortSignal: new AbortController().signal };
    await createIdentityCredential({ clientId: CLIENT_ID, production: true }).getToken([SCOPE], options);
    expect(identity.getToken).toHaveBeenCalledWith([SCOPE], options);
  });

  it("a token request that fails is the caller's error, and the credential is kept", async () => {
    const credential = createIdentityCredential({ clientId: CLIENT_ID, production: true });
    const refused = Object.assign(new Error("synthetic: no identity"), { name: "CredentialUnavailableError" });
    identity.getToken.mockRejectedValueOnce(refused);
    await expect(credential.getToken(SCOPE)).rejects.toBe(refused);
    await expect(credential.getToken(SCOPE)).resolves.toMatchObject({ token: "synthetic-token" });
    expect(identity.ManagedIdentityCredential).toHaveBeenCalledTimes(1);
  });

  it("a load that fails is not kept: the next request tries again", async () => {
    const credential = createIdentityCredential({ clientId: CLIENT_ID, production: true });
    identity.ManagedIdentityCredential.mockImplementationOnce(function () {
      throw new Error("synthetic: cannot construct");
    });
    await expect(credential.getToken(SCOPE)).rejects.toThrow("synthetic: cannot construct");
    await expect(credential.getToken(SCOPE)).resolves.toMatchObject({ token: "synthetic-token" });
    expect(identity.ManagedIdentityCredential).toHaveBeenCalledTimes(2);
  });
});

describe("storageIdentityCredential", () => {
  it("is one object for the life of the process", async () => {
    process.env.AZURE_CLIENT_ID = CLIENT_ID;
    process.env.NODE_ENV = "production";
    const first = storageIdentityCredential();
    expect(storageIdentityCredential()).toBe(first);
    await first.getToken(SCOPE);
    await storageIdentityCredential().getToken(SCOPE);
    expect(identity.ManagedIdentityCredential).toHaveBeenCalledTimes(1);
    expect(identity.ManagedIdentityCredential).toHaveBeenCalledWith({ clientId: CLIENT_ID });
  });
});

describe("loadManagedIdentityCredential", () => {
  it("names the user-assigned identity, or none for the system-assigned one", async () => {
    await loadManagedIdentityCredential(CLIENT_ID);
    expect(identity.ManagedIdentityCredential).toHaveBeenLastCalledWith({ clientId: CLIENT_ID });
    await loadManagedIdentityCredential(undefined);
    expect(identity.ManagedIdentityCredential).toHaveBeenLastCalledWith();
  });
});

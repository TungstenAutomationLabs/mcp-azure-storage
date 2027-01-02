/**
 * Unit tests for src/config.ts
 *
 * Tests both shared-key and managed-identity credential paths,
 * plus the validation / singleton behaviour of getStorageConfig().
 */


/** List of env vars touched by these tests — saved / restored in each run. */
const ENV_KEYS = [
  "AZURE_STORAGE_ACCOUNT_NAME",
  "AZURE_STORAGE_ACCOUNT_KEY",
  "AZURE_USE_MANAGED_IDENTITY",
  "AZURE_CLIENT_ID",
  "NODE_ENV",
  "SAS_EXPIRY_HOURS",
  "SAS_DEFAULT_PERMISSIONS",
  "AZURE_BLOB_SERVICE_URL",
  "AZURE_QUEUE_SERVICE_URL",
] as const;

describe("config", () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) saved[key] = process.env[key];
  });

  afterEach(async () => {
    for (const key of ENV_KEYS) {
      if (saved[key] !== undefined) process.env[key] = saved[key];
      else delete process.env[key];
    }
    const { _resetConfigForTesting } = await import("../src/config.js");
    _resetConfigForTesting();
  });

  // ── getStorageConfig ─────────────────────────────────────────────────────

  describe("getStorageConfig", () => {
    it("throws if AZURE_STORAGE_ACCOUNT_NAME is missing", async () => {
      delete process.env.AZURE_STORAGE_ACCOUNT_NAME;
      delete process.env.AZURE_STORAGE_ACCOUNT_KEY;

      const { _resetConfigForTesting, getStorageConfig } = await import(
        "../src/config.js"
      );
      _resetConfigForTesting();

      expect(() => getStorageConfig()).toThrow("Missing required environment");
    });

    it("throws if neither shared key nor managed identity is configured", async () => {
      process.env.AZURE_STORAGE_ACCOUNT_NAME = "myaccount";
      delete process.env.AZURE_STORAGE_ACCOUNT_KEY;
      delete process.env.AZURE_USE_MANAGED_IDENTITY;

      const { _resetConfigForTesting, getStorageConfig } = await import(
        "../src/config.js"
      );
      _resetConfigForTesting();

      expect(() => getStorageConfig()).toThrow("No credentials configured");
    });

    it("returns config with correct defaults (shared key)", async () => {
      process.env.AZURE_STORAGE_ACCOUNT_NAME = "myaccount";
      process.env.AZURE_STORAGE_ACCOUNT_KEY = "bXlrZXk=";
      delete process.env.SAS_EXPIRY_HOURS;
      delete process.env.SAS_DEFAULT_PERMISSIONS;
      delete process.env.AZURE_USE_MANAGED_IDENTITY;

      const { _resetConfigForTesting, getStorageConfig } = await import(
        "../src/config.js"
      );
      _resetConfigForTesting();

      const config = getStorageConfig();
      expect(config.accountName).toBe("myaccount");
      expect(config.accountKey).toBe("bXlrZXk=");
      expect(config.useManagedIdentity).toBe(false);
      expect(config.sasExpiryHours).toBe(24);
      expect(config.sasDefaultPermissions).toBe("rl");
    });

    it("sets useManagedIdentity when AZURE_USE_MANAGED_IDENTITY=true", async () => {
      process.env.AZURE_STORAGE_ACCOUNT_NAME = "myaccount";
      process.env.AZURE_USE_MANAGED_IDENTITY = "true";
      delete process.env.AZURE_STORAGE_ACCOUNT_KEY;

      const { _resetConfigForTesting, getStorageConfig } = await import(
        "../src/config.js"
      );
      _resetConfigForTesting();

      const config = getStorageConfig();
      expect(config.useManagedIdentity).toBe(true);
      expect(config.accountKey).toBe("");
    });

    it("accepts both shared key and managed identity together", async () => {
      process.env.AZURE_STORAGE_ACCOUNT_NAME = "myaccount";
      process.env.AZURE_STORAGE_ACCOUNT_KEY = "bXlrZXk=";
      process.env.AZURE_USE_MANAGED_IDENTITY = "true";

      const { _resetConfigForTesting, getStorageConfig } = await import(
        "../src/config.js"
      );
      _resetConfigForTesting();

      const config = getStorageConfig();
      expect(config.useManagedIdentity).toBe(true);
      expect(config.accountKey).toBe("bXlrZXk=");
    });

    it("reads optional SAS settings from env", async () => {
      process.env.AZURE_STORAGE_ACCOUNT_NAME = "myaccount";
      process.env.AZURE_STORAGE_ACCOUNT_KEY = "bXlrZXk=";
      process.env.SAS_EXPIRY_HOURS = "48";
      process.env.SAS_DEFAULT_PERMISSIONS = "rwdl";

      const { _resetConfigForTesting, getStorageConfig } = await import(
        "../src/config.js"
      );
      _resetConfigForTesting();

      const config = getStorageConfig();
      expect(config.sasExpiryHours).toBe(48);
      expect(config.sasDefaultPermissions).toBe("rwdl");
    });

    it("caches config on second call (singleton)", async () => {
      process.env.AZURE_STORAGE_ACCOUNT_NAME = "myaccount";
      process.env.AZURE_STORAGE_ACCOUNT_KEY = "bXlrZXk=";

      const { _resetConfigForTesting, getStorageConfig } = await import(
        "../src/config.js"
      );
      _resetConfigForTesting();

      const first = getStorageConfig();
      process.env.AZURE_STORAGE_ACCOUNT_NAME = "changed";
      const second = getStorageConfig();

      expect(second.accountName).toBe("myaccount");
      expect(first).toBe(second);
    });

    it("reads endpoint URL overrides when set", async () => {
      process.env.AZURE_STORAGE_ACCOUNT_NAME = "myaccount";
      process.env.AZURE_STORAGE_ACCOUNT_KEY = "bXlrZXk=";
      process.env.AZURE_BLOB_SERVICE_URL = "http://localhost:10000/myaccount";
      process.env.AZURE_QUEUE_SERVICE_URL = "http://localhost:10001/myaccount";

      const { _resetConfigForTesting, getStorageConfig } = await import(
        "../src/config.js"
      );
      _resetConfigForTesting();

      const config = getStorageConfig();
      expect(config.blobServiceUrl).toBe("http://localhost:10000/myaccount");
      expect(config.queueServiceUrl).toBe("http://localhost:10001/myaccount");
      expect(config.tableServiceUrl).toBeUndefined();
      expect(config.fileServiceUrl).toBeUndefined();
    });
  });

  // ── hasSharedKey ─────────────────────────────────────────────────────────

  describe("hasSharedKey", () => {
    it("returns true when account key is set", async () => {
      process.env.AZURE_STORAGE_ACCOUNT_NAME = "myaccount";
      process.env.AZURE_STORAGE_ACCOUNT_KEY = "bXlrZXk=";

      const { _resetConfigForTesting, hasSharedKey, getStorageConfig } = await import(
        "../src/config.js"
      );
      _resetConfigForTesting();

      expect(hasSharedKey(getStorageConfig())).toBe(true);
    });

    it("returns false in managed-identity-only mode (no key)", async () => {
      process.env.AZURE_STORAGE_ACCOUNT_NAME = "myaccount";
      process.env.AZURE_USE_MANAGED_IDENTITY = "true";
      delete process.env.AZURE_STORAGE_ACCOUNT_KEY;

      const { _resetConfigForTesting, hasSharedKey, getStorageConfig } = await import(
        "../src/config.js"
      );
      _resetConfigForTesting();

      expect(hasSharedKey(getStorageConfig())).toBe(false);
    });
  });

  // ── getSharedKeyCredential ───────────────────────────────────────────────

  describe("getSharedKeyCredential", () => {
    it("returns a StorageSharedKeyCredential when key is available", async () => {
      process.env.AZURE_STORAGE_ACCOUNT_NAME = "myaccount";
      process.env.AZURE_STORAGE_ACCOUNT_KEY = "bXlrZXk=";

      const { _resetConfigForTesting, getSharedKeyCredential, getStorageConfig } = await import(
        "../src/config.js"
      );
      _resetConfigForTesting();

      const cred = getSharedKeyCredential(getStorageConfig());
      expect(cred).toBeDefined();
      expect(cred.accountName).toBe("myaccount");
    });

    it("throws in managed-identity-only mode (no key)", async () => {
      process.env.AZURE_STORAGE_ACCOUNT_NAME = "myaccount";
      process.env.AZURE_USE_MANAGED_IDENTITY = "true";
      delete process.env.AZURE_STORAGE_ACCOUNT_KEY;

      const { _resetConfigForTesting, getSharedKeyCredential, getStorageConfig } = await import(
        "../src/config.js"
      );
      _resetConfigForTesting();

      expect(() => getSharedKeyCredential(getStorageConfig())).toThrow(
        "Signed links need the storage account key"
      );
    });
  });

  // ── getCredential ────────────────────────────────────────────────────────

  describe("getCredential", () => {
    it("returns StorageSharedKeyCredential in shared-key mode", async () => {
      process.env.AZURE_STORAGE_ACCOUNT_NAME = "myaccount";
      process.env.AZURE_STORAGE_ACCOUNT_KEY = "bXlrZXk=";
      delete process.env.AZURE_USE_MANAGED_IDENTITY;

      const { _resetConfigForTesting, getCredential, getStorageConfig } = await import(
        "../src/config.js"
      );
      _resetConfigForTesting();

      const cred = await getCredential(getStorageConfig());
      // StorageSharedKeyCredential exposes accountName
      expect((cred as any).accountName).toBe("myaccount");
    });

    it("returns the process's one managed identity credential in managed-identity mode", async () => {
      process.env.AZURE_STORAGE_ACCOUNT_NAME = "myaccount";
      process.env.AZURE_USE_MANAGED_IDENTITY = "true";
      process.env.AZURE_CLIENT_ID = "00000000-0000-0000-0000-00000000c1d0";
      process.env.NODE_ENV = "production";
      delete process.env.AZURE_STORAGE_ACCOUNT_KEY;

      // Mock @azure/identity to avoid real credential discovery
      const getToken = vi.fn(async () => ({ token: "synthetic-token", expiresOnTimestamp: Date.now() + 3_600_000 }));
      const mockManagedIdentityCredential = vi.fn().mockImplementation(function() { return { getToken }; });
      const mockDefaultAzureCredential = vi.fn();
      vi.doMock("@azure/identity", () => ({
        ManagedIdentityCredential: mockManagedIdentityCredential,
        DefaultAzureCredential: mockDefaultAzureCredential,
      }));

      const { _resetConfigForTesting, getCredential, accountCredential, getStorageConfig } = await import(
        "../src/config.js"
      );
      const { _resetIdentityCredentialForTesting } = await import("../src/utils/identity-credential.js");
      _resetConfigForTesting();
      _resetIdentityCredentialForTesting();

      const config = getStorageConfig();
      const keyCredential = vi.fn();
      const cred = getCredential(config);
      // One object for every client and call, and no key credential made.
      expect(getCredential(config)).toBe(cred);
      expect(accountCredential(config, keyCredential)).toBe(cred);
      expect(keyCredential).not.toHaveBeenCalled();
      // @azure/identity is loaded on the first token request alone.
      expect(mockManagedIdentityCredential).not.toHaveBeenCalled();

      const token = await (cred as { getToken(s: string): Promise<{ token: string }> }).getToken(
        "https://storage.azure.com/.default",
      );
      expect(token.token).toBe("synthetic-token");
      await (cred as { getToken(s: string): Promise<unknown> }).getToken("https://storage.azure.com/.default");
      expect(mockManagedIdentityCredential).toHaveBeenCalledTimes(1);
      expect(mockManagedIdentityCredential).toHaveBeenCalledWith({ clientId: "00000000-0000-0000-0000-00000000c1d0" });
      expect(mockDefaultAzureCredential).not.toHaveBeenCalled();
      expect(getToken).toHaveBeenCalledTimes(2);

      _resetIdentityCredentialForTesting();
      vi.doUnmock("@azure/identity");
    });
  });
  // ── customerStorageConfig ────────────────────────────────────────────────

  describe("customerStorageConfig", () => {
    it("reaches a customer's account with its own key, even when the server uses managed identity", async () => {
      process.env.AZURE_STORAGE_ACCOUNT_NAME = "myaccount";
      process.env.AZURE_USE_MANAGED_IDENTITY = "true";
      process.env.AZURE_BLOB_SERVICE_URL = "http://127.0.0.1:10000/myaccount";
      delete process.env.AZURE_STORAGE_ACCOUNT_KEY;

      const { _resetConfigForTesting, getStorageConfig, customerStorageConfig, getCredential, getServiceUrl } =
        await import("../src/config.js");
      _resetConfigForTesting();

      const key = Buffer.from("synthetic customer account key").toString("base64");
      const customer = customerStorageConfig(getStorageConfig(), "kdccustomeraccount", key);
      const cred = (await getCredential(customer)) as { accountName: string; computeHMACSHA256(s: string): string };
      const { createHmac } = await import("node:crypto");
      expect(cred.accountName).toBe("kdccustomeraccount");
      expect(cred.computeHMACSHA256("probe")).toBe(
        createHmac("sha256", Buffer.from(key, "base64")).update("probe", "utf8").digest("base64"),
      );
      // The server's endpoint override names the server's account, never the customer's.
      expect(getServiceUrl(customer, "blob")).toBe("https://kdccustomeraccount.blob.core.windows.net");
      expect(getServiceUrl(getStorageConfig(), "blob")).toBe("http://127.0.0.1:10000/myaccount");
    });
  });
});

/**
 * Integration: links signed with a user delegation key, against Azurite in
 * its OAuth mode, which answers Get User Delegation Key and checks a
 * delegated link's signature when it is used.
 *
 * Runs only when TEST_AZURITE_OAUTH_BLOB_URL names such an Azurite's blob
 * endpoint (HTTPS, as Azurite's OAuth mode requires), with its certificate
 * trusted through NODE_EXTRA_CA_CERTS. For example, in Git Bash:
 *
 *   openssl req -x509 -newkey rsa:2048 -nodes -keyout key.pem -out cert.pem -days 2 \
 *     -subj "/CN=127.0.0.1" -addext "subjectAltName=IP:127.0.0.1,DNS:localhost"
 *   MSYS_NO_PATHCONV=1 docker run -d --name azurite-oauth -p 127.0.0.1:21000:10000 \
 *     -v "$PWD:/certs:ro" mcr.microsoft.com/azure-storage/azurite:latest azurite-blob \
 *     --blobHost 0.0.0.0 --loose --skipApiVersionCheck --oauth basic \
 *     --cert /certs/cert.pem --key /certs/key.pem
 *   TEST_INTEGRATION=1 NODE_EXTRA_CA_CERTS="$PWD/cert.pem" \
 *     TEST_AZURITE_OAUTH_BLOB_URL=https://127.0.0.1:21000/devstoreaccount1 \
 *     npx vitest run --config vitest.integration.config.ts tests/integration/delegation-integration.test.ts
 *
 * The managed identity is a stand-in that hands out a synthetic token of the
 * shape Azurite's OAuth mode checks (issuer, audience, lifetime; it does not
 * check a token's signature). Nothing here reaches Azure.
 */

const SKIP = !process.env.TEST_INTEGRATION || !process.env.TEST_AZURITE_OAUTH_BLOB_URL;

const env = vi.hoisted(() => {
  const names = [
    "AZURE_USE_MANAGED_IDENTITY", "AZURE_STORAGE_ACCOUNT_KEY", "AZURE_STORAGE_ACCOUNT_NAME", "AZURE_CLIENT_ID",
    "NODE_ENV", "SAS_SIGNING", "SAS_PROTOCOL", "SAS_MAX_EXPIRY_MINUTES", "AZURE_BLOB_SERVICE_URL",
  ] as const;
  const saved = Object.fromEntries(names.map((n) => [n, process.env[n]])) as Record<(typeof names)[number], string | undefined>;
  return { names, saved };
});

vi.mock("@azure/identity", () => {
  const b64url = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  /** A token of the shape Azurite's OAuth mode checks; its signature is not checked. */
  function syntheticToken(): string {
    const now = Math.floor(Date.now() / 1000);
    const claims = {
      aud: "https://storage.azure.com",
      iss: "https://sts.windows.net/22222222-2222-2222-2222-222222222222/",
      iat: now - 60,
      nbf: now - 60,
      exp: now + 3600,
      oid: "11111111-1111-1111-1111-111111111111",
      tid: "22222222-2222-2222-2222-222222222222",
    };
    return `${b64url({ alg: "RS256", typ: "JWT" })}.${b64url(claims)}.${Buffer.from("synthetic").toString("base64url")}`;
  }
  class ManagedIdentityCredential {
    async getToken() {
      return { token: syntheticToken(), expiresOnTimestamp: Date.now() + 3_600_000 };
    }
  }
  return { ManagedIdentityCredential, DefaultAzureCredential: ManagedIdentityCredential };
});

import express from "express";
import request from "supertest";
import { BlobServiceClient } from "@azure/storage-blob";
import { _resetConfigForTesting, getStorageConfig } from "../../src/config.js";
import { _resetIdentityCredentialForTesting, storageIdentityCredential } from "../../src/utils/identity-credential.js";
import { _resetUserDelegationKeysForTesting } from "../../src/utils/user-delegation.js";
import { registerBlobTools } from "../../src/tools/blob-tools.js";
import { createUploadSizeGuard } from "../../src/upload-route.js";
import { serverAccount, setRequestAccount } from "../../src/accounts/request-account.js";
import { createTestApp, mcpPost, toolCallRequest, extractToolJson } from "../helpers/mcp-test-harness.js";

const CONTAINER = `delegation-it-${Date.now()}`;
const CONTENT = "signed by a user delegation key";

describe.skipIf(SKIP)("links signed with a user delegation key (Azurite OAuth)", () => {
  let service: BlobServiceClient;

  beforeAll(async () => {
    for (const name of env.names) delete process.env[name];
    process.env.AZURE_STORAGE_ACCOUNT_NAME = "devstoreaccount1";
    process.env.AZURE_BLOB_SERVICE_URL = process.env.TEST_AZURITE_OAUTH_BLOB_URL;
    process.env.AZURE_USE_MANAGED_IDENTITY = "true";
    process.env.AZURE_CLIENT_ID = "00000000-0000-0000-0000-00000000c1d0";
    process.env.NODE_ENV = "production";
    process.env.SAS_SIGNING = "user-delegation";
    process.env.SAS_PROTOCOL = "https";
    process.env.SAS_MAX_EXPIRY_MINUTES = "60";
    _resetConfigForTesting();
    _resetIdentityCredentialForTesting();
    _resetUserDelegationKeysForTesting();

    // Set up with the identity, as the server reaches the account.
    service = new BlobServiceClient(process.env.AZURE_BLOB_SERVICE_URL!, storageIdentityCredential());
    await service.createContainer(CONTAINER);
    await service.getContainerClient(CONTAINER).getBlockBlobClient("a.txt").upload(CONTENT, CONTENT.length);
  });

  afterAll(async () => {
    await service?.getContainerClient(CONTAINER).deleteIfExists();
    for (const name of env.names) {
      const value = env.saved[name];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    _resetConfigForTesting();
    _resetIdentityCredentialForTesting();
    _resetUserDelegationKeysForTesting();
  });

  it("blob-get-sas-url gives a delegated link that opens the blob", async () => {
    const app = createTestApp((server) => registerBlobTools(server, getStorageConfig()));
    const res = await mcpPost(app, toolCallRequest("blob-get-sas-url", { containerName: CONTAINER, blobName: "a.txt", expiryMinutes: 10 }));
    const { url } = extractToolJson(res);
    expect(new URL(url).searchParams.get("skoid")).toBe("11111111-1111-1111-1111-111111111111");

    const opened = await fetch(url);
    expect(opened.status).toBe(200);
    expect(await opened.text()).toBe(CONTENT);
  });

  it("a delegated link whose signature is altered is refused", async () => {
    const app = createTestApp((server) => registerBlobTools(server, getStorageConfig()));
    const res = await mcpPost(app, toolCallRequest("blob-get-sas-url", { containerName: CONTAINER, blobName: "a.txt", expiryMinutes: 10 }));
    const url = new URL(extractToolJson(res).url);
    const sig = url.searchParams.get("sig")!;
    url.searchParams.set("sig", `${sig.slice(0, -4)}AAA=`);
    const opened = await fetch(url);
    expect(opened.status).toBe(403);
  });

  it("the direct upload link of a too-large upload writes its one blob", async () => {
    const app = express();
    app.post(
      "/upload",
      (_req, res, next) => { setRequestAccount(res, serverAccount()); next(); },
      createUploadSizeGuard(8),
    );
    const res = await request(app)
      .post(`/upload?containerName=${CONTAINER}&blobName=direct.txt`)
      .set("Content-Length", "64")
      .send(Buffer.alloc(64));
    expect(res.status).toBe(413);
    const put = await fetch(res.body.directUploadUrl, {
      method: "PUT",
      headers: { "x-ms-blob-type": "BlockBlob", "content-type": "text/plain" },
      body: "direct",
    });
    expect(put.status).toBe(201);
    const read = await service.getContainerClient(CONTAINER).getBlobClient("direct.txt").downloadToBuffer();
    expect(read.toString()).toBe("direct");
  });
});

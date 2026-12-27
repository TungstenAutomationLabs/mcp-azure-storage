/**
 * The API key middleware with a customer map: the presented key decides the
 * request's account (the server's own key its own account, a customer's own
 * key that customer's account), a key that opens no account gets 401, and
 * nothing is served without an account chosen. Without a map the behaviour is
 * unchanged (tests/middleware/api-key.test.ts).
 */

const logCalls: unknown[][] = [];
vi.mock("../../src/utils/otel-logger.js", () => {
  const record = (...args: unknown[]) => { logCalls.push(args); };
  return { debug: vi.fn(record), info: vi.fn(record), warn: vi.fn(record), error: vi.fn(record) };
});

import express from "express";
import request from "supertest";
import { createApiKeyAuth, apiKeyAuth } from "../../src/middleware/api-key.js";
import {
  requestAccount,
  type CustomerKeyResolver,
  type RequestAccount,
} from "../../src/accounts/request-account.js";
import { customerStorageConfig, getStorageConfig } from "../../src/config.js";

const SERVER_KEY = "synthetic-server-key-for-auth-tests-00001";
const CUSTOMER_KEY = "synthetic-customer-key-for-auth-tests-0001";
const CUSTOMER: RequestAccount = {
  config: customerStorageConfig(getStorageConfig(), "kdcaaaaaaaaaaaaaaaaaaaaa", Buffer.from("k").toString("base64")),
  customerId: "t_01aaaaaaaaaaaaaaaaaaaaaaaa",
};

function resolver(overrides: Partial<CustomerKeyResolver> = {}): CustomerKeyResolver {
  return {
    match: (k) => (k === CUSTOMER_KEY ? CUSTOMER : null),
    resolve: async (k) => (k === CUSTOMER_KEY ? CUSTOMER : null),
    ...overrides,
  };
}

/** An app whose handler answers with the account authentication chose. */
function appWith(customers: CustomerKeyResolver | null) {
  const app = express();
  app.use(express.json());
  app.use("/mcp", createApiKeyAuth({ customers }));
  app.post("/mcp", (_req, res) => {
    const account = requestAccount(res);
    res.json({ accountName: account.config.accountName, customerId: account.customerId });
  });
  return app;
}

let savedKey: string | undefined;
beforeEach(() => {
  savedKey = process.env.MCP_API_KEY;
  process.env.MCP_API_KEY = SERVER_KEY;
  logCalls.length = 0;
});
afterEach(() => {
  if (savedKey === undefined) delete process.env.MCP_API_KEY;
  else process.env.MCP_API_KEY = savedKey;
  const logged = JSON.stringify(logCalls);
  expect(logged).not.toContain(SERVER_KEY);
  expect(logged).not.toContain(CUSTOMER_KEY);
});

describe("createApiKeyAuth with a customer map", () => {
  it("opens the server's own account with MCP_API_KEY", async () => {
    const res = await request(appWith(resolver())).post("/mcp").set("X-API-Key", SERVER_KEY).send({});
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ accountName: getStorageConfig().accountName, customerId: null });
  });

  it("opens the customer's own account with its own key (X-API-Key or Bearer)", async () => {
    const app = appWith(resolver());
    for (const req of [
      request(app).post("/mcp").set("X-API-Key", CUSTOMER_KEY),
      request(app).post("/mcp").set("Authorization", `Bearer ${CUSTOMER_KEY}`),
    ]) {
      const res = await req.send({});
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ accountName: "kdcaaaaaaaaaaaaaaaaaaaaa", customerId: CUSTOMER.customerId });
    }
  });

  it("refuses a key that opens no account with 401", async () => {
    const res = await request(appWith(resolver())).post("/mcp").set("X-API-Key", "no-such-key").send({});
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ jsonrpc: "2.0", error: { code: -32002, message: "Invalid API key" } });
  });

  it("refuses with 401 when resolving the key fails, and opens nothing", async () => {
    const failing = resolver({ resolve: async () => { throw new Error(`vault down ${CUSTOMER_KEY}`); } });
    const res = await request(appWith(failing)).post("/mcp").set("X-API-Key", CUSTOMER_KEY).send({});
    expect(res.status).toBe(401);
    expect(JSON.stringify(logCalls)).toContain("Customer key resolution failed");
  });

  it("still refuses a request with no key with 401", async () => {
    const res = await request(appWith(resolver())).post("/mcp").send({});
    expect(res.status).toBe(401);
    expect(res.body.error.message).toMatch(/Missing API key/);
  });

  it("still fails closed (503) when MCP_API_KEY is not set, whatever key is presented", async () => {
    delete process.env.MCP_API_KEY;
    const res = await request(appWith(resolver())).post("/mcp").set("X-API-Key", CUSTOMER_KEY).send({});
    expect(res.status).toBe(503);
  });

  it("never asks the customer map about the server's own key", async () => {
    const resolve = vi.fn(async () => CUSTOMER);
    await request(appWith(resolver({ resolve }))).post("/mcp").set("X-API-Key", SERVER_KEY).send({});
    expect(resolve).not.toHaveBeenCalled();
  });
});

describe("apiKeyAuth without a customer map (unchanged)", () => {
  function plainApp() {
    const app = express();
    app.use(express.json());
    app.use("/mcp", apiKeyAuth);
    app.post("/mcp", (_req, res) => { res.json({ accountName: requestAccount(res).config.accountName }); });
    return app;
  }

  it("opens the server's own account with MCP_API_KEY", async () => {
    const res = await request(plainApp()).post("/mcp").set("X-API-Key", SERVER_KEY).send({});
    expect(res.body.accountName).toBe(getStorageConfig().accountName);
  });

  it("refuses any other key with 403, as before", async () => {
    const res = await request(plainApp()).post("/mcp").set("X-API-Key", CUSTOMER_KEY).send({});
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ jsonrpc: "2.0", error: { code: -32002, message: "Invalid API key" } });
  });
});

describe("requestAccount", () => {
  it("refuses a request no authentication chose an account for", async () => {
    const app = express();
    app.get("/x", (_req, res) => {
      try {
        requestAccount(res);
        res.json({ served: true });
      } catch (err) {
        res.status(500).json({ error: (err as Error).message });
      }
    });
    const res = await request(app).get("/x");
    expect(res.status).toBe(500);
    expect(res.body.error).toBe("No storage account was chosen for this request");
  });
});

/**
 * Tests for src/utils/error-log.ts: an Azure error is logged by its codes and
 * status, never by Azure's own message; any other error by its message.
 */

import { errorLogAttributes } from "../../src/utils/error-log.js";

describe("errorLogAttributes", () => {
  it("logs an Azure error by its structured code, Azure code and status alone", () => {
    const err = new Error(
      "The specified container does not exist.\nRequestId:6f1e2d3c-401e-0042\nTime:2026-12-29T10:00:00Z",
    ) as Error & Record<string, unknown>;
    err.name = "RestError";
    err.statusCode = 404;
    err.code = "ContainerNotFound";

    const attributes = errorLogAttributes(err);

    expect(attributes).toEqual({ errorCode: "not_found", azureCode: "ContainerNotFound", status: 404 });
    expect(JSON.stringify(attributes)).not.toContain("RequestId");
  });

  it("logs an Azure error that has no status by its codes", () => {
    const err = new Error("getaddrinfo ENOTFOUND acct.blob.core.windows.net") as Error & Record<string, unknown>;
    err.name = "RestError";
    err.code = "REQUEST_SEND_ERROR";

    expect(errorLogAttributes(err)).toEqual({ errorCode: "backend", azureCode: "REQUEST_SEND_ERROR" });
  });

  it("logs a managed identity that could not get a token by the error's name, never its message", () => {
    const err = new Error(
      "ManagedIdentityCredential: synthetic failure for client 00000000-0000-0000-0000-00000000c1d0 at http://169.254.169.254",
    );
    err.name = "CredentialUnavailableError";

    const attributes = errorLogAttributes(err);

    expect(attributes).toEqual({ errorCode: "backend", identityError: "CredentialUnavailableError" });
    expect(JSON.stringify(attributes)).not.toContain("00000000");
    expect(JSON.stringify(attributes)).not.toContain("169.254");
  });

  it("logs any other error by its message, as before", () => {
    expect(errorLogAttributes(new Error("Unexpected end of form"))).toEqual({ error: "Unexpected end of form" });
    expect(errorLogAttributes("socket hang up")).toEqual({ error: "socket hang up" });
  });
});

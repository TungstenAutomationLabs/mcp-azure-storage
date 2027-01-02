/**
 * POST /upload -- Direct file upload via multipart form-data (streaming).
 *
 * This REST endpoint bypasses the MCP JSON-RPC transport entirely, allowing
 * any HTTP client (curl, Python, browser, CI/CD) to upload files directly
 * to Azure Blob Storage without base64 encoding.
 *
 * The file is streamed directly from the HTTP request to Azure Blob Storage
 * via busboy + BlockBlobClient.uploadStream. No temp files, no full-file
 * buffering in memory. This keeps RSS bounded even for multi-GB uploads.
 *
 * If Content-Length exceeds MAX_UPLOAD_BYTES, the request is rejected
 * early with a 413 response that includes a pre-signed write link for the one
 * blob named in the query, so the caller can upload directly to Azure
 * Storage, bypassing this server.
 *
 * Usage:
 *   curl -X POST https://<host>/upload \
 *     -H "X-API-Key: <key>" \
 *     -F "file=@./report.pdf" \
 *     -F "containerName=my-container" \
 *     -F "blobName=reports/2024/report.pdf"
 *
 * Security: Protected by the same API key middleware as /mcp.
 *
 * Every upload, and the direct upload link a too-large request is given, is for
 * the request's account alone: the account the API key middleware chose from
 * the presented key (accounts/request-account). Kept apart from server.ts,
 * which starts listening when imported, so the route can be tested as it runs.
 *
 * @module upload-route
 */

import type { Request, Response, NextFunction } from "express";
import Busboy from "busboy";
import { PassThrough } from "stream";
import { BlobServiceClient, BlobSASPermissions } from "@azure/storage-blob";
import { type StorageConfig, getCredential, getServiceUrl } from "./config.js";
import { signBlobLink } from "./utils/sas-signing.js";
import { DelegationKeyUnavailableError, delegationKeyReason } from "./utils/delegation-key-error.js";
import { accountLogAttributes, requestAccount } from "./accounts/request-account.js";
import { debug, error as logError } from "./utils/otel-logger.js";
import { errorLogAttributes } from "./utils/error-log.js";
import { type ErrorCode, identityErrorKind, identityErrorMessage, mapRestError } from "./utils/errors.js";

// -- BlobServiceClient for /upload --------------------------------------------
// One client per account configuration, reused across uploads as the single
// client of earlier versions was. With managed identity every client shares
// the server's one credential, which keeps its token. Keyed by the
// configuration object itself: the server's own is one object for the life of
// the process, and a customer's is a new object each time its secrets are
// read, so a client is never shared between accounts and one built with an
// old key is dropped with it.
const uploadClients = new WeakMap<StorageConfig, BlobServiceClient>();

async function uploadBlobServiceClient(config: StorageConfig): Promise<BlobServiceClient> {
  let client = uploadClients.get(config);
  if (!client) {
    client = new BlobServiceClient(getServiceUrl(config, "blob"), getCredential(config));
    uploadClients.set(config, client);
  }
  return client;
}

/** What a client is told when an upload fails. */
interface UploadFailureAnswer {
  code: ErrorCode;
  error: string;
  suggestion: string;
}

const CHECK_LOGS = "Upload failed. Check server logs for details.";

/**
 * What a client is told when an upload fails: the structured error's code and
 * a fixed sentence for it, each answer built here from literals, never the
 * error's own text (Azure's message carries its request id and time, and an
 * identity error's can name the identity). The cause is in the log, by its
 * codes (utils/error-log).
 */
function uploadFailureAnswer(error: unknown, isTimeout: boolean): UploadFailureAnswer {
  if (isTimeout) {
    return {
      code: "backend",
      error: "The upload timed out.",
      suggestion: "The upload timed out. For large files, use a write SAS URL to upload directly to Azure Blob Storage.",
    };
  }
  const identityKind = identityErrorKind(error);
  if (identityKind) {
    return { code: "backend", error: identityErrorMessage(identityKind), suggestion: CHECK_LOGS };
  }
  switch (mapRestError(error).code) {
    case "not_found":
      return { code: "not_found", error: "The container does not exist.", suggestion: CHECK_LOGS };
    case "already_exists":
      return { code: "already_exists", error: "The blob already exists.", suggestion: CHECK_LOGS };
    case "lease_lost":
      return { code: "lease_lost", error: "The blob is leased by another client.", suggestion: CHECK_LOGS };
    case "immutable":
      return { code: "immutable", error: "The blob is protected by an immutability policy or legal hold.", suggestion: CHECK_LOGS };
    case "archived":
      return { code: "archived", error: "The blob is archived.", suggestion: CHECK_LOGS };
    case "too_large":
      return { code: "too_large", error: "File too large", suggestion: CHECK_LOGS };
    case "rate_limited":
      return { code: "rate_limited", error: "Azure Storage is busy; try again later.", suggestion: CHECK_LOGS };
    case "invalid":
      return { code: "invalid", error: "Azure Storage refused the request as invalid.", suggestion: CHECK_LOGS };
    case "forbidden":
      return { code: "forbidden", error: "Azure Storage refused the request.", suggestion: CHECK_LOGS };
    default:
      return { code: "backend", error: "The upload failed.", suggestion: CHECK_LOGS };
  }
}

/** A container name Azure accepts: 3 to 63 lower-case letters, digits and single hyphens, a letter or digit at each end. */
const CONTAINER_NAME = /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){2,62}$/;

/** The longest blob name Azure accepts. */
const MAX_BLOB_NAME_LENGTH = 1024;

/** Characters a direct upload link's blob name may not hold: control characters and backslashes. */
const REFUSED_BLOB_NAME_CHARACTERS = /[\u0000-\u001f\u007f\\]/;

/**
 * The direct upload link for a too-large upload: for the one blob named in
 * the query, write only, with SAS_PROTOCOL, for UPLOAD_LINK_EXPIRY_MINUTES
 * within SAS_MAX_EXPIRY_MINUTES, signed as SAS_SIGNING says
 * (utils/sas-signing). Null when the names are not ones Azure accepts, or
 * the link cannot be signed (no key, or no user delegation key).
 */
async function directUploadLink(
  res: Response,
  containerName: unknown,
  blobName: unknown,
): Promise<{ url: string; minutes: number; expiresOn: Date } | null> {
  if (typeof containerName !== "string" || !CONTAINER_NAME.test(containerName)) return null;
  if (
    typeof blobName !== "string"
    || blobName.length === 0
    || blobName.length > MAX_BLOB_NAME_LENGTH
    || REFUSED_BLOB_NAME_CHARACTERS.test(blobName)
  ) {
    return null;
  }
  try {
    // The request's account: the direct upload link opens it alone.
    const config = requestAccount(res).config;
    const minutes = Math.min(config.uploadLinkExpiryMinutes, config.sasMaxExpiryMinutes);
    const expiresOn = new Date(Date.now() + minutes * 60_000);
    const { url } = await signBlobLink(config, {
      containerName,
      blobName,
      permissions: BlobSASPermissions.parse("w"),
      expiresOn,
    });
    return { url, minutes, expiresOn };
  } catch (err: unknown) {
    // No link: the 413 is answered without one, as when no key was set. Only
    // values of a closed set are logged, never the error's text.
    debug(
      "No direct upload link for a too-large upload",
      err instanceof DelegationKeyUnavailableError
        ? { errorCode: "delegation_key_unavailable", reason: delegationKeyReason(err) }
        : { errorCode: "backend" },
    );
    return null;
  }
}

/**
 * Content-Length pre-check middleware.
 *
 * If the Content-Length header indicates a file larger than the configured
 * limit, reject immediately with 413 and a helpful JSON body. For requests
 * that include a containerName and blobName in the query string, we include
 * a signed write link for that one blob so the caller can upload directly to
 * Azure Storage instead.
 *
 * This fires BEFORE busboy starts consuming the request body, so the
 * connection is closed cleanly -- no partial reads, no hung streams.
 */
export function createUploadSizeGuard(maxUploadBytes: number) {
  return async function uploadSizeGuard(req: Request, res: Response, next: NextFunction): Promise<void> {
    const contentLength = parseInt(req.headers["content-length"] || "0", 10);

    if (contentLength > maxUploadBytes) {
      // Query params are available before body parsing.
      const direct = await directUploadLink(res, req.query.containerName, req.query.blobName);

      res.status(413).json({
        code: "too_large",
        error: "File too large",
        maxBytes: maxUploadBytes,
        suggestion: "Reduce file size or split into parts",
        ...(direct && {
          directUploadUrl: direct.url,
          directUploadMethod: "PUT",
          directUploadHeaders: { "x-ms-blob-type": "BlockBlob" },
          expiresInHours: direct.minutes / 60,
          expiresOn: direct.expiresOn.toISOString(),
        }),
      });
      return;
    }

    next();
  };
}

/**
 * Streaming upload handler using busboy.
 *
 * Parses multipart/form-data on the fly. The file field ("file") is piped
 * through a metered PassThrough that enforces the upload limit (MAX_UPLOAD_BYTES) at the stream
 * level, then directly to Azure Blob Storage via BlockBlobClient.uploadStream.
 *
 * Because uploadStream commits the blob only after ALL blocks are uploaded
 * (via commitBlockList), aborting the stream mid-upload means the final
 * commit never happens and no partial blob is visible.
 *
 * Form fields (containerName, blobName, metadata) may arrive before or after
 * the file -- busboy emits them in order, so we collect fields as they arrive
 * and start the Azure upload only once the file stream begins. Field
 * validation happens after busboy's "close" event when all parts have been
 * received.
 */
export function createUploadHandler(maxUploadBytes: number) {
  return function uploadHandler(req: Request, res: Response): void {
    // The account authentication chose from the presented key, and only it.
    const account = requestAccount(res);

    // Guard: Content-Type must be multipart/form-data
    const ct = req.headers["content-type"] || "";
    if (!ct.includes("multipart/form-data")) {
      res.status(400).json({ error: "Expected Content-Type: multipart/form-data" });
      return;
    }

    // -- State for collecting form parts --
    const fields: Record<string, string> = {};
    let fileReceived = false;
    let fileName = "";
    let mimeType = "application/octet-stream";
    let bytesReceived = 0;
    let limitExceeded = false;
    let responded = false;    // guard against double-response
    let uploadPromise: Promise<void> | null = null;
    let filePassThrough: PassThrough | null = null;
    let uploadError: Error | null = null; // captured upload rejection (see .catch below)

    // -- Constants for Azure upload --
    const UPLOAD_BUFFER_SIZE = 4 * 1024 * 1024; // 4 MiB per block
    const MAX_BUFFERS = 4;                       // bounded concurrency

    const bb = Busboy({
      headers: req.headers as Record<string, string>,
      limits: {
        fileSize: maxUploadBytes,
        files: 1,        // accept exactly one file field
      },
    });

    // -- Field handler -- collect containerName, blobName, metadata --
    bb.on("field", (name: string, value: string) => {
      fields[name] = value;
    });

    // -- File handler -- stream to Azure via PassThrough --
    bb.on("file", (name: string, stream, info) => {
      if (name !== "file") {
        // Drain unexpected file fields
        stream.resume();
        return;
      }

      fileReceived = true;
      fileName = info.filename;
      mimeType = info.mimeType || "application/octet-stream";

      // Guard: containerName must be available before the file part arrives.
      // If the file part is sent before the required fields, the upload promise
      // would return early without consuming filePassThrough, causing busboy to
      // stall on back-pressure and the request to hang forever.
      if (!fields.containerName) {
        // Drain the incoming file stream to prevent back-pressure hang
        stream.resume();
        if (!res.headersSent) {
          responded = true;
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            error: "invalid_field_order",
            message: "containerName and blobName fields must appear before the file part in the multipart form",
          }));
        }
        return;
      }

      // Metered PassThrough -- counts bytes and enforces limit
      filePassThrough = new PassThrough();
      // Attach an error handler to prevent unhandled 'error' events from
      // crashing the process when destroy(err) is called (e.g. client abort,
      // too_large, missing_field). The actual error is handled by the upload
      // promise's catch block.
      filePassThrough.on("error", (err) => {
        debug(`Upload stream error: ${err.message}`);
      });

      stream.on("data", (chunk: Buffer) => {
        bytesReceived += chunk.length;
        if (bytesReceived > maxUploadBytes && !limitExceeded) {
          limitExceeded = true;
          // Destroy the PassThrough to signal abort to uploadStream.
          // This causes uploadStream to reject before committing.
          filePassThrough!.destroy(new Error("too_large"));
          stream.destroy();
        }
      });

      // busboy emits 'limit' when fileSize limit is hit
      stream.on("limit", () => {
        if (!limitExceeded) {
          limitExceeded = true;
          filePassThrough!.destroy(new Error("too_large"));
        }
      });

      // Handle errors on the busboy file sub-stream. When the request is
      // destroyed mid-upload, pipe() does NOT propagate errors from source
      // to destination, so we must catch them here and forward to the
      // PassThrough to abort the Azure upload.
      stream.on("error", (err: Error) => {
        debug(`Busboy file stream error: ${err.message}`);
        if (filePassThrough && !filePassThrough.destroyed) {
          filePassThrough.destroy(err);
        }
      });

      stream.pipe(filePassThrough);

      //
      // CRITICAL: Attach .catch() immediately to prevent an unhandled
      // rejection if the upload rejects and bb.on("close") never fires
      // (which happens when the client aborts and req is destroyed --
      // busboy does not guarantee a "close" event on upstream abort).
      // The actual error is handled either by the bb.on("close") try/catch
      // (when close does fire) or by the req.on("close") cleanup below
      // (when the client disconnects). The .catch() here is purely a
      // safety net to ensure the rejection is always observed.
      uploadPromise = (async () => {
        const containerName = fields.containerName;
        const blobName = fields.blobName || fileName;

        if (!containerName) {
          // Fields haven't arrived yet -- upload will be started in close handler
          return;
        }

        const blobServiceClient = await uploadBlobServiceClient(account.config);
        const containerClient = blobServiceClient.getContainerClient(containerName);
        const blockBlobClient = containerClient.getBlockBlobClient(blobName);

        await blockBlobClient.uploadStream(
          filePassThrough!,
          UPLOAD_BUFFER_SIZE,
          MAX_BUFFERS,
          {
            blobHTTPHeaders: { blobContentType: mimeType },
          }
        );
      })().catch((err: unknown) => {
        // CRITICAL: Absorb the rejection so it NEVER becomes an unhandled
        // rejection. When the client aborts mid-upload, req is destroyed,
        // which destroys filePassThrough, which causes uploadStream to
        // reject. However, busboy does NOT guarantee a "close" event when
        // its source stream is destroyed, so bb.on("close") may never
        // fire to await this promise. Without this .catch(), the rejected
        // promise has no observer -> Node.js exits with unhandled rejection.
        //
        // We store the error in uploadError so bb.on("close") (if it fires)
        // can inspect it and respond to the client appropriately.
        uploadError = err instanceof Error ? err : new Error(String(err));
        const msg = uploadError.message;
        if (msg !== "client_aborted" && msg !== "too_large" && msg !== "missing_field") {
          // An Azure error by its codes and status, never Azure's own message (utils/error-log).
          logError("Upload stream error (caught safety net)", { ...errorLogAttributes(uploadError), ...accountLogAttributes(account) });
        } else {
          debug(`Upload stream terminated: ${msg}`);
        }
        // Do NOT re-throw -- the promise must resolve so it is never unhandled.
      });
    });

    // -- Close handler -- all parts received; validate and respond --
    bb.on("close", async () => {
      if (responded) return;

      // -- Check if the stream limit was exceeded --
      if (limitExceeded) {
        responded = true;
        if (!res.headersSent) {
          res.status(413).json({
            code: "too_large",
            error: "File too large",
            maxBytes: maxUploadBytes,
            suggestion: "Reduce file size or split into parts",
          });
        }
        return;
      }

      // -- Validate required fields --
      if (!fileReceived) {
        responded = true;
        res.status(400).json({ error: "No file provided. Send a multipart form with a 'file' field." });
        return;
      }

      const containerName = fields.containerName;
      if (!containerName) {
        responded = true;
        // Destroy the PassThrough to abort any pending upload
        filePassThrough?.destroy(new Error("missing_field"));
        res.status(400).json({ error: "Missing required field: containerName" });
        return;
      }

      const blobName = fields.blobName || fileName;
      if (!blobName) {
        responded = true;
        filePassThrough?.destroy(new Error("missing_field"));
        res.status(400).json({ error: "Missing required field: blobName (or upload a file with a filename)" });
        return;
      }

      // -- Parse optional metadata --
      let metadata: Record<string, string> | undefined;
      if (fields.metadata) {
        try {
          metadata = JSON.parse(fields.metadata);
        } catch {
          responded = true;
          filePassThrough?.destroy(new Error("invalid_metadata"));
          res.status(400).json({ error: "Invalid metadata JSON. Provide a JSON object string, e.g. '{\"author\":\"Alice\"}'" });
          return;
        }
      }

      try {
        // If upload was already started (containerName was available when file arrived),
        // just wait for it to complete. Otherwise, start it now.
        if (uploadPromise) {
          await uploadPromise;
          // Check if the upload was aborted (error absorbed by .catch above)
          if (uploadError) {
            throw uploadError;
          }
          // If the upload promise resolved without actually calling uploadStream
          // (because containerName wasn't available), we need to do it now
          if (!fields.containerName) {
            // This branch shouldn't normally happen -- containerName was checked above
            throw new Error("containerName not available for upload");
          }
        }

        // If uploadPromise was null (no file handler fired -- shouldn't happen since
        // fileReceived is true above), or if containerName wasn't available when the
        // file handler fired, do the upload now.
        if (!uploadPromise || !fields.containerName) {
          // containerName was validated above, so this is the deferred-upload path
          const blobServiceClient = await uploadBlobServiceClient(account.config);
          const containerClient = blobServiceClient.getContainerClient(containerName);
          const blockBlobClient = containerClient.getBlockBlobClient(blobName);

          await blockBlobClient.uploadStream(
            filePassThrough!,
            UPLOAD_BUFFER_SIZE,
            MAX_BUFFERS,
            {
              blobHTTPHeaders: { blobContentType: mimeType },
            }
          );
        }

        // -- Set metadata (separate call, after blob is committed) --
        if (metadata && Object.keys(metadata).length > 0) {
          const blobServiceClient = await uploadBlobServiceClient(account.config);
          const containerClient = blobServiceClient.getContainerClient(containerName);
          const blockBlobClient = containerClient.getBlockBlobClient(blobName);
          await blockBlobClient.setMetadata(metadata);
        }

        responded = true;
        res.status(200).json({
          success: true,
          blobName,
          containerName,
          contentType: mimeType,
          size: bytesReceived,
          metadataSet: metadata ? Object.keys(metadata).length : 0,
        });
      } catch (error: unknown) {
        if (responded) return;
        responded = true;
        // Used only to recognise the route's own markers and a timeout; never
        // sent to the client or logged.
        const message = error instanceof Error ? error.message : "";

        // Check if client aborted -- no point responding to a dead connection
        if (message === "client_aborted") {
          debug("Upload aborted by client (bb.close path)");
          return;
        }

        // Check if this was a limit error from our metered stream
        if (message === "too_large") {
          if (!res.headersSent) {
            res.status(413).json({
              code: "too_large",
              error: "File too large",
              maxBytes: maxUploadBytes,
              suggestion: "Reduce file size or split into parts",
            });
          }
          return;
        }

        // An Azure error by its codes and status, never Azure's own message (utils/error-log).
        logError("Upload error", { ...errorLogAttributes(error), ...accountLogAttributes(account) });
        if (!res.headersSent) {
          const isTimeout = message.includes("timeout") || message.includes("ETIMEDOUT");
          res.status(isTimeout ? 504 : 500).json(uploadFailureAnswer(error, isTimeout));
        }
      }
    });

    // -- Error handler -- busboy parse errors --
    bb.on("error", (err: Error) => {
      if (responded) return;
      responded = true;
      filePassThrough?.destroy(err);
      logError("Busboy parse error", { error: err.message });
      if (!res.headersSent) {
        res.status(400).json({ code: "invalid", error: "The multipart form could not be parsed." });
      }
    });

    // -- Request error handler --
    // When the underlying TCP socket errors (ECONNRESET, EPIPE during client
    // abort), Node.js emits an 'error' event on req. Without a listener,
    // this becomes an uncaught exception that crashes the process.
    req.on("error", (err: Error) => {
      debug(`Upload request stream error: ${err.message}`);
      if (filePassThrough && !filePassThrough.destroyed) {
        filePassThrough.destroy(new Error("client_aborted"));
      }
    });

    // -- Client abort -- destroy streams to stop processing --
    // Since Node.js 16, `close` fires when the request body has been fully
    // received (normal completion) as well as on genuine disconnect. We must
    // check `req.complete` to distinguish the two: `true` means the body was
    // fully consumed (normal), `false` means the client disconnected early.
    req.on("close", () => {
      if (!req.complete && !res.writableFinished) {
        // Client disconnected before upload completed
        debug("Client disconnected mid-upload, destroying streams");
        if (filePassThrough && !filePassThrough.destroyed) {
          filePassThrough.destroy(new Error("client_aborted"));
        }
        // Destroy busboy to prevent it from hanging on partial data.
        // This is a no-op if busboy already finished.
        bb.destroy();
      }
    });

    // Pipe the incoming request into busboy
    req.pipe(bb);
  };
}

/**
 * Signing links (SAS) for one account: every signing path of the server
 * (`blob-get-sas-url`, `blob-read` with `returnUrl`, `blob-get-container-sas`,
 * `util-refresh-blob-sas`, `util-refresh-container-sas`, and the direct upload
 * link a too-large `/upload` is given) signs here, so each is signed the same
 * way: with the account key, or with a user delegation key fetched with the
 * managed identity, as `sasSigningMode(config)` says. Under
 * `user-delegation` the key is never used, even when one is set.
 *
 * @module utils/sas-signing
 */

import {
  type BlobSASPermissions,
  type BlobSASSignatureValues,
  type ContainerSASPermissions,
  generateBlobSASQueryParameters,
} from "@azure/storage-blob";
import {
  type StorageConfig,
  getBlobServiceBaseUrl,
  getSasProtocol,
  getSharedKeyCredential,
  sasSigningMode,
} from "../config.js";
import { buildContentDisposition } from "./content-disposition.js";
import { userDelegationKeyFor } from "./user-delegation.js";

/**
 * The SAS query string for `values` on `config`'s account, signed as
 * `sasSigningMode(config)` says.
 *
 * @throws {DelegationKeyUnavailableError} When a user delegation key cannot be fetched.
 * @throws {Error} When the account key is needed and there is none.
 */
export async function signBlobSas(config: StorageConfig, values: BlobSASSignatureValues): Promise<string> {
  if (sasSigningMode(config) === "user-delegation") {
    const key = await userDelegationKeyFor(config);
    return generateBlobSASQueryParameters(values, key, config.accountName).toString();
  }
  return generateBlobSASQueryParameters(values, getSharedKeyCredential(config)).toString();
}

/** A link to one blob. */
export interface BlobLinkRequest {
  readonly containerName: string;
  readonly blobName: string;
  readonly permissions: BlobSASPermissions;
  readonly expiresOn: Date;
  /** `attachment` signs a Content-Disposition naming the blob; `inline` signs `inline`. */
  readonly contentDisposition?: "attachment" | "inline";
}

/** A signed link to one blob: its URL and its SAS token. */
export async function signBlobLink(
  config: StorageConfig,
  request: BlobLinkRequest,
): Promise<{ url: string; sasToken: string }> {
  const values: BlobSASSignatureValues = {
    containerName: request.containerName,
    blobName: request.blobName,
    permissions: request.permissions,
    startsOn: new Date(),
    expiresOn: request.expiresOn,
    protocol: getSasProtocol(config),
  };
  if (request.contentDisposition === "attachment") {
    values.contentDisposition = buildContentDisposition(request.blobName);
  } else if (request.contentDisposition === "inline") {
    values.contentDisposition = "inline";
  }
  const sasToken = await signBlobSas(config, values);
  const url = `${getBlobServiceBaseUrl(config)}/${request.containerName}/${request.blobName}?${sasToken}`;
  return { url, sasToken };
}

/** A container SAS: its token, and a connection string that uses it. */
export async function signContainerSas(
  config: StorageConfig,
  request: { containerName: string; permissions: ContainerSASPermissions; expiresOn: Date },
): Promise<{ sasToken: string; connectionString: string }> {
  const sasToken = await signBlobSas(config, {
    containerName: request.containerName,
    permissions: request.permissions,
    startsOn: new Date(),
    expiresOn: request.expiresOn,
    protocol: getSasProtocol(config),
  });
  const connectionString =
    `DefaultEndpointsProtocol=https;BlobEndpoint=${getBlobServiceBaseUrl(config)};SharedAccessSignature=${sasToken}`;
  return { sasToken, connectionString };
}

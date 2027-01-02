/**
 * The file share service client for one account, shared by the file share
 * tools and resources.
 *
 * With managed identity, Azure Files over REST takes a token only from a
 * request that declares the backup intent (`x-ms-file-request-intent:
 * backup`), which the SDK sends when `fileRequestIntent` is set. With the
 * account key nothing changes. Over a token, Azure Files serves file and
 * directory operations; share-level operations (listing, creating and
 * deleting shares) are refused by Azure and answer its error.
 *
 * @module utils/fileshare-client
 */

import { ShareServiceClient, StorageSharedKeyCredential } from "@azure/storage-file-share";
import { type StorageConfig, accountCredential, getServiceUrl } from "../config.js";

/**
 * A file share service client for `config`'s account: its managed identity
 * with `useManagedIdentity` (with the backup intent), else its shared key.
 *
 * @param config - The request's account configuration.
 */
export function createShareServiceClient(config: StorageConfig): ShareServiceClient {
  const credential = accountCredential(config, (name, key) => new StorageSharedKeyCredential(name, key));
  const url = getServiceUrl(config, "file");
  return config.useManagedIdentity
    ? new ShareServiceClient(url, credential, { fileRequestIntent: "backup" })
    : new ShareServiceClient(url, credential);
}

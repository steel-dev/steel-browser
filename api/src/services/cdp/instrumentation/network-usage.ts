import type { Protocol } from "puppeteer-core";
import type { NetworkUsage } from "../../../modules/sessions/sessions.schema.js";

/**
 * Returns a fresh zeroed summary.
 *
 * Callers own the returned object and may store it on a session snapshot, so
 * this deliberately allocates a new object instead of sharing a constant.
 */
export function createEmptyNetworkUsage(): NetworkUsage {
  return {
    requestCount: 0,
    responseCount: 0,
    bytesSent: 0,
    bytesReceived: 0,
    downloadBytes: 0,
    failedRequests: 0,
  };
}

const nonNegative = (value: number): number => (Number.isFinite(value) && value > 0 ? value : 0);

/**
 * Accumulates the network activity observed for one session.
 *
 * A tracker is attached to the CDP sessions that belong to a single Steel
 * session. Keeping the counters on an instance (rather than on the CDPService)
 * means requests from another session can never update this session's numbers.
 *
 * Byte semantics:
 * - `bytesSent` counts request body bytes. CDP does not expose the encoded wire
 *   size of request headers, so headers are not included.
 * - `bytesReceived` counts the encoded response bytes Chrome reports in
 *   `Network.loadingFinished`.
 * - `downloadBytes` counts the unique download bytes reported through
 *   `Browser.downloadProgress`. Progress events repeat cumulative values, so
 *   only increases over the previously seen value for a download are added.
 */
export class NetworkUsageTracker {
  private requestCount = 0;
  private responseCount = 0;
  private bytesSent = 0;
  private bytesReceived = 0;
  private downloadBytes = 0;
  private failedRequests = 0;
  private readonly downloads = new Map<string, number>();

  recordRequest(request: Pick<Protocol.Network.Request, "postData">): void {
    this.requestCount += 1;
    if (request.postData) {
      this.bytesSent += Buffer.byteLength(request.postData);
    }
  }

  recordResponse(): void {
    this.responseCount += 1;
  }

  recordLoadingFinished(encodedDataLength: number): void {
    this.bytesReceived += nonNegative(encodedDataLength);
  }

  recordRequestFailed(): void {
    this.failedRequests += 1;
  }

  recordDownloadProgress(guid: string, receivedBytes: number): void {
    const bytes = nonNegative(receivedBytes);
    const previous = this.downloads.get(guid) ?? 0;
    if (bytes <= previous) return;

    this.downloadBytes += bytes - previous;
    this.downloads.set(guid, bytes);
  }

  snapshot(): NetworkUsage {
    return {
      requestCount: this.requestCount,
      responseCount: this.responseCount,
      bytesSent: this.bytesSent,
      bytesReceived: this.bytesReceived,
      downloadBytes: this.downloadBytes,
      failedRequests: this.failedRequests,
    };
  }
}

import type { RequestLimiter } from "../Utils/ConcurrentRequestExecutor";

/** 同一平台共享限流器，每个批次独立终止。 */
export interface ConcurrentRequestOptions {
   readonly limiter?: RequestLimiter;
   readonly signal?: AbortSignal;
}

import {
  type AssetLike,
  type StackerConfig,
  findSiblings,
  getEligibility,
  isCompleteGroup,
  orderForStack,
} from './matching.ts';

export type HttpRequest = (
  url: string,
  options?: { method?: string; headers?: Record<string, string>; body?: string },
) => { ok: unknown; status: number; body: string };

export type Logger = { debug: (message: string) => void; info: (message: string) => void };

export type StackResult =
  | { action: 'skipped'; reason: string }
  | { action: 'stacked'; stackId: string; assetIds: string[] };

type SearchResponse = { assets?: { items?: AssetLike[] } };

/** `GET /api/assets/{id}` includes the stack; search results never do. */
type AssetWithStack = { id: string; stack?: { id: string } | null };

export class ApiError extends Error {
  readonly status: number;

  constructor(method: string, path: string, status: number, body: string) {
    super(`raw-jpg-stacker: ${method} ${path} failed with ${status}: ${body.slice(0, 500)}`);
    this.status = status;
  }
}

const send = <T>(request: HttpRequest, config: StackerConfig, method: 'GET' | 'POST', path: string, body?: unknown): T => {
  const headers: Record<string, string> = { Accept: 'application/json', 'x-api-key': config.apiKey };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  const response = request(`${config.serverUrl}/api${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

  if (response.status < 200 || response.status >= 300) {
    throw new ApiError(method, path, response.status, response.body);
  }

  return (response.body ? JSON.parse(response.body) : {}) as T;
};

/**
 * The stack id that every asset of the group is already in, or undefined. Lookup failures count as
 * "not stacked", so the caller reports its own error instead of a lookup error.
 */
const findSharedStack = (request: HttpRequest, config: StackerConfig, assetIds: string[]): string | undefined => {
  try {
    const stackIds = new Set(
      assetIds.map((id) => send<AssetWithStack>(request, config, 'GET', `/assets/${encodeURIComponent(id)}`).stack?.id ?? ''),
    );
    const [only] = stackIds;
    return stackIds.size === 1 && only ? only : undefined;
  } catch {
    return undefined;
  }
};

/** Server-side search: same file stem, images only, not already stacked, around the same capture time. */
export const buildSearchQuery = (asset: AssetLike, stem: string, config: StackerConfig) => {
  const filter: Record<string, unknown> = {
    originalFileName: { startsWith: `${stem}.` },
    type: { eq: 'IMAGE' },
  };

  if (config.maxTimeDifferenceSeconds > 0) {
    const takenAt = new Date(asset.fileCreatedAt).getTime();
    if (!Number.isNaN(takenAt)) {
      // one extra second of slack; the exact check happens client-side
      const window = (config.maxTimeDifferenceSeconds + 1) * 1000;
      filter.takenAt = {
        gte: new Date(takenAt - window).toISOString(),
        lte: new Date(takenAt + window).toISOString(),
      };
    }
  }

  return { filter, withStacked: false, withExif: true, size: 100 };
};

export const stackAsset = (
  asset: AssetLike,
  config: StackerConfig,
  request: HttpRequest,
  log: Logger = { debug: () => {}, info: () => {} },
): StackResult => {
  const eligibility = getEligibility(asset, config);
  if (!eligibility.ok) {
    log.debug(`raw-jpg-stacker: skip ${asset.originalFileName}: ${eligibility.reason}`);
    return { action: 'skipped', reason: eligibility.reason };
  }

  const search = send<SearchResponse>(request, config, 'POST', '/search/metadata', buildSearchQuery(asset, eligibility.stem, config));
  const siblings = findSiblings(asset, search.assets?.items ?? [], config);
  const group = orderForStack([asset, ...siblings], config);

  if (!isCompleteGroup(group, config)) {
    const reason = siblings.length === 0 ? 'no matching RAW/JPEG sibling yet' : 'group has no RAW + JPEG/HEIC pair';
    log.debug(`raw-jpg-stacker: skip ${asset.originalFileName}: ${reason}`);
    return { action: 'skipped', reason };
  }

  const assetIds = group.map(({ id }) => id);
  const names = group.map(({ originalFileName }) => originalFileName).join(' + ');

  let stack: { id: string };
  try {
    stack = send<{ id: string }>(request, config, 'POST', '/stacks', { assetIds });
  } catch (error) {
    // Both files of a pair often finish metadata extraction at the same moment, so the partner's run
    // can create this stack first. Immich then rejects our insert (one stack per cover asset) with a
    // 500. That is a win for the partner, not a failure: check before reporting an error.
    const shared = error instanceof ApiError && error.status >= 500 ? findSharedStack(request, config, assetIds) : undefined;
    if (!shared) {
      throw error;
    }
    log.info(`raw-jpg-stacker: ${names} already stacked by a parallel run (stack ${shared})`);
    return { action: 'skipped', reason: 'already stacked by a parallel run' };
  }

  log.info(`raw-jpg-stacker: stacked ${names} (stack ${stack.id})`);
  return { action: 'stacked', stackId: stack.id, assetIds };
};

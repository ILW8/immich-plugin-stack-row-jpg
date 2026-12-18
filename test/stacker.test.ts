import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  type AssetLike,
  findSiblings,
  orderForStack,
  parseExposureTime,
  parseExtensionList,
  resolveConfig,
  shotMismatch,
  splitFileName,
} from '../src/matching.ts';
import { type HttpRequest, buildSearchQuery, stackAsset } from '../src/stacker.ts';

const OWNER = 'owner-1';
const config = resolveConfig({ apiKey: 'key' });

let counter = 0;
const asset = (originalFileName: string, overrides: Partial<AssetLike> = {}): AssetLike => ({
  id: `id-${originalFileName}-${counter++}`,
  ownerId: OWNER,
  type: 'IMAGE',
  originalFileName,
  fileCreatedAt: '2026-10-20T10:00:00.000Z',
  stackId: null,
  exifInfo: { make: 'SONY', model: 'ILCE-7M4' },
  ...overrides,
});

/**
 * Fake Immich API: answers search with `library`, records every call. `stacks` maps an asset id to
 * the stack `GET /api/assets/{id}` reports for it (unlisted: none); a missing asset answers 404.
 */
const fakeServer = (library: AssetLike[], stackStatus = 201, stacks: Record<string, string> = {}) => {
  const calls: { url: string; method?: string; body: any; headers?: Record<string, string> }[] = [];
  const request: HttpRequest = (url, options) => {
    const body = options?.body ? JSON.parse(options.body) : undefined;
    calls.push({ url, method: options?.method, body, headers: options?.headers });
    if (url.endsWith('/api/search/metadata')) {
      const prefix = body.filter.originalFileName.startsWith.toLowerCase();
      const items = library.filter((a) => a.originalFileName.toLowerCase().startsWith(prefix) && !a.stackId);
      return { ok: true, status: 200, body: JSON.stringify({ assets: { items } }) };
    }
    if (url.endsWith('/api/stacks')) {
      const answer = stackStatus < 300 ? { id: 'stack-1' } : { message: 'Failed to create stack' };
      return { ok: stackStatus < 300, status: stackStatus, body: JSON.stringify(answer) };
    }
    const assetMatch = url.match(/\/api\/assets\/([^/]+)$/);
    if (assetMatch && options?.method === 'GET') {
      const id = decodeURIComponent(assetMatch[1]);
      if (!library.some((a) => a.id === id)) {
        return { ok: false, status: 404, body: 'not found' };
      }
      const stack = stacks[id] ? { id: stacks[id], primaryAssetId: 'any', assetCount: 2 } : null;
      return { ok: true, status: 200, body: JSON.stringify({ id, stack }) };
    }
    return { ok: false, status: 404, body: 'not found' };
  };
  return { request, calls };
};

describe('config', () => {
  it('requires an API key', () => {
    assert.throws(() => resolveConfig({}), /API key/);
    assert.throws(() => resolveConfig({ apiKey: '   ' }), /API key/);
  });

  it('applies defaults', () => {
    assert.equal(config.serverUrl, 'http://localhost:2283');
    assert.equal(config.primary, 'JPEG/HEIC');
    assert.equal(config.maxTimeDifferenceSeconds, 2);
    assert.equal(config.matchCamera, true);
    assert.equal(config.matchShot, true);
    assert.ok(config.rawExtensions.includes('arw'));
  });

  it('normalises server URL and extension lists', () => {
    const custom = resolveConfig({
      apiKey: 'k',
      serverUrl: 'http://immich-server:2283/api/',
      rawExtensions: ' .ARW; cr3 ,nef',
      maxTimeDifferenceSeconds: 0,
    });
    assert.equal(custom.serverUrl, 'http://immich-server:2283');
    assert.deepEqual(custom.rawExtensions, ['arw', 'cr3', 'nef']);
    assert.equal(custom.maxTimeDifferenceSeconds, 0);
  });

  it('falls back when the extension list is empty', () => {
    assert.deepEqual(parseExtensionList('', ['jpg']), ['jpg']);
  });
});

describe('splitFileName', () => {
  it('splits on the last dot', () => {
    assert.deepEqual(splitFileName('DSC01234.ARW'), { stem: 'DSC01234', ext: 'arw' });
    assert.deepEqual(splitFileName('trip.day1.JPG'), { stem: 'trip.day1', ext: 'jpg' });
    assert.equal(splitFileName('README'), undefined);
    assert.equal(splitFileName('.hidden'), undefined);
  });
});

describe('findSiblings', () => {
  it('pairs RAW and JPEG with the same stem', () => {
    const jpg = asset('DSC01234.JPG');
    const raw = asset('DSC01234.ARW');
    assert.deepEqual(findSiblings(jpg, [jpg, raw], config), [raw]);
  });

  it('is case-insensitive on stem and extension', () => {
    const jpg = asset('dsc01234.jpg');
    const raw = asset('DSC01234.ARW');
    assert.deepEqual(findSiblings(jpg, [raw], config), [raw]);
  });

  it('ignores files whose stem only shares a prefix', () => {
    const jpg = asset('DSC0123.JPG');
    assert.deepEqual(findSiblings(jpg, [asset('DSC01234.ARW'), asset('DSC0123-edit.ARW')], config), []);
  });

  it('ignores another owner, a different camera, or a capture time too far apart', () => {
    const jpg = asset('DSC01234.JPG');
    const candidates = [
      asset('DSC01234.ARW', { ownerId: 'someone-else' }),
      asset('DSC01234.ARW', { exifInfo: { make: 'Canon', model: 'EOS R5' } }),
      asset('DSC01234.ARW', { fileCreatedAt: '2026-10-20T10:00:05.000Z' }),
    ];
    assert.deepEqual(findSiblings(jpg, candidates, config), []);
  });

  it('accepts sub-second differences and missing camera info', () => {
    const jpg = asset('DSC01234.JPG', { fileCreatedAt: '2026-10-20T10:00:00.640Z' });
    const raw = asset('DSC01234.ARW', { exifInfo: null });
    assert.deepEqual(findSiblings(jpg, [raw], config), [raw]);
  });

  it('can disable time and camera checks', () => {
    const relaxed = resolveConfig({ apiKey: 'k', maxTimeDifferenceSeconds: 0, matchCamera: false });
    const jpg = asset('DSC01234.JPG');
    const raw = asset('DSC01234.ARW', { fileCreatedAt: '2025-01-01T00:00:00Z', exifInfo: { make: 'Canon' } });
    assert.deepEqual(findSiblings(jpg, [raw], relaxed), [raw]);
  });

  it('does not pair two files with the same extension (duplicates)', () => {
    const jpg = asset('DSC01234.JPG');
    assert.deepEqual(findSiblings(jpg, [asset('DSC01234.jpg')], config), []);
  });

  it('skips stacked, trashed, video, and unconfigured files', () => {
    const jpg = asset('DSC01234.JPG');
    const candidates = [
      asset('DSC01234.ARW', { stackId: 'existing' }),
      asset('DSC01234.CR3', { isTrashed: true }),
      asset('DSC01234.MP4', { type: 'VIDEO' }),
      asset('DSC01234.XMP'),
    ];
    assert.deepEqual(findSiblings(jpg, candidates, config), []);
  });

  it('returns nothing when the asset itself is not eligible', () => {
    const png = asset('DSC01234.PNG');
    assert.deepEqual(findSiblings(png, [asset('DSC01234.ARW')], config), []);
  });
});

describe('parseExposureTime', () => {
  it('reads fractions, decimals and numbers', () => {
    assert.equal(parseExposureTime('1/500'), 0.002);
    assert.equal(parseExposureTime(' 1 / 4 '), 0.25);
    assert.equal(parseExposureTime('0.5'), 0.5);
    assert.equal(parseExposureTime('30'), 30);
    assert.equal(parseExposureTime(0.002), 0.002);
  });

  it('rejects empty, zero and garbage values', () => {
    for (const value of ['', '  ', '0', '1/0', 'abc', null, undefined, Number.NaN, -1]) {
      assert.equal(parseExposureTime(value), undefined, String(value));
    }
  });
});

describe('shot settings', () => {
  // As Immich stored a real Sony NEX-5R RAW + JPEG pair (asset_exif, 2026-12-18)
  const shot = {
    make: 'SONY',
    model: 'NEX-5R',
    lensModel: 'Sony E 55-210mm F4.5-6.3 OSS',
    fNumber: 13,
    exposureTime: '1/500',
    iso: 400,
    focalLength: 210,
    dateTimeOriginal: '2025-10-02T06:55:29.000Z',
  };
  const jpg = asset('DSC00711.JPG', { exifInfo: shot });

  it('pairs files whose shot fields all match', () => {
    const raw = asset('DSC00711.ARW', { exifInfo: { ...shot } });
    assert.equal(shotMismatch(jpg, raw), undefined);
    assert.deepEqual(findSiblings(jpg, [raw], config), [raw]);
  });

  it('treats equal values in other notations as the same', () => {
    const raw = asset('DSC00711.ARW', {
      exifInfo: { ...shot, exposureTime: 0.002, lensModel: ' sony e 55-210mm f4.5-6.3 oss ', fNumber: 13.0000001 },
    });
    assert.equal(shotMismatch(jpg, raw), undefined);
  });

  it('names the first field that differs, and refuses the pair', () => {
    const cases: [Partial<typeof shot>, string][] = [
      [{ dateTimeOriginal: '2025-10-02T06:55:30.000Z' }, 'capture second'],
      [{ lensModel: 'E 18-55mm F3.5-5.6 OSS' }, 'lens'],
      [{ fNumber: 11 }, 'aperture'],
      [{ exposureTime: '1/250' }, 'shutter speed'],
      [{ iso: 800 }, 'ISO'],
      [{ focalLength: 55 }, 'focal length'],
    ];
    for (const [change, field] of cases) {
      const raw = asset('DSC00711.ARW', { exifInfo: { ...shot, ...change } });
      assert.equal(shotMismatch(jpg, raw), field);
      assert.deepEqual(findSiblings(jpg, [raw], config), [], field);
    }
  });

  it('compares the capture time to the second, ignoring milliseconds', () => {
    const raw = asset('DSC00711.ARW', { exifInfo: { ...shot, dateTimeOriginal: '2025-10-02T06:55:29.640Z' } });
    assert.equal(shotMismatch(jpg, raw), undefined);
  });

  it('skips fields that either file lacks', () => {
    const sparse = asset('DSC00711.ARW', { exifInfo: { make: 'SONY', model: 'NEX-5R', lensModel: null, iso: 400 } });
    assert.equal(shotMismatch(jpg, sparse), undefined);
    assert.equal(shotMismatch(jpg, asset('DSC00711.ARW', { exifInfo: null })), undefined);
  });

  it('can be turned off', () => {
    const relaxed = resolveConfig({ apiKey: 'k', matchShot: false });
    const raw = asset('DSC00711.ARW', { exifInfo: { ...shot, iso: 3200 } });
    assert.deepEqual(findSiblings(jpg, [raw], relaxed), [raw]);
  });
});

describe('orderForStack', () => {
  const raw = asset('IMG_0001.CR3', { id: 'b' });
  const jpg = asset('IMG_0001.JPG', { id: 'c' });
  const heic = asset('IMG_0001.HEIC', { id: 'a' });

  it('puts the JPEG first by default, preferring earlier extensions', () => {
    assert.deepEqual(
      orderForStack([raw, heic, jpg], config).map((a) => a.originalFileName),
      ['IMG_0001.JPG', 'IMG_0001.HEIC', 'IMG_0001.CR3'],
    );
  });

  it('puts the RAW first when configured', () => {
    const rawFirst = resolveConfig({ apiKey: 'k', primary: 'RAW' });
    assert.equal(orderForStack([jpg, raw], rawFirst)[0], raw);
  });

  it('is deterministic regardless of which file triggered', () => {
    assert.deepEqual(orderForStack([raw, jpg], config), orderForStack([jpg, raw], config));
  });
});

describe('buildSearchQuery', () => {
  it('searches by stem prefix with a time window, unstacked images only', () => {
    const query = buildSearchQuery(asset('DSC01234.JPG'), 'DSC01234', config);
    assert.deepEqual(query.filter.originalFileName, { startsWith: 'DSC01234.' });
    assert.deepEqual(query.filter.type, { eq: 'IMAGE' });
    assert.deepEqual(query.filter.takenAt, { gte: '2026-10-20T09:59:57.000Z', lte: '2026-10-20T10:00:03.000Z' });
    assert.equal(query.withStacked, false);
    assert.equal(query.withExif, true);
  });

  it('omits the time window when disabled', () => {
    const query = buildSearchQuery(asset('A.JPG'), 'A', resolveConfig({ apiKey: 'k', maxTimeDifferenceSeconds: 0 }));
    assert.equal(query.filter.takenAt, undefined);
  });
});

describe('stackAsset', () => {
  it('creates a stack with the JPEG as cover, sending the API key', () => {
    const jpg = asset('DSC01234.JPG');
    const raw = asset('DSC01234.ARW');
    const { request, calls } = fakeServer([jpg, raw, asset('DSC09999.ARW')]);

    const result = stackAsset(raw, config, request);

    assert.deepEqual(result, { action: 'stacked', stackId: 'stack-1', assetIds: [jpg.id, raw.id] });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, 'http://localhost:2283/api/search/metadata');
    assert.equal(calls[0].headers?.['x-api-key'], 'key');
    assert.equal(calls[1].url, 'http://localhost:2283/api/stacks');
    assert.deepEqual(calls[1].body, { assetIds: [jpg.id, raw.id] });
  });

  it('waits when the sibling has not been uploaded yet', () => {
    const raw = asset('DSC01234.ARW');
    const { request, calls } = fakeServer([raw]);
    assert.equal(stackAsset(raw, config, request).action, 'skipped');
    assert.equal(calls.length, 1);
  });

  it('does not call the API for ineligible assets', () => {
    const { request, calls } = fakeServer([]);
    assert.equal(stackAsset(asset('clip.MOV', { type: 'VIDEO' }), config, request).action, 'skipped');
    assert.equal(stackAsset(asset('A.JPG', { stackId: 's' }), config, request).action, 'skipped');
    assert.equal(calls.length, 0);
  });

  it('surfaces API errors so the workflow run is logged as failed', () => {
    const jpg = asset('X.JPG');
    const raw = asset('X.ARW');
    const { request, calls } = fakeServer([jpg, raw], 400);
    assert.throws(() => stackAsset(jpg, config, request), /POST \/stacks failed with 400/);
    assert.equal(calls.length, 2, 'a 4xx is never the race, so no stack lookup');
  });
});

describe('stackAsset when both files of a pair run at once', () => {
  // As seen with Immich 3.4.2 on 2026-12-18: 26 of 166 pairs in one import hit this
  it('reports a skip when the partner run already made the stack', () => {
    const jpg = asset('_DSC6455.JPG');
    const raw = asset('_DSC6455.ARW');
    const { request, calls } = fakeServer([jpg, raw], 500, { [jpg.id]: 'stack-p', [raw.id]: 'stack-p' });
    const logged: string[] = [];

    const result = stackAsset(raw, config, request, { debug: () => {}, info: (m) => logged.push(m) });

    assert.deepEqual(result, { action: 'skipped', reason: 'already stacked by a parallel run' });
    assert.deepEqual(
      calls.map(({ method, url }) => `${method} ${url.replace('http://localhost:2283', '')}`),
      ['POST /api/search/metadata', 'POST /api/stacks', `GET /api/assets/${jpg.id}`, `GET /api/assets/${raw.id}`],
    );
    assert.equal(calls[2].body, undefined, 'GET sends no body');
    assert.equal(calls[2].headers?.['Content-Type'], undefined);
    assert.equal(calls[2].headers?.['x-api-key'], 'key');
    assert.deepEqual(logged, ['raw-jpg-stacker: _DSC6455.JPG + _DSC6455.ARW already stacked by a parallel run (stack stack-p)']);
  });

  it('still fails when the assets are not in one stack', () => {
    const jpg = asset('Y.JPG');
    const raw = asset('Y.ARW');
    for (const stacks of [{}, { [jpg.id]: 'stack-p' }, { [jpg.id]: 'stack-p', [raw.id]: 'stack-q' }]) {
      const { request } = fakeServer([jpg, raw], 500, stacks);
      assert.throws(() => stackAsset(jpg, config, request), /POST \/stacks failed with 500/, JSON.stringify(stacks));
    }
  });

  it('reports the stack error, not the lookup error, when the lookup fails', () => {
    const jpg = asset('Z.JPG');
    const raw = asset('Z.ARW');
    const { request } = fakeServer([jpg, raw], 500);
    const failingLookup: HttpRequest = (url, options) =>
      options?.method === 'GET' ? { ok: false, status: 401, body: 'unauthorized' } : request(url, options);
    assert.throws(() => stackAsset(jpg, config, failingLookup), /POST \/stacks failed with 500/);
  });
});

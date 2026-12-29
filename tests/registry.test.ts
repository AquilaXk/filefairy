import { describe, it, expect } from 'vitest';
import {
  FORMAT_REGISTRY,
  detectFormatFromFilename,
  getFormatByExtension,
  getAvailableTargetFormats,
  getAllFormats,
} from '@/lib/registry';
import {
  CLIENT_FORMAT_REGISTRY,
  CLIENT_REGISTRY_STATS,
  getAllClientFormats,
  getAvailableClientTargetFormats,
} from '@/lib/registry-client';
import { REGISTRY_STATS } from '@/lib/registry-stats';

describe('Format Registry & Lookup Tests', () => {
  it('should have all key format categories defined', () => {
    const formats = getAllFormats();
    const categories = new Set(formats.map((f) => f.category));

    expect(categories.has('image')).toBe(true);
    expect(categories.has('document')).toBe(true);
    expect(categories.has('data')).toBe(true);
    expect(categories.has('archive')).toBe(true);
  });

  it('should accurately detect formats from extensions with case insensitivity', () => {
    expect(detectFormatFromFilename('photo.PNG')?.id).toBe('png');
    expect(detectFormatFromFilename('DOCUMENT.PDF')?.id).toBe('pdf');
    expect(detectFormatFromFilename('data.metrics.CSV')?.id).toBe('csv');
    expect(detectFormatFromFilename('archive.tar.gz')?.id).toBe('gz');
    expect(detectFormatFromFilename('archive.tar.bz2')).toBeUndefined(); // Unregistered extension returns undefined
    expect(detectFormatFromFilename('bundle.ZIP')?.id).toBe('zip');
    expect(detectFormatFromFilename('noextension')).toBeUndefined();
  });

  it('should retrieve target conversion options for given formats', () => {
    const pngTargets = getAvailableTargetFormats('png');
    const targetIds = pngTargets.map((t) => t.id);

    // The advertised targets, pinned: a pair added or withdrawn changes these lists on purpose.
    expect(targetIds).toEqual([
      'jpg', 'jpeg', 'webp', 'avif', 'tiff', 'gif', 'bmp', 'ico', 'pdf', 'zip',
      'eps', 'icns', 'odd', 'png', 'ps', 'psd', 'xps', 'hocr', 'alto', 'svg',
    ]);

    const csvTargets = getAvailableTargetFormats('csv');
    expect(csvTargets.map((t) => t.id)).toEqual(['xlsx', 'json', 'ndjson', 'tsv', 'parquet', 'html', 'yaml', 'pdf', 'ods', 'xls', 'zip', 'jpg', 'png']);
  });

  it('should return empty targets for unknown format', () => {
    expect(getAvailableTargetFormats('nonexistent_format')).toEqual([]);
  });

  it('keeps CLIENT_FORMAT_REGISTRY and CLIENT_REGISTRY_STATS strictly aligned with FORMAT_REGISTRY', () => {
    const serverIds = Object.keys(FORMAT_REGISTRY);
    const clientIds = Object.keys(CLIENT_FORMAT_REGISTRY);
    expect(clientIds).toEqual(serverIds);
    expect(getAllClientFormats().length).toBe(getAllFormats().length);

    for (const id of serverIds) {
      const server = FORMAT_REGISTRY[id];
      const client = CLIENT_FORMAT_REGISTRY[id];
      expect(client).toEqual({
        id: server.id,
        name: server.name,
        extension: server.extension,
        category: server.category,
        targetFormats: server.targetFormats,
      });
      expect(getAvailableClientTargetFormats(id).map((f) => f.id)).toEqual(
        getAvailableTargetFormats(id).map((f) => f.id)
      );
    }

    expect(CLIENT_REGISTRY_STATS.formatCount).toBe(REGISTRY_STATS.formatCount);
    expect(CLIENT_REGISTRY_STATS.categoryCount).toBe(REGISTRY_STATS.categoryCount);
    expect(CLIENT_REGISTRY_STATS.pairCount).toBe(REGISTRY_STATS.pairCount);
    expect(CLIENT_REGISTRY_STATS.categories.map((c) => [c.id, c.count, c.formats.map((f) => f.id)])).toEqual(
      REGISTRY_STATS.categories.map((c) => [c.id, c.count, c.formats.map((f) => f.id)])
    );
  });
});

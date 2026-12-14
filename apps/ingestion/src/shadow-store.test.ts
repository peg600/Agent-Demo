import { beforeEach, describe, expect, it, vi } from 'vitest';
import { applyShadow, isolatedTarget } from './shadow-store.js';
import type { ShadowRow } from './source-plan.js';

const mock = vi.hoisted(() => ({
  connect: vi.fn(),
  query: vi.fn(),
  end: vi.fn(),
}));
vi.mock('pg', () => ({
  Client: class {
    connect = mock.connect;
    query = mock.query;
    end = mock.end;
  },
}));
const url = 'postgresql://127.0.0.1:55433/gard_e2e_shadow';
const rows = [{ source_key: 'fixture' }] as ShadowRow[];

describe('isolated shadow writes', () => {
  beforeEach(() => {
    mock.query.mockReset().mockResolvedValue({ rowCount: 0 });
    mock.query.mockResolvedValueOnce({ rows: [{ name: 'gard_e2e_shadow' }] });
  });

  it('rejects a live, remote or redirected target before opening a connection', async () => {
    for (const target of [
      undefined,
      'postgres://localhost/gard_agent',
      'postgres://example.org/gard_e2e_test',
      url + '?host=example.org',
      url + '#other',
      'http://localhost/gard_e2e_test',
    ]) {
      await expect(applyShadow(rows, target)).rejects.toThrow();
    }
    expect(mock.connect).not.toHaveBeenCalled();
    expect(isolatedTarget(url).href).toBe(url);
  });

  it('rechecks immutable rows even on a repeated import with no inserts', async () => {
    mock.query.mockImplementation(async (sql: string) => ({
      rowCount: sql.includes('SELECT i.version_id') ? 1 : 0,
    }));
    await expect(applyShadow(rows, url)).resolves.toEqual({
      insertedSources: 0,
      insertedVersions: 0,
      insertedRefs: 0,
      matched: 1,
    });
    expect(mock.query).toHaveBeenLastCalledWith('COMMIT');
    expect(mock.end).toHaveBeenCalledOnce();
  });

  it('rolls back the entire transaction if readback does not match', async () => {
    await expect(applyShadow(rows, url)).rejects.toThrow('Shadow comparison failed');
    expect(mock.query).toHaveBeenLastCalledWith('ROLLBACK');
    expect(mock.end).toHaveBeenCalledOnce();
  });
});

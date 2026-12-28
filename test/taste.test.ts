import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { clipPage } from '../src/apps/clip-page.js';
import { HOOK_REQUESTER, TasteService, type NewOptionSet, type TasteConfig } from '../src/taste/index.js';
import { parseDrafts } from '../src/taste/options.js';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function service(config: TasteConfig = {}, now?: () => number) {
  const dir = mkdtempSync(join(tmpdir(), 'taste-'));
  dirs.push(dir);
  const dbPath = join(dir, 'taste.db');
  const open = () => new TasteService({ dbPath, config, ...(now ? { now } : {}) });
  const rows = (table: string) => {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      return db.prepare(`SELECT * FROM ${table}`).all() as Record<string, unknown>[];
    } finally {
      db.close();
    }
  };
  return { open, rows };
}

const newSet = (extra: Partial<NewOptionSet> = {}): NewOptionSet => ({
  medium: 'image',
  request: 'a fox',
  requesterId: '1',
  guildId: 'g',
  persist: true,
  model: 'm',
  options: ['a', 'b', 'c', 'd'].map((label) => ({ label, prompt: label })),
  ...extra,
});

describe('TasteService', () => {
  it('trains only on critics, and lets the requester pick without training', () => {
    const { open, rows } = service({ critics: ['9'] });
    const taste = open();
    const { id } = taste.open(newSet());
    expect(taste.pick(id, '2', 1).status).toBe('forbidden');
    expect(taste.pick(id, '1', 3)).toMatchObject({ status: 'ok', requester: true });
    expect(taste.settled(id)).toBe(false);
    expect(taste.pick(id, '9', null)).toMatchObject({ status: 'ok', requester: false });
    expect(taste.settled(id)).toBe(true);
    expect(taste.pick(id, '9', 1).status).toBe('picked');
    expect(rows('picks').map(({ user_id, position, trains }) => [user_id, position, trains])).toEqual([
      ['1', 3, 0],
      ['9', null, 1],
    ]);
  });

  it('keeps an open set and its emoji bytes across a restart, then drops the bytes', () => {
    const { open, rows } = service();
    const first = open();
    const { id } = first.open(newSet({ options: [{ label: 'a', prompt: 'a', bytes: Buffer.from('png') }] }));
    first.close();
    const second = open();
    expect(second.get(id)?.options[0]?.bytes?.toString()).toBe('png');
    second.pick(id, '1', 1);
    expect(rows('options')[0]?.bytes).toBeNull();
  });

  it('writes nothing to disk for a set that must not persist, and never trains on DMs', () => {
    const { open, rows } = service({ critics: ['1'] });
    const taste = open();
    const { id } = taste.open(newSet({ persist: false, guildId: null }));
    expect(taste.pick(id, '1', 1).status).toBe('ok');
    expect(rows('option_sets')).toEqual([]);
    expect(rows('picks')).toEqual([]);
  });

  it('settles a hook set once every critic has picked', () => {
    const taste = service({ critics: ['9'] }).open();
    const { id } = taste.open(newSet({ requesterId: HOOK_REQUESTER, guildId: null }));
    taste.setGuild(id, 'g');
    taste.pick(id, '9', 1);
    expect(taste.settled(id)).toBe(true);
  });

  it('limits renders per scope per day', () => {
    let now = Date.UTC(2026, 0, 1);
    const taste = service({ maxDailyRenders: 6 }, () => now).open();
    expect([taste.reserve('g', 4), taste.reserve('g', 4), taste.reserve('g', 2), taste.reserve('h', 4)]).toEqual([
      true,
      false,
      true,
      true,
    ]);
    now += 24 * 60 * 60_000;
    expect(taste.reserve('g', 4)).toBe(true);
    expect(taste.reserve('new', 8)).toBe(false);
  });
});

describe('options', () => {
  it('drops empty and duplicate prompts and refuses a set of one', () => {
    const clean = (value: unknown) => {
      if (!value) throw new Error('empty');
      return String(value);
    };
    expect(parseDrafts([{ prompt: 'a' }, { prompt: 'a' }, {}, { label: '**b**\n', prompt: 'b' }], 4, clean)).toEqual([
      { label: 'Option 1', prompt: 'a' },
      { label: 'b', prompt: 'b' },
    ]);
    expect(() => parseDrafts([{ prompt: 'a' }], 2, clean)).toThrow('fewer than 2');
  });

  it('escapes labels on the clip page', () => {
    expect(clipPage([{ label: '<script>', url: '/a/x/video.mp4' }])).not.toContain('<script>');
  });
});

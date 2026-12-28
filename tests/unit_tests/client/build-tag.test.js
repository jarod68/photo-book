/**
 * @vitest-environment happy-dom
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { showBuildTag } from '../../../public/utils/build-tag.js';

const tick = () => new Promise((r) => setTimeout(r, 0));
const serve = (body, ok = true) => vi.stubGlobal('fetch', vi.fn(async () => ({ ok, json: async () => body })));
const run = async () => { showBuildTag(); await tick(); await tick(); };

describe('build-tag', () => {
  beforeEach(() => { document.title = 'Photo Book'; });
  afterEach(() => {
    document.querySelectorAll('.build-tag, .env-strip').forEach((e) => e.remove());
    document.documentElement.classList.remove('env-nonprod');
    vi.unstubAllGlobals();
  });

  it('shows the short commit in production, with no QA marking', async () => {
    serve({ sha: 'a8b1aa5a9ebaa7aac14a', env: 'production' });
    await run();
    expect(document.querySelector('.build-tag').textContent).toBe('build a8b1aa5');
    expect(document.querySelector('.env-strip')).toBeNull();
    expect(document.title).toBe('Photo Book');
  });

  it('shows the release version before the build', async () => {
    serve({ sha: 'a8b1aa5a9ebaa7aac14a', version: 'v1.5.0', env: 'production' });
    await run();
    expect(document.querySelector('.build-tag').textContent).toBe('v1.5.0 · build a8b1aa5');
  });

  it('shows a build after a release, and QA, in that order', async () => {
    serve({ sha: 'ebac94cf053b24b9a6f1', version: 'v1.5.0+3', env: 'qa' });
    await run();
    expect(document.querySelector('.build-tag').textContent).toBe('v1.5.0+3 · build ebac94c · QA');
  });

  it('marks QA: tab title, top strip and badge', async () => {
    serve({ sha: 'ebac94cf053b24b9a6f1', env: 'qa' });
    await run();
    expect(document.querySelector('.build-tag').textContent).toBe('build ebac94c · QA');
    expect(document.querySelector('.env-strip .env-strip-label').textContent).toBe('QA');
    expect(document.title).toBe('[QA] Photo Book');
    expect(document.documentElement.classList.contains('env-nonprod')).toBe(true);
  });

  it('goes in the page\'s slot when it has one, else at the end of a scrolling page', async () => {
    serve({ sha: 'a8b1aa5a9ebaa7aac14a', env: 'production' });
    const slot = document.createElement('span');
    slot.dataset.buildTag = '';
    document.body.append(slot);
    await run();
    expect(slot.querySelector('.build-tag.build-tag--inline')).not.toBeNull();
    slot.remove();
    showBuildTag({ footer: true }); await tick(); await tick();
    expect(document.body.lastElementChild.classList.contains('build-tag--footer')).toBe(true);
  });

  it('falls back to "dev" when version.json is missing', async () => {
    serve(null, false);
    await run();
    expect(document.querySelector('.build-tag').textContent).toBe('build dev');
    expect(document.querySelector('.env-strip')).toBeNull();
  });
});

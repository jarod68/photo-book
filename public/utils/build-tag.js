// @ts-check
// Build + environment stamp (GET /version.json → { sha, version, env }):
// - the release version ("v1.4.0"; "v1.4.0+3" = 3 commits after it), then the
//   commit this image was built from, so a tester knows which build to
//   promote to prod ("dev" when running from source) — where it covers
//   nothing: in the page's [data-build-tag] slot if it has one, at the end of
//   the page with { footer: true } (scrolling pages), else in a corner;
// - outside production (env "qa"): "[QA]" in the tab title and a hi-vis strip
//   along the top of the screen, so QA can never be mistaken for prod.
export function showBuildTag({ footer = false } = {}) {
  fetch('/version.json', { cache: 'no-store' })
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null)
    .then((v) => {
      const sha = v?.sha?.slice(0, 7) || 'dev';
      const env = v?.env && v.env !== 'production' ? String(v.env).toUpperCase() : null;
      const version = typeof v?.version === 'string' && v.version ? v.version : null;

      const tag = document.createElement('div');
      tag.className = 'build-tag';
      tag.textContent = [version, `build ${sha}`, env].filter(Boolean).join(' · ');
      const slot = document.querySelector('[data-build-tag]');
      if (slot) { tag.classList.add('build-tag--inline'); slot.append(tag); }
      else if (footer) { tag.classList.add('build-tag--footer'); document.body.append(tag); }
      else document.body.append(tag);

      if (env) {
        document.documentElement.classList.add('env-nonprod');
        if (!document.title.startsWith(`[${env}]`)) document.title = `[${env}] ${document.title}`;
        const strip = document.createElement('div');
        strip.className = 'env-strip';
        strip.setAttribute('role', 'note');
        strip.setAttribute('aria-label', `${env} environment`);
        strip.innerHTML = `<span class="env-strip-label"></span>`;
        strip.firstChild.textContent = env;
        document.body.append(strip);
      }
    });
}

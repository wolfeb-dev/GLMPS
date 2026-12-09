// apps/shell/src/lib/update-check.js
// The new-version notice (card glmps-2-0-269, spec glmps-2-0-263 task 9). Both
// platforms read the same latest public release, and each is offered its own
// installer only once that release carries it. The app never downloads or
// installs anything itself: the notice opens the release page. Pure apart from
// the injected fetch.

export const LATEST_RELEASE_URL = 'https://api.github.com/repos/wolfeb-dev/glmps/releases/latest';

const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)$/;
// GitHub turns the spaces electron-builder writes into dots on upload.
const ASSET = {
  win32: (v) => new RegExp(`^GLMPS[ .]2\\.0[ .]Setup[ .]${v.replace(/\./g, '\\.')}\\.exe$`),
  darwin: (v) => new RegExp(`^GLMPS[ .]2\\.0-${v.replace(/\./g, '\\.')}-arm64\\.dmg$`),
};

function newer(a, b) {
  const x = SEMVER.exec(a);
  const y = SEMVER.exec(b);
  if (!x || !y) return false;
  for (let i = 1; i <= 3; i++) if (Number(x[i]) !== Number(y[i])) return Number(x[i]) > Number(y[i]);
  return false;
}

export function pickUpdate({ release, current, platform }) {
  if (!release || release.draft || release.prerelease || !ASSET[platform]) return null;
  const tag = String(release.tag_name ?? '');
  if (!SEMVER.test(tag) || !newer(tag, String(current))) return null;
  const version = tag.replace(/^v/, '');
  const re = ASSET[platform](version);
  const asset = (release.assets ?? []).find((a) => re.test(String(a?.name ?? '')));
  // The notice opens this page in the browser, so only a GitHub page qualifies.
  const url = String(release.html_url ?? '');
  if (!url.startsWith('https://github.com/')) return null;
  return asset ? { version, asset: asset.name, url } : null;
}

export function createUpdateChecker({ fetchImpl, current, platform, onUpdate = () => {}, log = () => {} }) {
  let last = null;
  let announced = null;
  return {
    latest: () => last,
    async check() {
      let release;
      try {
        const res = await fetchImpl(LATEST_RELEASE_URL, { headers: { Accept: 'application/vnd.github+json' } });
        if (!res.ok) { log('warn', 'update check: no answer', { status: res.status }); return null; }
        release = await res.json();
      } catch (e) {
        log('warn', 'update check failed', { error: e?.message ?? String(e) });
        return null;
      }
      const found = pickUpdate({ release, current, platform });
      if (!found) return null;
      last = found;
      if (announced !== found.version) { announced = found.version; onUpdate(found); }
      return found;
    },
  };
}

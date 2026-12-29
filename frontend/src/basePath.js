export function getBasePath() {
  const raw = (typeof window !== 'undefined' && window.__BACKUPPER_BASE__) || '';
  if (!raw || raw === '/') {
    return '';
  }
  return raw.endsWith('/') ? raw.slice(0, -1) : raw;
}

export function withBasePath(assetPath) {
  const base = getBasePath();
  if (!assetPath) {
    return base || '/';
  }
  const normalized = assetPath.startsWith('/') ? assetPath : `/${assetPath}`;
  return `${base}${normalized}`;
}

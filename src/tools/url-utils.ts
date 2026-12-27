export function extractUrl(input: string): string | null {
  const match = /https?:\/\/\S+/i.exec(input);
  if (!match) return null;
  let url = match[0];
  let openingParentheses = 0;
  let closingParentheses = 0;
  for (const character of url) {
    if (character === '(') openingParentheses += 1;
    if (character === ')') closingParentheses += 1;
  }
  while (url) {
    const last = url[url.length - 1]!;
    if (/[.,;!?'">]/.test(last)) {
      url = url.slice(0, -1);
      continue;
    }
    if (last === ')' && closingParentheses > openingParentheses) {
      closingParentheses -= 1;
      url = url.slice(0, -1);
      continue;
    }
    break;
  }
  return url || null;
}

export function isGitHubTargetUrl(url: URL): boolean {
  if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== 'github.com') return false;
  const path = url.pathname;
  return (
    /^\/[^/]+\/[^/]+\/?$/.test(path) ||
    /^\/[^/]+\/[^/]+\/pull\/\d+(?:\/(?:files|commits|checks)(?:\/.*)?)?\/?$/.test(path)
  );
}

export function githubBlobRawUrl(input: string): string | null {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== 'github.com') return null;
  const blob = /^\/([^/]+)\/([^/]+)\/blob\/([^/]+)\/(.+)$/.exec(url.pathname);
  if (!blob) return null;
  return `https://raw.githubusercontent.com/${blob[1]}/${blob[2]}/${blob[3]}/${blob[4]}`;
}

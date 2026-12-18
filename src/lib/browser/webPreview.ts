const CSP_HEADER = "content-security-policy";
const FRAME_ANCESTORS = "frame-ancestors";

export type WebPreviewSource = { type: "bookmark"; id: string } | { type: "website"; id: number };

export function parseWebPreviewUrl(input: string): URL | null {
  try {
    const url = new URL(input.trim());
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return null;
    // A literal wildcard would expand both the host permission and URL filter.
    if (/[*^|]|%(?:2a|5e|7c)/i.test(url.hostname)) return null;
    return url;
  } catch {
    return null;
  }
}

function otherCspDirectivePatterns() {
  // Chrome checks excludedValues across all values of the header. DNR globs
  // have no negation, so reject additional directives and other directive names
  // (CSP directive names consist of ASCII letters, digits, and hyphens).
  const directiveChars = "abcdefghijklmnopqrstuvwxyz0123456789-";
  const patterns = ["*,*", ...Array.from(directiveChars, (char) => `*;*${char}*`)];
  for (let index = 0; index < FRAME_ANCESTORS.length; index++) {
    const prefix = FRAME_ANCESTORS.slice(0, index);
    if (prefix) patterns.push(prefix, `${prefix} *`, `${prefix}\t*`);
    for (const char of directiveChars) {
      if (char !== FRAME_ANCESTORS[index]) patterns.push(`${prefix}${char}*`);
    }
  }
  for (const char of directiveChars) patterns.push(`${FRAME_ANCESTORS}${char}*`);
  return patterns;
}

export async function installWebPreviewRules(tabId: number, target: URL) {
  const chromeVersion = Number(navigator.userAgent.match(/\b(?:Headless)?Chrome\/(\d+)/)?.[1]);
  if (!(chromeVersion >= 101)) throw new Error("DNR initiator conditions are unavailable");

  // DNR IDs are signed 32-bit integers. Keep independent attempts on separate
  // IDs so cleanup from a previous extension document cannot remove new rules.
  const xfoRuleId = Math.floor(Math.random() * 0x3fff_ffff) + 1;
  const cspRuleId = xfoRuleId + 0x4000_0000;
  const condition: Browser.declarativeNetRequest.RuleCondition = {
    urlFilter: `|${target.origin}/`,
    isUrlFilterCaseSensitive: true,
    tabIds: [tabId],
    initiatorDomains: [browser.runtime.id],
    resourceTypes: ["sub_frame"],
    requestMethods: ["get"],
  };
  const xfoRule: Browser.declarativeNetRequest.Rule = {
    id: xfoRuleId,
    condition,
    action: {
      type: "modifyHeaders",
      responseHeaders: [{ header: "x-frame-options", operation: "remove" }],
    },
  };
  const cspRule: Browser.declarativeNetRequest.Rule = {
    id: cspRuleId,
    condition: {
      ...condition,
      responseHeaders: [{
        header: CSP_HEADER,
        values: [FRAME_ANCESTORS, `${FRAME_ANCESTORS} *`, `${FRAME_ANCESTORS}\t*`],
        excludedValues: otherCspDirectivePatterns(),
      }],
    },
    action: {
      type: "modifyHeaders",
      responseHeaders: [{ header: CSP_HEADER, operation: "remove" }],
    },
  };
  const dnr = browser.declarativeNetRequest;
  // Older Chrome can ignore unrecognized condition fields.
  if (chromeVersion >= 128) {
    try {
      await dnr.updateSessionRules({ addRules: [xfoRule, cspRule] });
      return [xfoRuleId, cspRuleId];
    } catch (error) {
      console.warn("Could not install the frame-ancestors preview rule", error);
    }
  }
  await dnr.updateSessionRules({ addRules: [xfoRule] });
  return [xfoRuleId];
}

export async function clearWebPreviewRules(ids: number[]): Promise<void> {
  if (ids.length) await browser.declarativeNetRequest.updateSessionRules({ removeRuleIds: ids });
}

export async function clearWebPreviewTabRules(tabId: number): Promise<void> {
  const rules = await browser.declarativeNetRequest.getSessionRules();
  await clearWebPreviewRules(rules.filter(({ condition, action }) =>
    condition.tabIds?.length === 1 && condition.tabIds[0] === tabId &&
    condition.initiatorDomains?.[0] === browser.runtime.id &&
    action.responseHeaders?.some(({ header }) => header === "x-frame-options" || header === CSP_HEADER),
  ).map(({ id }) => id));
}

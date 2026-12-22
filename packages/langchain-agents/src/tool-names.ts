import type { AiConfigRep } from '@launchdarkly/ai-server';

const novaModel = /(?:^|[./:])amazon\.nova(?:[-.]|$)/;
const novaToolName = /^[a-zA-Z0-9_]{1,64}$/;

function byCodePoint(a: string, b: string): number {
  const left = [...a];
  const right = [...b];
  for (let i = 0; i < Math.min(left.length, right.length); i += 1) {
    const x = left[i].codePointAt(0) ?? 0;
    const y = right[i].codePointAt(0) ?? 0;
    if (x !== y) return x - y;
  }
  return left.length - right.length;
}

export function novaToolAliases(
  config: AiConfigRep,
  reservedNames: Iterable<string> = [],
  names: Iterable<string> = Object.keys(config.tools ?? {}),
): Map<string, string> {
  const aliases = new Map<string, string>();
  if (config.provider?.name?.toLowerCase() !== 'bedrock' || !novaModel.test(config.model.name)) {
    return aliases;
  }
  const keys = [...new Set(names)].sort(byCodePoint);
  const taken = new Set(reservedNames);
  const unchanged = new Set(keys.filter((key) => novaToolName.test(key) && !taken.has(key)));
  for (const key of unchanged) taken.add(key);
  for (const key of keys) {
    if (unchanged.has(key)) continue;
    const base = key.replace(/[^a-zA-Z0-9_]/gu, '_').slice(0, 64) || 'tool';
    let alias = base;
    for (let i = 2; taken.has(alias); i += 1) {
      const suffix = `_${i}`;
      alias = base.slice(0, 64 - suffix.length) + suffix;
    }
    taken.add(alias);
    aliases.set(key, alias);
  }
  return aliases;
}

export const libraryToolKeys = (aliases: ReadonlyMap<string, string>): Map<string, string> =>
  new Map([...aliases].map(([key, alias]) => [alias, key]));

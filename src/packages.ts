import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { check, name, safePath, json, parseJson } from './config.ts';
import { readBlobs, type Entry, type Snapshot } from './git.ts';
import type { Config, CopyRule, Limits, Source } from './config.ts';

export type PackageFile = { path: string; mode: string; data: Buffer };
export type Manifest = { name?: string; version?: string; description?: string; strict?: boolean; skills?: string[] | string; lspServers?: object };
export type Plugin = { name: string; path: string; marketplace?: Manifest; claudeVersionFromCodex?: boolean; copy?: CopyRule[] };
export type Metadata = {
  name: string; source: Pick<Source, 'id' | 'type' | 'repository' | 'branch'> & { path: string; commit: string };
  integrity: { contentHash: string }; marketplace?: Manifest;
};

export function selectPlugins(source: Source, snapshot: Snapshot, limits: Limits): Plugin[] {
  if (source.type === 'repository') return source.plugins.filter(p => p.enabled).map(p => ({ ...p, path: p.path! }));
  const entry = snapshot.entries.find(e => e.path === '.claude-plugin/marketplace.json');
  check(entry, source.id, 'missing marketplace manifest');
  const manifest = parseJson(readBlobs(snapshot.root, [entry], limits.maxFileSizeMb * 1048576)[0], source.id);
  check(manifest && Array.isArray(manifest.plugins), source.id, 'expected marketplace plugins array');
  const entries = new Map<string, Record<string, any>>();
  for (const plugin of manifest.plugins) {
    check(plugin && typeof plugin === 'object', source.id, 'invalid plugin entry');
    name(plugin.name, `${source.id}.plugins.name`);
    check(!entries.has(plugin.name), source.id, `ambiguous plugin ${plugin.name}`);
    entries.set(plugin.name, plugin);
  }
  const wanted: Pick<Plugin, 'name' | 'copy'>[] = source.selection === 'all' ? [...entries.keys()].filter(n => !source.exclude.includes(n)).map(name => ({ name }))
    : source.plugins.filter(p => p.enabled);
  return wanted.map(({ name: n, copy }) => {
    check(entries.has(n), source.id, `REMOVED: ${n} disappeared upstream; change config explicitly`);
    const entry = entries.get(n)!;
    const path = safePath(entry.source, `${source.id}/${n}.source`, true);
    const marketplace: Manifest = {};
    for (const field of ['description', 'version'] as const) {
      if (entry[field] !== undefined) {
        check(typeof entry[field] === 'string', `${source.id}/${n}.${field}`, 'expected string');
        marketplace[field] = entry[field];
      }
    }
    if (entry.strict !== undefined) {
      check(typeof entry.strict === 'boolean', `${source.id}/${n}.strict`, 'expected boolean');
      marketplace.strict = entry.strict;
    }
    if (entry.skills !== undefined) marketplace.skills = entry.skills;
    if (entry.lspServers !== undefined) {
      check(entry.lspServers && typeof entry.lspServers === 'object' && !Array.isArray(entry.lspServers), `${source.id}/${n}.lspServers`, 'expected object');
      marketplace.lspServers = entry.lspServers;
    }
    return { name: n, path, marketplace, copy };
  });
}

export function stillWanted(metadata: Metadata, config: Config) {
  const source = config.sources.find(s => s.id === metadata.source.id && s.enabled);
  if (!source) return false;
  return source.selection === 'all' ? !source.exclude.includes(metadata.name)
    : source.plugins.some(p => p.name === metadata.name && p.enabled);
}

export function checkOrigin(previous: Metadata | undefined, source: Source, plugin: Plugin) {
  if (!previous) return;
  const old = previous.source;
  const changed = old.id !== source.id || old.type !== source.type || old.repository !== source.repository || old.branch !== source.branch;
  check(changed || source.type === 'repository' || old.path === plugin.path,
    plugin.name, `BROKEN: upstream path changed from ${old.path} to ${plugin.path}; confirm using repository selection`);
}

export function omitted(path: string, patterns: string[]) {
  const matches = (pattern: string) => new RegExp(`^${pattern.split(/(\*\*\/|\*\*|\*)/).map(part =>
    part === '**/' ? '(?:.*/)?' : part === '**' ? '.*' : part === '*' ? '[^/]*' : part.replace(/[.+^${}()|[\]\\]/g, '\\$&')).join('')}$`).test(path);
  return patterns.some(p => !p.startsWith('!') && matches(p))
    && !patterns.some(p => p.startsWith('!') && matches(p.slice(1)));
}

export function readPackage(snapshot: Snapshot, plugin: Plugin, limits: Limits, omit: string[] = []) {
  const prefix = plugin.path === '.' ? '' : `${plugin.path}/`;
  const entries = snapshot.entries.filter(e => e.path.startsWith(prefix));
  let total = 0;
  function select(entry: Entry, path: string) {
    total += entry.size;
    check(Number.isFinite(total) && total <= limits.maxPluginSizeMb * 1048576, plugin.name, 'package size limit exceeded');
    return { ...entry, path };
  }
  const selected = entries.map(entry => select(entry, entry.path.slice(prefix.length)));
  const maxBytes = limits.maxFileSizeMb * 1048576;
  for (const { from, to, required = [] } of plugin.copy ?? []) {
    const matches = snapshot.entries.filter(e => e.path === from || e.path.startsWith(`${from}/`));
    check(matches.length, from, 'missing copy source');
    for (const path of required) {
      check(matches.some(e => e.path === `${from}/${path}` && ['100644', '100755'].includes(e.mode)),
        from, `missing required file: ${path}`);
    }
    const link = selected.findIndex(f => f.path === to && f.mode === '120000');
    if (link >= 0) {
      const target = posix.relative(posix.dirname(prefix + to), from);
      check(readBlobs(snapshot.root, [selected[link]], maxBytes, true)[0].equals(Buffer.from(target)), to, 'link does not match copy source');
      selected.splice(link, 1);
    }
    for (const entry of matches) selected.push(select(entry, to + entry.path.slice(from.length)));
  }
  const blobs = readBlobs(snapshot.root, selected, maxBytes, true);
  const files = selected.map(({ path, mode }, i) => ({ path, mode, data: blobs[i] }));
  validatePackage(files, plugin.name, limits, plugin.marketplace);
  const claude = plugin.claudeVersionFromCodex && files.find(f => f.path === '.claude-plugin/plugin.json' && f.mode !== '120000');
  const codex = claude && files.find(f => f.path === '.codex-plugin/plugin.json' && f.mode !== '120000');
  if (claude && codex) {
    const manifest = parseJson(claude.data, claude.path);
    const { version } = parseJson(codex.data, codex.path);
    if (manifest.version === undefined && version) {
      claude.data = Buffer.from(json({ ...manifest, version }));
    }
  }
  const generated = [];
  if (plugin.marketplace?.skills && !files.some(file => manifestPaths.includes(file.path))) {
    const { name, marketplace: { description } } = plugin;
    const manifest = { name, description, skills: './skills/' };
    for (const skill of plugin.marketplace.skills) {
      const path = safePath(skill, `${name}.skills`);
      if (path.startsWith('skills/')) continue;
      const target = `skills/${path.split('/').at(-1)}`;
      for (const file of files.filter(file => file.path.startsWith(`${path}/`))) {
        generated.push({ ...file, path: `${target}${file.path.slice(path.length)}` });
      }
    }
    generated.push({ path: '.codex-plugin/plugin.json', mode: '100644', data: Buffer.from(json(manifest)) });
  }
  const result = files.concat(generated).filter(file => !omitted(file.path, omit));
  check(hasCopies(result, plugin.copy ?? []), plugin.name, 'omit removes a copy destination or required file');
  return result;
}

export function hasCopies(files: PackageFile[], rules: CopyRule[]) {
  return rules.every(({ to, required = [] }) =>
    files.some(f => f.path === to || f.path.startsWith(`${to}/`)) &&
    required.every(path => files.some(f => f.path === `${to}/${path}` && f.mode !== '120000')));
}

const manifestPaths = ['plugin.json', '.claude-plugin/plugin.json', '.codex-plugin/plugin.json'];

// Resolve only against the selected Git tree, never through the host filesystem.
export function resolveLinks(files: PackageFile[]) {
  const byPath = new Map(files.map(file => [file.path, file]));
  const directories = new Set();
  for (const file of files) {
    const parts = file.path.split('/');
    for (let i = 1; i < parts.length; i++) directories.add(parts.slice(0, i).join('/'));
  }
  const resolved = new Map<string, PackageFile>();
  for (const start of files.filter(file => file.mode === '120000')) {
    let file = start;
    const seen = new Set<string>();
    let directoryTarget = false;
    while (file.mode === '120000' && !resolved.has(file.path)) {
      check(!seen.has(file.path), start.path, 'symlink cycle');
      seen.add(file.path);
      let target;
      try { target = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(file.data); }
      catch { throw new Error(`${file.path}: invalid UTF-8 symlink target`); }
      check(target.length > 0 && !target.startsWith('/') && !/[\\\x00-\x1f\x7f:]/u.test(target), file.path, 'symlink target must be relative and portable');
      const parts = file.path.split('/').slice(0, -1);
      const segments = target.split('/');
      for (let i = 0; i < segments.length; i++) {
        const part = segments[i];
        check(part.length > 0, file.path, 'empty symlink target component');
        if (part === '..') {
          check(parts.length > 0, file.path, 'symlink escapes package');
          parts.pop();
        } else if (part !== '.') {
          safePath(part, file.path);
          parts.push(part);
        }
        if (i < segments.length - 1) {
          check(parts.length === 0 || directories.has(parts.join('/')), file.path, 'symlink target traverses a missing directory or a file');
        }
      }
      const path = parts.join('/');
      if (!byPath.has(path)) {
        check(directories.has(path), file.path, 'symlink target must be an existing file or directory in this package');
        directoryTarget = true;
        break;
      }
      file = byPath.get(path)!;
    }
    if (directoryTarget) continue;
    file = resolved.get(file.path) ?? file;
    check(['100644', '100755'].includes(file.mode), start.path, 'symlink target must be a regular file');
    for (const path of seen) resolved.set(path, file);
  }
  return resolved;
}

export function validatePackage(files: PackageFile[], pluginName: string, limits: Limits, marketplace: Manifest = {}): Manifest {
  check(files.length > 0, pluginName, 'empty package');
  const paths = new Map();
  const directories = new Map();
  let total = 0;
  for (const file of files) {
    safePath(file.path, `${pluginName}/${file.path}`);
    check(['100644', '100755', '120000'].includes(file.mode), file.path, 'unsupported file mode');
    const key = file.path.toLowerCase();
    check(!paths.has(key), file.path, 'duplicate path or case collision');
    paths.set(key, file.path);
    const parts = file.path.split('/');
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join('/');
      const previous = directories.get(dir.toLowerCase());
      check(previous === undefined || previous === dir, file.path, 'directory case collision');
      directories.set(dir.toLowerCase(), dir);
    }
    total += file.data.length;
    check(file.data.length <= limits.maxFileSizeMb * 1048576, file.path, 'file size limit exceeded');
    check(total <= limits.maxPluginSizeMb * 1048576, pluginName, 'package size limit exceeded');
    const magic = file.data.subarray(0, 4).toString('hex');
    check(!/\.(exe|dll|so|dylib)$/i.test(file.path) && !magic.startsWith('4d5a')
      && !['7f454c46', 'feedface', 'feedfacf', 'cefaedfe', 'cffaedfe', 'cafebabe', 'bebafeca', 'cafebabf', 'bfbafeca'].includes(magic), file.path, 'executable binary is unsupported');
    check(!file.data.subarray(0, 100).toString().startsWith('version https://git-lfs.github.com/spec/v1'), file.path, 'LFS pointer is unsupported');
  }
  for (const key of directories.keys()) check(!paths.has(key), pluginName, 'file/directory collision');
  const links = resolveLinks(files);
  if (marketplace.skills !== undefined) {
    check(Array.isArray(marketplace.skills), pluginName, 'expected marketplace skills array');
    for (const skill of marketplace.skills) {
      const label = `${pluginName}.skills`;
      const path = `${safePath(skill, label)}/SKILL.md`;
      check(paths.get(path.toLowerCase()) === path, label, `missing local reference ${path}`);
    }
  }
  const manifests = files.filter(f => manifestPaths.includes(f.path));
  check(manifests.length > 0 || files.some(f => /(?:^|\/)SKILL\.md$/.test(f.path)
    || /^(rules|agents|commands|hooks)\/.+/.test(f.path) || ['.mcp.json', 'mcp.json'].includes(f.path))
    || marketplace.lspServers !== undefined, pluginName, 'missing plugin components');
  let info = {};
  for (const file of manifests) {
    const manifest = parseJson((links.get(file.path) ?? file).data, `${pluginName}/${file.path}`);
    check(manifest && typeof manifest === 'object' && !Array.isArray(manifest), file.path, 'invalid plugin manifest');
    name(manifest.name, `${file.path}.name`);
    check(manifest.name === pluginName, file.path, 'plugin name differs from selected name');
    for (const field of ['description', 'version'] as const) {
      if (manifest[field] !== undefined) check(typeof manifest[field] === 'string', `${file.path}.${field}`, 'expected string');
    }
    info = { ...info, ...manifest };
    for (const field of ['skills', 'rules', 'agents', 'commands', 'hooks', 'mcpServers', 'apps', 'outputStyles']) {
      if (manifest[field] !== undefined) validateReferences(manifest[field], files, `${file.path}.${field}`);
    }
    if (manifest.interface) validateReferences(manifest.interface, files, `${file.path}.interface`);
  }
  for (const file of files.filter(f => ['.mcp.json', 'mcp.json', '.app.json', 'hooks/hooks.json'].includes(f.path))) {
    validateReferences(parseJson((links.get(file.path) ?? file).data, file.path), files, file.path);
  }
  return info;
}

function validateReferences(value: unknown, files: PackageFile[], label: string) {
  if (Array.isArray(value)) { value.forEach(v => validateReferences(v, files, label)); return; }
  if (value && typeof value === 'object') { Object.values(value).forEach(v => validateReferences(v, files, label)); return; }
  if (typeof value !== 'string') return;
  // Only explicitly local references; arbitrary shell commands are data, never evaluated.
  for (const token of value.matchAll(/\$\{(?:CLAUDE|CODEX)_PLUGIN_ROOT\}\/([^\s"'`;|&<>]+)/g)) {
    requirePath(token[1], files, label);
  }
  if (value.startsWith('./') || value.startsWith('../') || value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value)) {
    requirePath(value, files, label);
  }
}

function requirePath(value: string, files: PackageFile[], label: string) {
  const path = safePath(value.replace(/\/$/, ''), label, true);
  check(path === '.' || files.some(f => f.path === path || f.path.startsWith(`${path}/`)), label, `missing local reference ${path}`);
}

export function contentHash(files: PackageFile[]) {
  const hash = createHash('sha256');
  for (const file of [...files].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)) {
    for (const value of [Buffer.from(file.path), Buffer.from(file.mode), file.data]) {
      const length = Buffer.alloc(8);
      length.writeBigUInt64BE(BigInt(value.length));
      hash.update(length).update(value);
    }
  }
  return hash.digest('hex');
}

export function metadataFor(source: Source, plugin: Plugin, commit: string, files: PackageFile[], previous?: Metadata): Metadata {
  const origin = { id: source.id, type: source.type, repository: source.repository, branch: source.branch, path: plugin.path };
  const hash = contentHash(files);
  const marketplace = Object.keys(plugin.marketplace ?? {}).length ? plugin.marketplace : undefined;
  if (previous && previous.integrity.contentHash === hash && (Object.keys(origin) as (keyof typeof origin)[]).every(key => previous.source[key] === origin[key])
    && JSON.stringify(previous.marketplace) === JSON.stringify(marketplace)) return previous;
  return { name: plugin.name, source: { ...origin, commit }, ...(marketplace ? { marketplace } : {}), integrity: { contentHash: hash } };
}

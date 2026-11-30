// Builds the LNReader repository published from this repo:
//
//   dist/plugins.min.json                    <- add this URL in the app
//   dist/plugins/<language>/<id>.js          compiled + minified plugin
//   dist/static/<icon>                       plugin icons
//
// Plugins must be compiled exactly the way upstream does it (ES5/CommonJS for
// Hermes, `@libs/*` left as host requires, the `@libs/pluginError` fallback
// inlined by terser), so this script drives the official LNReader/lnreader-plugins
// toolchain instead of copying it. The toolchain is cloned at the commit pinned
// in repo.config.json into .cache/, or taken from $LNREADER_PLUGINS.
//
// Usage: node scripts/build.mjs [--check]
//   --check   also run upstream's live-site check against every plugin

import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const config = JSON.parse(
  fs.readFileSync(path.join(ROOT, 'repo.config.json'), 'utf8'),
);
const baseUrl = config.baseUrl.replace(/\/+$/, '');
const PLUGINS_DIR = path.join(ROOT, 'plugins');
const BUILD_DIR = path.join(ROOT, '.cache', 'build');
const DIST_DIR = path.join(ROOT, 'dist');

const run = (cmd, args, cwd) =>
  execFileSync(cmd, args, { cwd, stdio: 'inherit' });

function prepareToolchain() {
  if (process.env.LNREADER_PLUGINS) {
    return path.resolve(process.env.LNREADER_PLUGINS);
  }
  const dir = path.join(ROOT, '.cache', 'lnreader-plugins');
  const { repo, ref } = config.toolchain;
  if (!fs.existsSync(path.join(dir, '.git'))) {
    fs.mkdirSync(dir, { recursive: true });
    run('git', ['init', '-q'], dir);
    run('git', ['remote', 'add', 'origin', repo], dir);
  }
  let head = '';
  try {
    head = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: dir,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .toString()
      .trim();
  } catch {
    // Freshly initialised clone: nothing checked out yet.
  }
  if (head !== ref) {
    run('git', ['fetch', '-q', '--depth', '1', 'origin', ref], dir);
    run('git', ['checkout', '-q', '--force', 'FETCH_HEAD'], dir);
    fs.rmSync(path.join(dir, 'node_modules'), { recursive: true, force: true });
  }
  if (!fs.existsSync(path.join(dir, 'node_modules'))) {
    run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], dir);
  }
  return dir;
}

function listPlugins() {
  const files = [];
  for (const language of fs.readdirSync(PLUGINS_DIR)) {
    const dir = path.join(PLUGINS_DIR, language);
    if (!fs.statSync(dir).isDirectory()) continue;
    for (const file of fs.readdirSync(dir)) {
      if (file.endsWith('.ts') && !file.endsWith('.broken.ts')) {
        files.push({ language, file });
      }
    }
  }
  return files;
}

// Mirrors upstream build-plugin-manifest.js: evaluate the bundle with a
// do-nothing `require` just to read the plugin's metadata fields.
function readMetadata(code) {
  const proxy = () =>
    new Proxy(
      {},
      {
        get: (target, prop) =>
          prop === 'get' ? a => a : (target[prop] ??= proxy()),
      },
    );
  const shared = proxy();
  return Function(
    'require',
    'module',
    `const exports = module.exports = {}; ${code}; return exports.default`,
  )(() => shared, {});
}

async function main() {
  const toolchain = prepareToolchain();
  const plugins = listPlugins();
  if (!plugins.length) throw new Error('No plugins found in plugins/');

  // Compile with upstream's production settings, but only our files.
  fs.rmSync(BUILD_DIR, { recursive: true, force: true });
  fs.mkdirSync(BUILD_DIR, { recursive: true });
  const tsconfig = path.join(BUILD_DIR, 'tsconfig.json');
  fs.writeFileSync(
    tsconfig,
    JSON.stringify({
      extends: path.join(toolchain, 'tsconfig.production.json'),
      compilerOptions: { rootDir: PLUGINS_DIR, outDir: path.join(BUILD_DIR, 'js') },
      include: plugins.map(p => path.join(PLUGINS_DIR, p.language, p.file)),
      exclude: [],
    }),
  );
  run(path.join(toolchain, 'node_modules', '.bin', 'tsc'), ['-p', tsconfig], ROOT);

  const { minify } = await import(
    pathToFileURL(path.join(toolchain, 'scripts', 'terser.js'))
  );
  const languages = (
    await import(pathToFileURL(path.join(toolchain, 'scripts', 'languages.js')))
  ).default;
  const langByFolder = {};
  for (const name in languages) langByFolder[name.toLowerCase()] = languages[name];

  fs.rmSync(DIST_DIR, { recursive: true, force: true });
  const manifest = [];
  const ids = new Set();
  for (const { language, file } of plugins) {
    const lang = langByFolder[language];
    if (!lang) throw new Error(`Unknown language folder: plugins/${language}`);
    const jsName = file.replace(/\.ts$/, '.js');
    const built = path.join(BUILD_DIR, 'js', language, jsName);
    minify(built);
    const code = fs.readFileSync(built, 'utf8');
    const { id, name, site, version, icon, customJS, customCSS } =
      readMetadata(code);
    if (ids.has(id)) throw new Error(`Duplicate plugin id: ${id}`);
    ids.add(id);

    const outJs = path.join(DIST_DIR, 'plugins', language, jsName);
    fs.mkdirSync(path.dirname(outJs), { recursive: true });
    fs.writeFileSync(outJs, code);
    for (const asset of [icon, customJS, customCSS]) {
      if (!asset) continue;
      const src = path.join(ROOT, 'public', 'static', asset);
      if (!fs.existsSync(src)) throw new Error(`${id}: missing ${src}`);
      const dest = path.join(DIST_DIR, 'static', asset);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(src, dest);
    }

    const staticUrl = asset => asset && `${baseUrl}/dist/static/${asset}`;
    manifest.push({
      id,
      name,
      site,
      lang,
      version,
      url: `${baseUrl}/dist/plugins/${language}/${jsName}`,
      iconUrl: staticUrl(icon),
      customJS: staticUrl(customJS),
      customCSS: staticUrl(customCSS),
    });
    console.log(`  ${name} (${id}) v${version}`);
  }

  manifest.sort((a, b) => a.lang.localeCompare(b.lang) || a.id.localeCompare(b.id));
  fs.writeFileSync(path.join(DIST_DIR, 'plugins.min.json'), JSON.stringify(manifest));
  fs.writeFileSync(
    path.join(DIST_DIR, 'plugins.json'),
    JSON.stringify(manifest, null, 2) + '\n',
  );
  console.log(`Repository URL: ${baseUrl}/dist/plugins.min.json`);

  if (process.argv.includes('--check')) {
    // The checker bundles our .ts in place, so `cheerio` etc. must resolve
    // from this repo: borrow the toolchain's node_modules.
    const modules = path.join(ROOT, 'node_modules');
    if (!fs.existsSync(modules)) {
      fs.symlinkSync(path.join(toolchain, 'node_modules'), modules, 'dir');
    }
    run(
      'node',
      [
        path.join(toolchain, 'scripts', 'live-check-plugin.js'),
        ...plugins.map(p => path.join(PLUGINS_DIR, p.language, p.file)),
      ],
      toolchain,
    );
  }
}

main().catch(err => {
  console.error(err.message || err);
  process.exit(1);
});

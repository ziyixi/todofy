// npm run install-extension -- --release <recall-extension-v<version>> [--target <folder>] [--orion-out <folder>]
// npm run install-extension -- --dev [<build folder or zip>] [--target <folder>]
//
// Installs a build into the stable folder Chrome loads the unpacked extension from (../../docs/design.md §3.10), by
// default ~/recall-extension, outside Google Drive (a cloud-only placeholder file would fail to load).
//
// --release downloads that GitHub Release's zip into a new temporary folder and installs it only after
// `gh attestation verify` confirms its build provenance: built by this repository's CI workflow from main on a
// GitHub-hosted runner. --orion-out also downloads and verifies the release's Orion zip and copies it into that folder,
// for the phone. --dev installs a local build without that check: this package's Bazel build (`npm run build`), a
// build folder or the build's zip (CI's artifact recall-extensions-<sha> holds it as recall-extension-<sha>.zip).
//
// It never replaces files under the running extension: it unpacks into the sibling <target>.next, checks it (the
// files, a valid version, the committed key, so the extension's ID and its IndexedDB stay the same), swaps it in with
// two renames (the old folder becomes <target>.prev) and writes the file BUILD, holding the version, last. The running
// extension reads BUILD and manifest.json on its next tick and reloads when both name the same new version.
//
// Plain Node and the gh CLI, no dependency, so it runs on a downloaded artifact before any `npm ci`.
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXTENSION_ID, extensionIdOf, isChromeVersion, readTemplate } from './manifest.mjs';
import { readZip } from './zip.mjs';

export const DEFAULT_TARGET = join(homedir(), 'recall-extension');
const OWN_BUILD = resolve(
  dirname(dirname(fileURLToPath(import.meta.url))),
  '../../bazel-bin/recall/extension/dist/extension',
);
/** Where the releases are, and the CI workflow whose main builds they must come from. */
export const REPOSITORY = 'ziyixi/todofy';
export const VERIFY_FLAGS = [
  '--repo',
  REPOSITORY,
  '--signer-workflow',
  `${REPOSITORY}/.github/workflows/ci.yml`,
  '--source-ref',
  'refs/heads/main',
  '--deny-self-hosted-runners',
];
const RELEASE_TAG = /^recall-extension-v(.+)$/;
/** The files every build has. */
export const BUILD_FILES = ['manifest.json', 'sw.js', 'capture.js', 'options.html', 'options.js', 'options.css'];

/** `{ manifest }` when a folder is a build this script installs, else `{ error }` saying why not. */
export function checkBuild(folder) {
  for (const name of BUILD_FILES) {
    if (!existsSync(join(folder, name))) return { error: `the build has no ${name}` };
  }
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(join(folder, 'manifest.json'), 'utf8'));
  } catch {
    return { error: "the build's manifest.json does not parse" };
  }
  if (typeof manifest.version !== 'string' || !isChromeVersion(manifest.version))
    return { error: "the build's version is not a Chrome version" };
  if (manifest.key !== readTemplate().key || extensionIdOf(manifest.key) !== EXTENSION_ID) {
    return { error: 'the build has another key: Chrome would give it another ID and a new, empty outbox' };
  }
  return { manifest };
}

/** Writes a file whole or not at all (a temporary file, then a rename). */
function writeAtomic(path, text) {
  writeFileSync(`${path}.tmp`, text);
  renameSync(`${path}.tmp`, path);
}

/** Unpacks a build folder or zip into `folder`; a zip may hold the files at its root or in one folder. */
function unpack(source, folder) {
  mkdirSync(folder, { recursive: true });
  if (statSync(source).isDirectory()) {
    cpSync(source, folder, { recursive: true });
    return;
  }
  const files = readZip(readFileSync(source));
  const tops = new Set(files.map((file) => file.name.split('/')[0]));
  const prefix = !files.some((file) => file.name === 'manifest.json') && tops.size === 1 ? `${[...tops][0]}/` : '';
  for (const { name, data } of files) {
    const path = join(folder, name.slice(prefix.length));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, data);
  }
}

/** Installs `source` into `target`; returns the installed version. With `version`, a build of another version is refused. */
export function installExtension(source, target, version) {
  const folder = resolve(target);
  if (/[/\\](Google ?Drive|CloudStorage)[/\\]/i.test(`${folder}/`)) {
    throw new Error(
      `${folder} is in a synced folder: a cloud-only file there would fail to load; pick a folder such as ~/recall-extension`,
    );
  }
  if (!existsSync(source))
    throw new Error(`no build at ${source}: run \`npm run build\` first, or pass a build folder or zip`);
  const next = `${folder}.next`;
  const previous = `${folder}.prev`;
  rmSync(next, { recursive: true, force: true });
  unpack(source, next);
  // BUILD is written last, into the swapped-in folder: one that came with the build would announce it too early.
  rmSync(join(next, 'BUILD'), { force: true });
  const checked = checkBuild(next);
  const error =
    checked.error ??
    (version !== undefined && checked.manifest.version !== version
      ? `the build is version ${checked.manifest.version}, not ${version}`
      : undefined);
  if (error !== undefined) {
    rmSync(next, { recursive: true, force: true });
    throw new Error(error);
  }
  rmSync(previous, { recursive: true, force: true });
  if (existsSync(folder)) renameSync(folder, previous);
  renameSync(next, folder);
  writeAtomic(join(folder, 'BUILD'), `${checked.manifest.version}\n`);
  return checked.manifest.version;
}

/** Runs gh with `args`; throws when it fails. */
function gh(args) {
  execFileSync('gh', args, { stdio: ['ignore', 'pipe', 'pipe'] });
}

/**
 * Downloads release `tag`'s Chrome zip (and with `orion` its Orion zip) into a new temporary folder and verifies each
 * one's build provenance (VERIFY_FLAGS). Returns the version, the folder and the verified zips; throws, the folder
 * removed, when a zip is missing or fails verification. `run` runs gh (tests pass a fake).
 */
export function fetchRelease(tag, { orion = false, run = gh } = {}) {
  const version = RELEASE_TAG.exec(tag)?.[1];
  if (version === undefined || !isChromeVersion(version))
    throw new Error(`${tag} is not a release tag recall-extension-v<version>`);
  const folder = mkdtempSync(join(tmpdir(), 'recall-release-'));
  const names = [`recall-extension-v${version}.zip`, ...(orion ? [`recall-orion-v${version}.zip`] : [])];
  try {
    run([
      'release',
      'download',
      tag,
      '--repo',
      REPOSITORY,
      '--dir',
      folder,
      ...names.flatMap((name) => ['--pattern', name]),
    ]);
    const zips = names.map((name) => join(folder, name));
    for (const zip of zips) {
      if (!existsSync(zip)) throw new Error(`${tag} has no ${basename(zip)}`);
      try {
        run(['attestation', 'verify', zip, ...VERIFY_FLAGS]);
      } catch {
        throw new Error(
          `${basename(zip)} has no verified build provenance from ${REPOSITORY}'s main CI: not installed`,
        );
      }
    }
    return { version, folder, chrome: zips[0], orion: zips[1] };
  } catch (error) {
    rmSync(folder, { recursive: true, force: true });
    throw error;
  }
}

/** What the command line asks for: a release (verified) or, with --dev, a local build. */
export function parseArgs(args) {
  const options = { target: DEFAULT_TARGET, release: undefined, orionOut: undefined, dev: false, source: undefined };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--target') options.target = args[++i] ?? '';
    else if (arg === '--release') options.release = args[++i] ?? '';
    else if (arg === '--orion-out') options.orionOut = args[++i] ?? '';
    else if (arg === '--dev') options.dev = true;
    else if (options.source === undefined && !arg.startsWith('--')) options.source = resolve(arg);
    else throw new Error(`unexpected argument ${arg}`);
  }
  if (options.release !== undefined && (options.dev || options.source !== undefined))
    throw new Error('--release installs a verified release alone: drop --dev and the local build');
  if (options.release === undefined && options.orionOut !== undefined)
    throw new Error('--orion-out goes with --release');
  if (options.release === undefined && !options.dev)
    throw new Error('pass --release recall-extension-v<version>, or --dev to install a local build');
  return options;
}

/** Installs what `options` name; returns the version. */
export function install(options, run = gh) {
  if (options.release === undefined) return installExtension(options.source ?? OWN_BUILD, options.target);
  const fetched = fetchRelease(options.release, { orion: options.orionOut !== undefined, run });
  try {
    const version = installExtension(fetched.chrome, options.target, fetched.version);
    if (options.orionOut !== undefined) {
      mkdirSync(options.orionOut, { recursive: true });
      copyFileSync(fetched.orion, join(options.orionOut, basename(fetched.orion)));
    }
    return version;
  } finally {
    rmSync(fetched.folder, { recursive: true, force: true });
  }
}

function main(args) {
  const options = parseArgs(args);
  const target = options.target;
  const firstInstall = !existsSync(target);
  const version = install(options);
  console.log(`recall extension ${version} installed in ${target}`);
  if (options.orionOut !== undefined)
    console.log(`The verified Orion zip recall-orion-v${version}.zip is in ${options.orionOut}, for the phone.`);
  if (firstInstall) {
    console.log(
      'First install: open chrome://extensions, turn on Developer mode, Load unpacked (⌘⇧G and the folder above),',
    );
    console.log("then open the extension's options, paste the ingest token and set the device label.");
  } else {
    console.log('The running extension reloads into it within a minute (or at once from its options: 检查更新).');
  }
}

if (import.meta.main) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`install-extension: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const assert = require('node:assert/strict');
const { build, Arch, Platform } = require('electron-builder');
const { listPackage, extractFile } = require('@electron/asar');
const { version } = require('../package.json');

delete process.env.ELECTRON_RUN_AS_NODE;
process.env.PYTHONDONTWRITEBYTECODE = '1';
const run = (exe, args) => execFileSync(exe, args, { stdio: 'inherit', windowsHide: true });

async function packageWindows(stage, demo) {
  const output = path.join(stage, demo ? 'demo' : 'desktop');
  const productName = demo ? 'OpenUFC Demo' : 'OpenUFC';
  const filename = demo ? 'OpenUFC-Demo.exe' : 'OpenUFC.exe';
  await build({
    targets: Platform.WINDOWS.createTarget('portable', Arch.x64),
    publish: 'never',
    config: {
      directories: { output },
      productName,
      appId: demo ? 'cn.edu.pku.openufc.demo' : 'cn.edu.pku.openufc',
      extraMetadata: { demo, productName },
      extraResources: [{from: path.join(stage, 'openufc-backend'), to: 'backend'}],
      win: { artifactName: filename },
      portable: { splashImage: path.join(stage, 'startup.bmp') }
    }
  });

  const archive = path.join(output, 'win-unpacked/resources/app.asar');
  assert.equal(JSON.parse(extractFile(archive, 'package.json')).demo, demo);
  const names = new Set(listPackage(archive).map(file => file.replaceAll('\\', '/')));
  for (const file of fs.readdirSync('ui')) assert(names.has('/ui/' + file), file);
  assert(names.has('/node_modules/lucide-static/LICENSE'));
  const exe = path.join(output, filename);
  execFileSync(exe, ['--smoke'], {
    stdio: 'inherit', windowsHide: true, timeout: 240000,
    env: {...process.env, TEMP: stage, TMP: stage}
  });
  console.log(productName, version, 'passed. SHA-256', createHash('sha256').update(fs.readFileSync(exe)).digest('hex'));
  return [exe, path.resolve(demo ? 'dist-demo' : 'dist', filename)];
}

async function main() {
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'OpenUFC-build-'));
  try {
    run(require('electron'), ['scripts/build-icon.cjs', stage]);
    run(process.env.OPENUFC_PYTHON || '.venv/Scripts/python.exe', [
      '-m', 'PyInstaller', '--noconfirm', '--onedir', '--console', '--name', 'openufc-backend',
      '--distpath', stage, '--workpath', path.join(stage, 'work'), '--specpath', stage,
      '--hidden-import', 'pyvisa_py',
      '--collect-submodules', 'telnetlib3.encodings', '--copy-metadata', 'telnetlib3',
      '--exclude-module', 'pytest', 'main.py'
    ]);
    const binaries = [await packageWindows(stage, false), await packageWindows(stage, true)];
    for (const [exe, target] of binaries) {
      fs.mkdirSync(path.dirname(target), {recursive: true});
      fs.copyFileSync(exe, target + '.new');
      fs.renameSync(target + '.new', target);
      console.log(target);
    }
  } finally {
    assert.equal(path.dirname(stage), path.resolve(os.tmpdir()));
    fs.rmSync(stage, {recursive: true, maxRetries: 5, retryDelay: 200});
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });

const { app, BrowserWindow, dialog, ipcMain, nativeTheme, screen, shell } = require('electron');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');

const token = require('node:crypto').randomBytes(32).toString('hex');
const headers = { 'X-OpenUFC': token };
const smoke = process.argv.includes('--smoke');
const pkg = require('../package.json');
const demo = app.isPackaged ? pkg.demo === true : process.argv.includes('--demo');
const appVersion = pkg.version;
const mode = demo ? 'demo' : smoke ? 'smoke' : 'desktop';
let chosenDirectory, testLibrary;
let mainWindow, startupWindow, child, url, closing, done, failed;
if (smoke) app.setPath('userData', fs.mkdtempSync(path.join(app.getPath('temp'), 'photon-test-')));
else if (demo) app.setPath('userData', path.join(app.getPath('appData'), 'OpenUFC Demo'));

function pythonExecutable() {
  if (process.env.OPENUFC_PYTHON) {
    return process.env.OPENUFC_PYTHON;
  }
  const root = app.getAppPath();
  const candidate = process.platform === 'win32'
    ? path.join(root, '.venv', 'Scripts', 'python.exe')
    : path.join(root, '.venv', 'bin', 'python');
  if (fs.existsSync(candidate)) {
    return candidate;
  }
  if (process.platform === 'win32') {
    const launcher = spawnSync('py', ['--version'], { windowsHide: true });
    if (!launcher.error && launcher.status === 0) {
      return 'py';
    }
  }
  return process.platform === 'win32' ? 'python' : 'python3';
}

function setColorMode(mode) {
  if (!['auto', 'light', 'dark'].includes(mode)) throw new Error('Invalid color mode');
  nativeTheme.themeSource = mode === 'auto' ? 'system' : mode;
}

function start() {
  const cwd = smoke || demo || app.isPackaged ? app.getPath('userData') : app.getAppPath();
  fs.mkdirSync(cwd, {recursive:true});
  const bundled = path.join(process.resourcesPath, 'backend', 'openufc-backend.exe');
  return new Promise((resolve, reject) => {
    child = spawn(app.isPackaged ? bundled : pythonExecutable(), app.isPackaged ? [] : [path.join(app.getAppPath(), 'main.py')], {
      cwd, windowsHide:true, env:{...process.env, PYTHONUTF8:'1', OPENUFC_TOKEN:token, OPENUFC_MODE:mode}
    });
    const timeout = setTimeout(() => reject(Error('Measurement process timed out')), 25000);
    let error = '';
    child.stderr.on('data', data => { error = (error + data).slice(-3200); console.error(String(data)); });
    child.on('error', reject);
    child.on('exit', code => {
      clearTimeout(timeout);
      failed = true;
      if (!url) reject(Error(error || 'Measurement process exited with code ' + code));
      else if (!closing && !done) mainWindow?.webContents.send('failure', 'Measurement process stopped. Check recordings and restart OpenUFC.');
    });
    require('node:readline').createInterface({input:child.stdout}).on('line', line => {
      if (url || !line.startsWith('{')) return;
      try {
        const {port,theme} = JSON.parse(line);
        if (!Number.isInteger(port)) return;
        url = 'http://127.0.0.1:' + port;
        clearTimeout(timeout);
        setColorMode(theme);
        resolve();
      } catch (e) { reject(e); }
    });
  });
}

async function call(name, args={}) {
  const response = await fetch(url + '/' + name, {
    method:'POST', headers: {...headers, 'X-Desktop':token}, body:JSON.stringify(args)
  });
  const result = await response.json();
  if (!response.ok) throw Error(result.error);
  return result;
}

async function quit(confirm=false) {
  if (closing || done) return;
  closing = true;
  try {
    if (!failed && url) {
      const {pending} = await call('close', {confirm});
      if (pending.length) {
        closing = false;
        mainWindow?.webContents.send('confirm-close', pending);
        return;
      }
    }
    child?.stdin.end();
    if (child && !failed) {
      const code = await new Promise(resolve=>child.once('exit',resolve));
      if (code !== 0) throw Error('The measurement process did not close cleanly.');
    }
    if (smoke && fs.existsSync(testLibrary)) throw Error('Temporary recordings were not removed');
    done = true;
    app.quit();
  } catch (e) {
    closing = false;
    if (smoke) { console.error(e); app.exit(1); return; }
    dialog.showErrorBox('OpenUFC could not finish saving', e.message);
  }
}

const actions = new Set('state scan probe attach settings reset rename remove start stop list trace allan noise metadata title delete'.split(' '));
function toggleFullscreen() {
  mainWindow.setFullScreen(!mainWindow.isFullScreen());
}

ipcMain.handle('command', async (event, name, args) => {
  if (event.sender !== mainWindow.webContents || event.senderFrame !== mainWindow.webContents.mainFrame) throw Error('Unexpected window');
  if (actions.has(name)) return call(name, args);
  switch (name) {
    case 'ready':
      if (!smoke) { mainWindow.show(); startupWindow?.destroy(); }
      return url + '/live';
    case 'theme': return setColorMode(args);
    case 'version': return appVersion;
    case 'fullscreen': return toggleFullscreen();
    case 'minimize': return mainWindow.minimize();
    case 'maximize': return mainWindow.isMaximized() ? mainWindow.unmaximize() : mainWindow.maximize();
    case 'close': return quit();
    case 'confirm': return quit(true);
    case 'folder': {
      const {directory} = await call('state');
      fs.mkdirSync(directory, {recursive:true});
      const error = await shell.openPath(directory);
      if (error) throw Error(error);
      break;
    }
    case 'choose': {
      if (demo) throw Error('Demo recordings stay in the temporary library.');
      const result = await dialog.showOpenDialog(mainWindow, {properties:['openDirectory','createDirectory'],defaultPath:args});
      chosenDirectory=result.filePaths[0];
      return chosenDirectory;
    }
    case 'preferences': {
      if (args.directory !== chosenDirectory && args.directory !== (await call('state')).directory) {
        throw Error('Select a recording directory first.');
      }
      const state=await call(name,args);
      chosenDirectory=undefined;
      return state;
    }
    case 'csv': {
      const {record,series,interval} = args;
      if (!['waveform','adev'].includes(series)) throw Error('Invalid series');
      const item = await call('metadata',{record});
      const filename = path.basename(item.file_name,'.lmp') + '-' + series + '.csv';
      const result = await dialog.showSaveDialog(mainWindow,{defaultPath:filename,filters:[{name:'CSV',extensions:['csv']}]});
      if (!result.canceled) return call('export',{record,series,interval,output:result.filePath});
      break;
    }
    default: throw Error('Unknown desktop command');
  }
});

async function showStartupWindow() {
  startupWindow = new BrowserWindow({
    width: 480, height: 240, useContentSize: true, frame: false, resizable: false,
    maximizable: false, fullscreenable: false, show: false, backgroundColor: '#10151b',
    title: 'Starting OpenUFC', icon: path.join(app.getAppPath(), 'assets', 'icon.ico'),
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false }
  });
  startupWindow.on('closed', () => { startupWindow = null; });
  await startupWindow.loadFile(path.join(app.getAppPath(), 'ui', 'startup.html'));
  startupWindow.show();
}

function fitWindowToDisplay() {
  if (!mainWindow || mainWindow.isMinimized() || mainWindow.isMaximized() || mainWindow.isFullScreen()) return;
  const bounds = mainWindow.getBounds();
  const area = screen.getDisplayMatching(bounds).workArea;
  const minWidth = Math.min(640, area.width);
  const minHeight = Math.min(440, area.height);
  const [currentWidth, currentHeight] = mainWindow.getMinimumSize();
  if (currentWidth !== minWidth || currentHeight !== minHeight) {
    mainWindow.setMinimumSize(minWidth, minHeight);
  }
  const width = Math.max(minWidth, Math.min(bounds.width, area.width));
  const height = Math.max(minHeight, Math.min(bounds.height, area.height));
  const x = Math.max(area.x, Math.min(bounds.x, area.x + area.width - width));
  const y = Math.max(area.y, Math.min(bounds.y, area.y + area.height - height));
  if (x !== bounds.x || y !== bounds.y || width !== bounds.width || height !== bounds.height) {
    mainWindow.setBounds({ x, y, width, height });
  }
}

function createWindow() {
  const { workArea } = screen.getPrimaryDisplay();
  mainWindow = new BrowserWindow({
    width: Math.min(1440, workArea.width),
    height: Math.min(980, workArea.height),
    show: false,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0c1015' : '#f2f6f7',
    title: demo ? 'OpenUFC Demo' : 'OpenUFC',
    icon: path.join(app.getAppPath(), 'assets', 'icon.ico'),
    frame: false,
    titleBarStyle: 'hidden',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      offscreen: smoke,
      backgroundThrottling: !smoke,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  const contents = mainWindow.webContents;
  contents.on('did-finish-load', () => contents.send('fullscreen', mainWindow.isFullScreen()));
  mainWindow.on('enter-full-screen', () => contents.send('fullscreen', true));
  mainWindow.on('leave-full-screen', () => contents.send('fullscreen', false));
  contents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown' && input.key === 'F11' && !input.control && !input.alt && !input.shift && !input.meta) {
      event.preventDefault();
      if (!input.isAutoRepeat) toggleFullscreen();
    }
  });
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', (event) => event.preventDefault());
  contents.session.webRequest.onBeforeSendHeaders({ urls: ['http://127.0.0.1/*'] }, (request, done) => {
    if (request.webContentsId === contents.id && request.url === url + '/live') {
      Object.assign(request.requestHeaders, headers);
    }
    done({ requestHeaders: request.requestHeaders });
  });
  fitWindowToDisplay();
  for (const event of ['moved', 'unmaximize', 'restore']) {
    mainWindow.on(event, fitWindowToDisplay);
  }
  screen.on('display-metrics-changed', fitWindowToDisplay);
  screen.on('display-removed', fitWindowToDisplay);

  contents.on('render-process-gone', () => {
    if (!smoke && !closing) {
      dialog.showErrorBox('OpenUFC', 'The view stopped unexpectedly. Reopening without interrupting measurements.');
      contents.reload();
    }
  });
  contents.on('console-message', (_, level, message) => { if (smoke && level > 1) console.error(message); });
  mainWindow.on('close', event => {
    if (!done) { event.preventDefault(); quit(); }
  });
  mainWindow.on('closed', () => { mainWindow = null; });
  return mainWindow.loadFile(path.join(app.getAppPath(), 'ui', 'index.html'));
}

app.on('before-quit', event => {
  if (!done && url) { event.preventDefault(); quit(); }
});
if (!smoke && !app.requestSingleInstanceLock()) app.exit(0);
app.on('second-instance', () => { mainWindow?.restore(); mainWindow?.focus(); });
app.whenReady().then(async () => {
  if (!smoke) await showStartupWindow();
  await start();
  await createWindow();
  if (smoke) {
    testLibrary = (await call('state')).directory;
    await require('./smoke')(mainWindow, demo);
    if (!fs.existsSync(testLibrary)) throw Error('No test recordings created');
    await quit(true);
  }
}).catch(error => {
  child?.stdin.end();
  if (!smoke) dialog.showErrorBox('OpenUFC', error.message);
  console.error(error);
  app.exit(1);
});

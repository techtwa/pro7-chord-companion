'use strict';

const { app, BrowserWindow, dialog, ipcMain } = require('electron');
const { execFile } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const {
  loadPresentationProto,
  extractSlidesFromPresentation,
  applyChordProEditsToPresentation,
} = require('./chordMapper');
const { autoDetectProPresenter } = require('./pro7Discovery');

const BACKUP_DIR_NAME = '_ChordEditorBackups';
let protoRoot = null;
let mainWindow = null;

function resolveProtoDir() {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'proto');
  }
  return path.join(__dirname, 'proto');
}

function getProtoRoot() {
  if (!protoRoot) {
    protoRoot = loadPresentationProto(resolveProtoDir());
  }
  return protoRoot;
}

function getDefaultLibraryPath() {
  return path.join(os.homedir(), 'Documents', 'ProPresenter', 'Libraries');
}

function scanLibraryRecursive(dirPath, rootDir, results) {
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === BACKUP_DIR_NAME) {
        continue;
      }
      scanLibraryRecursive(fullPath, rootDir, results);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.pro')) {
      let stat = null;
      try {
        stat = fs.statSync(fullPath);
      } catch {
        continue;
      }
      results.push({
        name: entry.name.replace(/\.pro$/i, ''),
        fileName: entry.name,
        filePath: fullPath,
        relativePath: path.relative(rootDir, fullPath),
        folder: path.dirname(path.relative(rootDir, fullPath)),
        size: stat.size,
        mtimeMs: stat.mtimeMs,
      });
    }
  }
}

function httpGetJson(host, port, apiPath, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const req = http.request(
      {
        hostname: host || '127.0.0.1',
        port: Number(port) || 1025,
        path: apiPath,
        method: 'GET',
        timeout: timeoutMs,
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            try {
              resolve({ ok: true, status: res.statusCode, data: body ? JSON.parse(body) : null });
            } catch {
              resolve({ ok: true, status: res.statusCode, data: null });
            }
          } else {
            resolve({ ok: false, status: res.statusCode, data: null });
          }
        });
      }
    );

    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, status: 0, error: 'timeout' });
    });

    req.on('error', (err) => {
      resolve({ ok: false, status: 0, error: err.message });
    });

    req.end();
  });
}

function isSlideActivePayload(payload) {
  if (!payload) {
    return false;
  }
  const presentation = payload.presentation;
  if (!presentation) {
    return false;
  }
  return Boolean(presentation.id && presentation.id.uuid);
}

async function pollPro7Status({ host = '127.0.0.1', port = 1025 } = {}) {
  const [focusedRes, activeRes] = await Promise.all([
    httpGetJson(host, port, '/v1/presentation/focused', 2000),
    httpGetJson(host, port, '/v1/presentation/active', 2000),
  ]);

  const connected = focusedRes.ok || activeRes.ok;
  const focusedName =
    focusedRes.ok &&
    focusedRes.data &&
    focusedRes.data.id &&
    typeof focusedRes.data.id.name === 'string'
      ? focusedRes.data.id.name
      : null;
  const focusedUuid =
    focusedRes.ok && focusedRes.data && focusedRes.data.id ? focusedRes.data.id.uuid || null : null;
  const onAir = activeRes.ok && isSlideActivePayload(activeRes.data);
  const activeName =
    onAir && activeRes.data.presentation.id ? activeRes.data.presentation.id.name || null : null;

  return {
    connected,
    onAir,
    focusedName,
    focusedUuid,
    activeName,
    error: connected ? null : focusedRes.error || activeRes.error || 'Unreachable',
  };
}

function execFileAsync(command, args) {
  return new Promise((resolve) => {
    execFile(command, args, { windowsHide: true }, (error, stdout, stderr) => {
      resolve({
        ok: !error,
        stdout: (stdout || '').trim(),
        stderr: (stderr || '').trim(),
        error,
      });
    });
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function isProPresenterRunning() {
  if (process.platform === 'win32') {
    const res = await execFileAsync('powershell.exe', [
      '-NoProfile',
      '-Command',
      'if (Get-Process -Name "ProPresenter" -ErrorAction SilentlyContinue) { "RUNNING" } else { "STOPPED" }',
    ]);
    return res.stdout.includes('RUNNING');
  }

  if (process.platform === 'darwin') {
    const res = await execFileAsync('pgrep', ['-x', 'ProPresenter']);
    return res.ok;
  }

  return false;
}

async function gracefulQuitProPresenter(timeoutMs = 15000) {
  if (process.platform === 'win32') {
    await execFileAsync('powershell.exe', [
      '-NoProfile',
      '-Command',
      'Get-Process -Name "ProPresenter" -ErrorAction SilentlyContinue | ForEach-Object { [void]$_.CloseMainWindow() }',
    ]);
  } else if (process.platform === 'darwin') {
    await execFileAsync('osascript', ['-e', 'quit app "ProPresenter"']);
  } else {
    return false;
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await isProPresenterRunning())) {
      return true;
    }
    await sleep(500);
  }
  return false;
}

function findWindowsProPresenterExe() {
  const candidates = [
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Renewed Vision', 'ProPresenter', 'ProPresenter.exe'),
    path.join(
      process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
      'Renewed Vision',
      'ProPresenter',
      'ProPresenter.exe'
    ),
  ];
  for (const exe of candidates) {
    if (fs.existsSync(exe)) {
      return exe;
    }
  }
  return null;
}

async function relaunchProPresenter() {
  if (process.platform === 'win32') {
    const exePath = findWindowsProPresenterExe();
    if (!exePath) {
      return { ok: false, message: 'ProPresenter.exe not found in default Program Files paths.' };
    }
    const res = await execFileAsync('powershell.exe', [
      '-NoProfile',
      '-Command',
      `Start-Process -FilePath '${exePath.replace(/'/g, "''")}'`,
    ]);
    return { ok: res.ok, message: res.ok ? `Relaunched ${exePath}` : res.stderr };
  }

  if (process.platform === 'darwin') {
    const res = await execFileAsync('open', ['-a', 'ProPresenter']);
    return { ok: res.ok, message: res.ok ? 'Relaunched ProPresenter.app' : res.stderr };
  }

  return { ok: false, message: `Unsupported platform: ${process.platform}` };
}

function formatBackupTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    '_',
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join('');
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 880,
    minWidth: 1024,
    minHeight: 700,
    backgroundColor: '#020617',
    title: 'Pro7 Chord Companion',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// IPC handlers
ipcMain.handle('get-default-library-path', async () => {
  const defaultPath = getDefaultLibraryPath();
  return {
    path: defaultPath,
    exists: fs.existsSync(defaultPath),
  };
});

ipcMain.handle('get-app-info', async () => ({
  name: app.getName(),
  version: app.getVersion(),
  electron: process.versions.electron,
  node: process.versions.node,
  platform: process.platform,
}));

ipcMain.handle('pick-library-folder', async (event, currentPath) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const options = {
    properties: ['openDirectory'],
  };
  if (typeof currentPath === 'string' && currentPath.trim() && fs.existsSync(currentPath.trim())) {
    options.defaultPath = currentPath.trim();
  }
  const result = win
    ? await dialog.showOpenDialog(win, options)
    : await dialog.showOpenDialog(options);
  if (result.canceled || !result.filePaths || result.filePaths.length === 0) {
    return null;
  }
  return result.filePaths[0];
});

ipcMain.handle('scan-library', async (_event, folderPath) => {
  const targetDir = folderPath || getDefaultLibraryPath();
  if (!fs.existsSync(targetDir)) {
    return { ok: false, error: `Library folder not found: ${targetDir}`, files: [] };
  }
  const files = [];
  scanLibraryRecursive(targetDir, targetDir, files);
  files.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  return { ok: true, path: targetDir, files };
});

ipcMain.handle('load-pro-file', async (_event, filePath) => {
  try {
    if (!filePath || !fs.existsSync(filePath)) {
      return { ok: false, error: `File not found: ${filePath}` };
    }
    const root = getProtoRoot();
    const Presentation = root.lookupType('rv.data.Presentation');
    const rawBytes = fs.readFileSync(filePath);
    const msg = Presentation.decode(rawBytes);
    const slides = extractSlidesFromPresentation(msg);

    return {
      ok: true,
      filePath,
      name: msg.name || path.basename(filePath, '.pro'),
      musicKey: (msg.music && (msg.music.userMusicKey || msg.music.originalMusicKey)) || msg.musicKey || '',
      slides,
      byteLength: rawBytes.length,
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('poll-pro7-status', async (_event, options) => {
  return pollPro7Status(options);
});

ipcMain.handle('auto-detect-pro7', async (_event, options) => {
  return autoDetectProPresenter(options || {});
});

ipcMain.handle('safe-save-and-restart', async (_event, payload) => {
  const {
    filePath,
    slides,
    host = '127.0.0.1',
    port = 1025,
    forceOnAir = false,
    skipRestart = false,
  } = payload || {};

  if (!filePath || !fs.existsSync(filePath)) {
    return { ok: false, code: 'FILE_NOT_FOUND', message: `File not found: ${filePath}` };
  }

  // 1. Check live ON AIR state before touching anything
  const status = await pollPro7Status({ host, port });
  if (status.onAir && !forceOnAir) {
    return {
      ok: false,
      code: 'ON_AIR',
      message: `ProPresenter is currently ON AIR${status.activeName ? ` ("${status.activeName}")` : ''}. Override required to proceed.`,
      activeName: status.activeName,
    };
  }

  // 2. Pre-quit validation & encoding BEFORE closing ProPresenter
  let encoded;
  let summary;
  try {
    const root = getProtoRoot();
    const Presentation = root.lookupType('rv.data.Presentation');
    const rawBytes = fs.readFileSync(filePath);
    const msg = Presentation.decode(rawBytes);
    summary = applyChordProEditsToPresentation(root, msg, slides);
    encoded = Presentation.encode(msg).finish();
  } catch (err) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      message: err.message,
    };
  }

  // 3. Gracefully quit ProPresenter if it is running (and not skipped)
  let wasRunning = false;
  let exitedCleanly = true;
  if (!skipRestart) {
    wasRunning = await isProPresenterRunning();
    if (wasRunning) {
      exitedCleanly = await gracefulQuitProPresenter(15000);
      if (!exitedCleanly) {
        return {
          ok: false,
          code: 'QUIT_TIMEOUT',
          message: 'Timed out waiting for ProPresenter to close cleanly. No file changes were written.',
        };
      }
    }
  }

  // 4. Create timestamped backup and write encoded .pro binary
  let backupPath = '';
  try {
    const fileDir = path.dirname(filePath);
    const backupDir = path.join(fileDir, BACKUP_DIR_NAME);
    fs.mkdirSync(backupDir, { recursive: true });
    const baseName = path.basename(filePath);
    backupPath = path.join(backupDir, `${baseName}.${formatBackupTimestamp()}.bak`);
    fs.copyFileSync(filePath, backupPath);
    fs.writeFileSync(filePath, encoded);
  } catch (err) {
    return {
      ok: false,
      code: 'WRITE_ERROR',
      message: `Failed writing .pro file: ${err.message}`,
      backupPath,
    };
  }

  // 5. Relaunch ProPresenter if it was running before we saved
  let relaunchResult = null;
  if (wasRunning && !skipRestart) {
    relaunchResult = await relaunchProPresenter();
  }

  return {
    ok: true,
    backupPath,
    updatedSlideCount: summary.updatedSlideCount,
    totalChords: summary.totalChords,
    byteLength: encoded.length,
    wasRunning,
    relaunchResult,
  };
});

app.whenReady().then(() => {
  try {
    getProtoRoot();
  } catch (err) {
    console.error('Failed to load ProPresenter7 protobuf definitions:', err);
  }
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

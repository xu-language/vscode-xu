import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  LanguageClient,
  LanguageClientOptions,
  ServerOptions,
  TransportKind,
} from 'vscode-languageclient/node';

let client: LanguageClient | undefined;
let statusBarItem: vscode.StatusBarItem | undefined;

function findBinaryInPath(binName: string): string | undefined {
  const envPath = process.env.PATH || '';
  const delimiter = process.platform === 'win32' ? ';' : ':';
  const extensions = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  const dirs = envPath.split(delimiter);

  for (const dir of dirs) {
    for (const ext of extensions) {
      const full = path.join(dir, binName + ext);
      if (fs.existsSync(full)) {
        try {
          fs.accessSync(full, fs.constants.X_OK);
          return full;
        } catch {
          // not executable, continue
        }
      }
    }
  }
  return undefined;
}

function resolveServerCommand(): { command: string; args: string[] } | undefined {
  const config = vscode.workspace.getConfiguration('xu');
  const configuredPath = config.get<string>('languageServerPath', 'xu').trim();

  // If user configured a specific executable path (not "xu")
  if (configuredPath && configuredPath !== 'xu') {
    const resolved = path.isAbsolute(configuredPath)
      ? configuredPath
      : path.resolve(vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || '.', configuredPath);
    if (fs.existsSync(resolved)) {
      const base = path.basename(resolved).toLowerCase();
      if (base === 'xu-lsp' || base === 'xu-lsp.exe') {
        return { command: resolved, args: [] };
      }
      return { command: resolved, args: ['lsp'] };
    }
  }

  // Auto-detection strategy:
  // 1. Check workspace and nested Xu repository binaries
  for (const folder of vscode.workspace.workspaceFolders || []) {
    const binNames = [
      process.platform === 'win32' ? 'xu.exe' : 'xu',
      process.platform === 'win32' ? 'xu-lsp.exe' : 'xu-lsp',
    ];
    const candidates = binNames.flatMap((binName) => [
      path.join(folder.uri.fsPath, 'bin', binName),
      path.join(folder.uri.fsPath, 'xu', 'bin', binName),
    ]);
    for (const cand of candidates) {
      if (fs.existsSync(cand)) {
        const base = path.basename(cand).toLowerCase();
        if (base.startsWith('xu-lsp')) {
          return { command: cand, args: [] };
        }
        return { command: cand, args: ['lsp'] };
      }
    }
  }

  // 2. Check XU_ROOT environment variable
  if (process.env.XU_ROOT) {
    const xuFromRoot = path.join(
      process.env.XU_ROOT,
      'bin',
      process.platform === 'win32' ? 'xu.exe' : 'xu'
    );
    if (fs.existsSync(xuFromRoot)) {
      return { command: xuFromRoot, args: ['lsp'] };
    }
    const xuLspFromRoot = path.join(
      process.env.XU_ROOT,
      'bin',
      process.platform === 'win32' ? 'xu-lsp.exe' : 'xu-lsp'
    );
    if (fs.existsSync(xuLspFromRoot)) {
      return { command: xuLspFromRoot, args: [] };
    }
  }

  // 3. Check sibling repository: ../xu/bin/xu or ../xu/bin/xu-lsp
  const siblingXu = path.resolve(
    __dirname,
    '../../xu/bin',
    process.platform === 'win32' ? 'xu.exe' : 'xu'
  );
  if (fs.existsSync(siblingXu)) {
    return { command: siblingXu, args: ['lsp'] };
  }
  const siblingXuLsp = path.resolve(
    __dirname,
    '../../xu/bin',
    process.platform === 'win32' ? 'xu-lsp.exe' : 'xu-lsp'
  );
  if (fs.existsSync(siblingXuLsp)) {
    return { command: siblingXuLsp, args: [] };
  }

  // 4. Check system PATH
  const pathXu = findBinaryInPath('xu');
  if (pathXu) {
    return { command: pathXu, args: ['lsp'] };
  }
  const pathXuLsp = findBinaryInPath('xu-lsp');
  if (pathXuLsp) {
    return { command: pathXuLsp, args: [] };
  }

  // 5. Default fallback to PATH invocation
  return { command: 'xu', args: ['lsp'] };
}

function resolveXuCliCommand(): string {
  const resolved = resolveServerCommand();
  if (resolved) {
    const base = path.basename(resolved.command).toLowerCase();
    if (base === 'xu-lsp' || base === 'xu-lsp.exe') {
      const exeName = process.platform === 'win32' ? 'xu.exe' : 'xu';
      const sibling = path.join(path.dirname(resolved.command), exeName);
      if (fs.existsSync(sibling)) {
        return sibling;
      }
      return findBinaryInPath('xu') || 'xu';
    }
    return resolved.command;
  }
  return findBinaryInPath('xu') || 'xu';
}

function isValidUpdateMirror(raw: string): boolean {
  const t = raw.trim().toLowerCase();
  if (!t) {
    return true;
  }
  if (t.startsWith('https://')) {
    return true;
  }
  return (
    t.startsWith('http://127.0.0.1:') ||
    t.startsWith('http://127.0.0.1/') ||
    t.startsWith('http://localhost:') ||
    t.startsWith('http://localhost/') ||
    t.startsWith('http://[::1]:') ||
    t.startsWith('http://[::1]/')
  );
}

function quoteForShell(s: string): string {
  if (process.platform === 'win32') {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

interface XuUpdateCheckPayload {
  ok?: boolean;
  current_version?: string;
  latest_version?: string;
  current?: string;
  latest?: string;
  update_available?: boolean;
  release_url?: string;
}

async function checkForXuUpdates(silent: boolean): Promise<void> {
  const config = vscode.workspace.getConfiguration('xu');
  const mirror = config.get<string>('updateMirror', '').trim();
  if (!isValidUpdateMirror(mirror)) {
    if (!silent) {
      vscode.window.showWarningMessage(
        `Invalid "xu.updateMirror" URL (use https:// or loopback http://): ${mirror}`
      );
    }
    return;
  }
  const xuBin = resolveXuCliCommand();
  const args = ['update', '--check', '--json'];
  if (mirror) {
    args.push('--mirror', mirror);
  }

  const result = await new Promise<{ stdout: string; stderr: string; err: Error | null }>(
    (resolve) => {
      execFile(xuBin, args, { timeout: 15000, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
        resolve({ stdout: stdout || '', stderr: stderr || '', err: err || null });
      });
    }
  );

  if (result.err) {
    const detail = (result.stderr || result.err.message).trim();
    client?.outputChannel.appendLine(`Xu SDK update check failed: ${detail}`);
    if (!silent) {
      vscode.window.showWarningMessage(`Failed to check Xu SDK updates: ${detail}`);
    }
    return;
  }

  let payload: XuUpdateCheckPayload;
  try {
    payload = JSON.parse(result.stdout.trim()) as XuUpdateCheckPayload;
  } catch (parseErr) {
    client?.outputChannel.appendLine(`Xu SDK update check returned invalid JSON: ${parseErr}`);
    if (!silent) {
      vscode.window.showWarningMessage('Xu SDK update check returned invalid JSON output.');
    }
    return;
  }

  const currentVer = payload.current_version || payload.current || 'unknown';
  const latestVer = payload.latest_version || payload.latest || 'unknown';
  const hasUpdate = Boolean(payload.update_available);

  if (hasUpdate) {
    if (statusBarItem) {
      statusBarItem.text = `$(cloud-download) Xu ${latestVer}`;
      statusBarItem.tooltip = `Xu SDK update available: ${currentVer} → ${latestVer} (click to restart LSP or run "Xu: Check for SDK Updates")`;
      statusBarItem.show();
    }
    const choice = await vscode.window.showInformationMessage(
      `Xu SDK update available: ${currentVer} → ${latestVer}`,
      'Update in Terminal',
      'Release Notes'
    );
    if (choice === 'Update in Terminal') {
      const term = vscode.window.createTerminal('Xu Update');
      term.show(true);
      const parts = [quoteForShell(xuBin), 'update'];
      if (mirror) {
        parts.push('--mirror', quoteForShell(mirror));
      }
      term.sendText(parts.join(' '));
    } else if (choice === 'Release Notes') {
      const url = payload.release_url || `https://github.com/xu-language/xu/releases/tag/v${latestVer}`;
      void vscode.env.openExternal(vscode.Uri.parse(url));
    }
  } else if (!silent) {
    vscode.window.showInformationMessage(`Xu SDK is up to date (${currentVer}).`);
  }
}

async function startLanguageServer(context: vscode.ExtensionContext): Promise<void> {
  const resolved = resolveServerCommand();
  if (!resolved) {
    vscode.window.showErrorMessage(
      'Xu Language Server binary not found. Please install Xu or configure "xu.languageServerPath".'
    );
    return;
  }

  const serverOptions: ServerOptions = {
    run: {
      command: resolved.command,
      args: resolved.args,
      transport: TransportKind.stdio,
    },
    debug: {
      command: resolved.command,
      args: resolved.args,
      transport: TransportKind.stdio,
    },
  };

  const clientOptions: LanguageClientOptions = {
    documentSelector: [{ scheme: 'file', language: 'xu' }],
    synchronize: {
      fileEvents: vscode.workspace.createFileSystemWatcher('**/*.xu'),
    },
    outputChannelName: 'Xu Language Server',
  };

  client = new LanguageClient('xu-lsp', 'Xu Language Server', serverOptions, clientOptions);

  try {
    client.outputChannel.appendLine(
      `Starting Xu Language Server: ${resolved.command} ${resolved.args.join(' ')}`.trim()
    );
    await client.start();
    if (statusBarItem) {
      statusBarItem.text = '$(check) Xu LSP';
      statusBarItem.tooltip = `Xu Language Server active (${resolved.command})`;
      statusBarItem.show();
    }
  } catch (err) {
    if (statusBarItem) {
      statusBarItem.text = '$(error) Xu LSP';
      statusBarItem.tooltip = `Failed to start: ${err}`;
      statusBarItem.show();
    }
    vscode.window.showErrorMessage(`Failed to start Xu Language Server: ${err}`);
  }
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBarItem.command = 'xu.restartServer';
  context.subscriptions.push(statusBarItem);

  context.subscriptions.push(
    vscode.commands.registerCommand('xu.restartServer', async () => {
      if (client) {
        if (statusBarItem) {
          statusBarItem.text = '$(sync~spin) Xu LSP';
        }
        await client.stop();
        client = undefined;
      }
      await startLanguageServer(context);
      vscode.window.showInformationMessage('Xu Language Server restarted.');
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('xu.showOutput', () => {
      client?.outputChannel.show();
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('xu.checkUpdates', async () => {
      await checkForXuUpdates(false);
    })
  );

  await startLanguageServer(context);

  const checkOnStartup = vscode.workspace
    .getConfiguration('xu')
    .get<boolean>('checkUpdatesOnStartup', false);
  if (checkOnStartup) {
    void checkForXuUpdates(true);
  }
}

export async function deactivate(): Promise<void> {
  if (client) {
    await client.stop();
    client = undefined;
  }
}

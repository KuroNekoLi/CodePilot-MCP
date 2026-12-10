import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
if (process.platform === 'win32') {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const framework = join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET', process.arch === 'ia32' ? 'Framework' : 'Framework64', 'v4.0.30319');
  const compiler = join(framework, 'csc.exe');
  const refs = ['System.dll','System.Core.dll','System.Drawing.dll','System.Windows.Forms.dll','System.Web.Extensions.dll','WPF/UIAutomationClient.dll','WPF/UIAutomationTypes.dll','WPF/WindowsBase.dll'].map(name => join(framework,name));
  if (![compiler,...refs].every(path => existsSync(path))) throw Error('WINDOWS_DESKTOP_FRAMEWORK_UNAVAILABLE');
  const output = join(root,'dist','mcp-adapters','windows-desktop.exe');
  mkdirSync(dirname(output), {recursive:true});
  const result = spawnSync(compiler, ['/nologo','/target:exe','/optimize+','/out:'+output,...refs.map(path=>'/reference:'+path),join(root,'native','windows-desktop.cs')], {stdio:'inherit',windowsHide:true,timeout:120000});
  if (result.status !== 0 || !existsSync(output)) throw Error('WINDOWS_DESKTOP_BUILD_FAILED');
}

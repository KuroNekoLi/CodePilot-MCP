import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const label = 'com.codepilot.bbc-coordinator-tunnel';
const sleep = ms => delay(ms);

export function coordinatorReadiness(env, execute = spawnSync) {
  const base = env.BBC_WORKFLOW_COORDINATOR_URL?.trim();
  if (!base) return env.BBC_WORKFLOW_REQUIRE_COORDINATOR === '1' ? 'unavailable' : 'not-configured';
  try {
    const url = new URL(base);
    if (!['http:', 'https:'].includes(url.protocol) || (url.protocol === 'http:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) || url.username || url.password || url.search || url.hash) return 'unavailable';
    url.pathname = url.pathname.replace(/\/$/, '') + '/readyz';
    const result = execute(process.platform === 'win32' ? 'curl.exe' : '/usr/bin/curl', ['--fail', '--silent', '--max-time', '3', '--noproxy', '*', url.href], { encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 8192 });
    return result.status === 0 && JSON.parse(result.stdout).status === 'ready' ? 'ready' : 'unavailable';
  } catch { return 'unavailable'; }
}

export function tunnelArgs({ host, key, port = 18092, platform = process.platform }) {
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*@[A-Za-z0-9][A-Za-z0-9.-]*$/.test(host || '') || !(platform === 'win32' ? win32.isAbsolute(key || '') : isAbsolute(key || '')) || /[\r\n\0]/.test(key) || !Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid Coordinator SSH configuration.');
  return ['-F', platform === 'win32' ? 'NUL' : '/dev/null', '-N', '-T', '-i', key, '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ExitOnForwardFailure=yes', '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=3', '-L', `127.0.0.1:${port}:127.0.0.1:${port}`, host];
}

// Do not kill an existing forward owned by another process. Reuse it while ready;
// SSH itself detects a broken transport, and only our child may be terminated.
export async function supervise({ probe, start, wait = sleep, stopped = () => false, log = () => {} }) {
  let child, failures = 0, backoff = 1000;
  try {
    while (!stopped()) {
      if (probe() === 'ready') {
        failures = 0; backoff = 1000;
        await wait(5000); continue;
      }
      if (child?.running()) {
        if (++failures >= 3) { child.stop(); child = undefined; failures = 0; }
        await wait(5000); continue;
      }
      if (stopped()) break;
      child = start();
      log('Coordinator tunnel reconnect attempted');
      await wait(backoff);
      backoff = Math.min(backoff * 2, 30000);
    }
  } finally { if (child?.running()) child.stop(); }
}

function startSsh(args) {
  const child = spawn(process.platform === 'win32' ? 'ssh.exe' : '/usr/bin/ssh', args, { stdio: 'ignore', windowsHide: true });
  let active = true;
  child.once('error', () => { active = false; });
  child.once('exit', () => { active = false; });
  return { running: () => active, stop: () => { if (active) child.kill('SIGTERM'); } };
}

const xml = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');
export function launchAgentPlist(programArgs) {
  return '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>Label</key><string>' + label + '</string><key>ProgramArguments</key><array>' + programArgs.map(v => '<string>' + xml(v) + '</string>').join('') + '</array><key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>15</integer></dict></plist>\n';
}

async function main() {
  if (!['darwin','win32'].includes(process.platform)) throw new Error('This supervisor is for macOS and Windows.');
  const [action, host, key, portValue = '18092'] = process.argv.slice(2);
  const port = Number(portValue);
  if (!['install', 'run'].includes(action)) throw new Error('Usage: bbc-coordinator-tunnel.mjs install <user@host> <absolute SSH key path> [port]');
  const args = tunnelArgs({ host, key, port });
  if (!existsSync(key)) throw new Error('Configured SSH identity file is missing.');
  if (action === 'install' && process.platform === 'win32') {
    const support = join(process.env.LOCALAPPDATA || join(homedir(),'AppData','Local'),'CodePilotMCP');
    const installed = join(support,'bbc-coordinator-tunnel.mjs');
    const task = 'CodePilotMCP-BBC-Coordinator-Tunnel';
    const source = readFileSync(fileURLToPath(import.meta.url),'utf8');
    const quote = value => '"' + value + '"';
    const program = [process.execPath, installed, 'run', host, key, String(port)];
    if(program.some(value => /["\r\n\0]/.test(value))) throw new Error('Unsafe task argument.');
    const query=spawnSync('schtasks.exe',['/Query','/TN',task],{windowsHide:true,stdio:'ignore'});
    if(query.status===0) {
      if(existsSync(installed)&&readFileSync(installed,'utf8')===source) { console.log('Existing Coordinator task found; verify its configured identity/arguments via Task Scheduler before reuse.'); return; }
      throw new Error('Existing Coordinator task differs; inspect and update under approved maintenance.');
    }
    mkdirSync(support,{recursive:true});
    if(existsSync(installed)&&readFileSync(installed,'utf8')!==source) throw new Error('Existing supervisor file differs.');
    if(!existsSync(installed))writeFileSync(installed,source,{flag:'wx'});
    const ps = [
      '$ErrorActionPreference = "Stop"',
      '$me = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name',
      '$action = New-ScheduledTaskAction -Execute $env:BBC_TASK_NODE -Argument $env:BBC_TASK_ARGS',
      '$trigger = New-ScheduledTaskTrigger -AtLogOn -User $me',
      '$principal = New-ScheduledTaskPrincipal -UserId $me -LogonType Interactive -RunLevel Limited',
      '$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries',
      'Register-ScheduledTask -TaskName $env:BBC_TASK_NAME -Action $action -Trigger $trigger -Principal $principal -Settings $settings | Out-Null',
      'Start-ScheduledTask -TaskName $env:BBC_TASK_NAME'
    ].join('; ');
    const created=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',ps],{windowsHide:true,stdio:'ignore',env:{...process.env,BBC_TASK_NODE:program[0],BBC_TASK_ARGS:program.slice(1).map(quote).join(' '),BBC_TASK_NAME:task},timeout:30000});
    if(created.status!==0)throw new Error('Task Scheduler registration/start failed; inspect current user permissions and existing task before retry.');
    console.log('Coordinator tunnel scheduled at Windows user logon. Verify /readyz before use.');
    return;
  }
  if (action === 'install') {
    const dir = join(homedir(), 'Library', 'LaunchAgents');
    const path = join(dir, label + '.plist');
    const support = join(homedir(), 'Library', 'Application Support', 'CodePilotMCP');
    const installed = join(support, 'bbc-coordinator-tunnel.mjs');
    const source = readFileSync(fileURLToPath(import.meta.url), 'utf8');
    const plist = launchAgentPlist([process.execPath, installed, 'run', host, key, String(port)]);
    const domain = 'gui/' + process.getuid();
    const loaded = spawnSync('/bin/launchctl', ['print', domain + '/' + label], { stdio: 'ignore' }).status === 0;
    if (loaded) {
      if (existsSync(path) && readFileSync(path, 'utf8') === plist && existsSync(installed) && readFileSync(installed, 'utf8') === source) { console.log('Coordinator tunnel LaunchAgent already loaded.'); return; }
      throw new Error('Existing LaunchAgent has different configuration; update during an approved maintenance window.');
    }
    if (existsSync(path) && readFileSync(path, 'utf8') !== plist) throw new Error('Existing LaunchAgent file has different configuration.');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    mkdirSync(support, { recursive: true, mode: 0o700 });
    const temp = installed + '.' + process.pid + '.tmp';
    writeFileSync(temp, source, { mode: 0o600, flag: 'wx' });
    renameSync(temp, installed);
    writeFileSync(path, plist, { mode: 0o600 });
    const result = spawnSync('/bin/launchctl', ['bootstrap', domain, path], { stdio: 'ignore' });
    if (result.status !== 0) throw new Error('LaunchAgent bootstrap failed; inspect launchctl from the logged-in Mac account.');
    console.log('Coordinator tunnel LaunchAgent installed.');
    return;
  }
  let stopping = false;
  process.once('SIGTERM', () => { stopping = true; });
  process.once('SIGINT', () => { stopping = true; });
  await supervise({ probe: () => coordinatorReadiness({ BBC_WORKFLOW_COORDINATOR_URL: 'http://127.0.0.1:' + port }), start: () => startSsh(args), stopped: () => stopping, log: msg => console.error(msg) });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => { console.error(error.message); process.exitCode = 1; });

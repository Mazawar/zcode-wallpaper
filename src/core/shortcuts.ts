/**
 * Early-launch support, per platform — starts the wallpaper serve BEFORE
 * ZCode so the renderer is injected the moment it exists (plugin hosts spawn
 * ~10s later), and puts the CDP flag on the launch (ZCode only accepts
 * --remote-debugging-port at process start; a launch without it means no
 * injection for that whole session):
 *   win32   rewrite ZCode .lnk shortcuts to a generated wscript wrapper
 *   darwin  generate a launcher .app bundle in ~/Applications the user
 *           launches instead of ZCode (serve first, then
 *           `open -a ZCode --args --remote-debugging-port=…`)
 *   linux   rewrite user-scope .desktop entries to a wrapper script
 *
 * Two hard rules (D18): the plugin never touches machine configuration
 * (registry Run keys / autostart / LaunchAgents are off-limits — only the
 * user's own launch shortcuts and this plugin's data dir), and a wrapper
 * must never be able to BLOCK ZCode from starting: the serve step only runs
 * when BOTH the node executable and the plugin install exist, and the ZCode
 * launch runs unconditionally. Node/cli paths are baked per machine and
 * self-heal on every plugin session (an nvm move degrades to "no early
 * serve" until then, never to "ZCode won't start" - the 1.0.2 incident).
 * Content builders are pure and unit-tested; only the scanning parts touch
 * the OS.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
// execFileP is the execFile wrapper (argv array, no shell) — keep the honest
// name at call sites; aliasing it as `exec` misleads readers and CWE-78
// matchers alike (D42).
import { execFileP } from "./exec.js";
import { wrapperDir } from "./paths.js";

export interface ShortcutSyncResult {
  /** Shortcuts that gained the flag this run. */
  updated: string[];
  /** Shortcuts already carrying the flag (or not pointing at ZCode.exe). */
  skipped: string[];
  /** Shortcuts that could not be saved (typically ProgramData without elevation). */
  failed: Array<{ path: string; reason: string }>;
}

/** Chromium flags that stop occlusion misdetection from freezing media/rAF. */
export const ANTI_OCCLUSION_FLAGS = [
  "--disable-backgrounding-occluded-windows",
  "--disable-renderer-backgrounding",
];

/**
 * Where the generated launcher artifacts live. D33: NOT the plugin data dir
 * (uninstall wipes it — the dangling-.lnk incident) but the plugin's own
 * wrapperDir, which survives uninstall; the wrapper's built-in guards then
 * keep every shortcut launchable (node/cli missing → skip serve → launch
 * ZCode unconditionally). The cli.js path is discovered by probing upward
 * from this module (tsc layout, bundle layout, cache installs).
 */
function launcherHome(): { dir: string; root: string } {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(dir, "dist", "cli.js"))) break;
    dir = path.dirname(dir);
  }
  const home = wrapperDir();
  fs.mkdirSync(home, { recursive: true });
  return { dir: home, root: dir };
}

// --- cross-platform launch-script builders (pure, unit-tested) -----------------

/** D36: probe block — when the baked cli.js path is stale (plugin update or
 *  reinstall created a NEW version directory), pick the newest dist/cli.js
 *  from the plugin cache instead. Shared by the linux and mac builders. */
function probeBlock(cli: string): string[] {
  return [
    `CLI="${cli}"`,
    `if [ ! -f "$CLI" ]; then`,
    `  PD=$(dirname "$(dirname "$(dirname "$CLI")")")`,
    `  CLI_NEW=""`,
    `  for c in "$PD"/*/dist/cli.js; do`,
    `    [ -f "$c" ] || continue`,
    `    if [ -z "$CLI_NEW" ] || [ "$c" -nt "$CLI_NEW" ]; then CLI_NEW="$c"; fi`,
    `  done`,
    `  [ -n "$CLI_NEW" ] && CLI="$CLI_NEW"`,
    `fi`,
  ];
}

/** D29/D36 handshake + second-chance core shared by the linux and mac sh
 *  wrappers: the serve spawn guarded by BOTH node and cli existing, the
 *  zw-ports.txt boot handshake (delete the stale file → poll ~4s for the
 *  fresh one → numeric guard → baked-literal fallback), then the 25s
 *  second-chance respawn. The respawn is the subshell's LAST foreground
 *  command on purpose: a grandchild forked with & from an already-orphaned
 *  subshell can be reaped before it ever runs (proved by execution, not
 *  theory). verify-ports pins this output line-for-line and gates it with a
 *  real `sh -n` — keep the generated text byte-identical when editing. */
function shServeAndHandshake(node: string, cli: string, port: number, logFile: string): string[] {
  const health = `http://127.0.0.1:${port + 1}/api/health`;
  const portsFile = path.join(path.dirname(logFile), "zw-ports.txt");
  const spawnServe = `"${node}" "$CLI" serve --early --port ${port} --api-port ${port + 1} --pick-ports >> "${logFile}" 2>&1 &`;
  return [
    `PF="${portsFile}"`,
    `rm -f "$PF" 2>/dev/null`,
    `ZWCDP=${port}`,
    ...probeBlock(cli),
    `if [ -f "$CLI" ] && [ -x "${node}" ]; then`,
    `  ${spawnServe}`,
    `  i=0`,
    `  while [ "$i" -lt 20 ]; do`,
    `    [ -f "$PF" ] && break`,
    `    i=$((i+1))`,
    `    sleep 0.2`,
    `  done`,
    `  if [ -f "$PF" ]; then`,
    `    ZWCDP=$(sed -n 's/^cdp=//p' "$PF" | head -n 1 | tr -dc '0-9')`,
    `  fi`,
    "fi",
    `case "$ZWCDP" in ''|*[!0-9]*) ZWCDP=${port};; esac`,
    "( sleep 25",
    `  if command -v curl >/dev/null 2>&1; then curl -sf "${health}" >/dev/null 2>&1 || SPAWN=1`,
    `  elif command -v wget >/dev/null 2>&1; then wget -q -O /dev/null "${health}" 2>/dev/null || SPAWN=1`,
    "  fi",
    `  if [ "$SPAWN" = "1" ] && [ -f "${cli}" ] && [ -x "${node}" ]; then`,
    `    "${node}" "$CLI" serve --early --port ${port} --api-port ${port + 1} --pick-ports >> "${logFile}" 2>&1`,
    "  fi",
    ") &",
  ];
}

/** The wrapper shell script: serve first (only if node AND the plugin both
 *  exist — a wrapper must never block the launch), then launch ZCode with
 *  the canonical CDP + anti-occlusion flags, then a backgrounded second
 *  chance that re-arms a dead serve 25s in (D24 parity with the Windows
 *  VBS; the plugin host's own 10s retry loop is the other half). */
export function buildEarlyLaunchSh(
  node: string,
  cli: string,
  port: number,
  originalCmd: string,
  logFile: string
): string {
  const parts = originalCmd
    .trim()
    .split(/\s+/)
    .filter((t) => t && !t.startsWith("--remote-debugging-port=") && !ANTI_OCCLUSION_FLAGS.includes(t));
  return [
    "#!/bin/sh",
    "# zcode-wallpaper early launch zw-launch-v4 (generated by the plugin)",
    `# original ZCode command: ${originalCmd.trim()}`,
    ...shServeAndHandshake(node, cli, port, logFile),
    [...parts, "--remote-debugging-port=$ZWCDP", ...ANTI_OCCLUSION_FLAGS].join(" "),
    "",
  ].join("\n");
}

/** macOS variant: launch ZCode via `open -a` (by app NAME — open searches
 *  /Applications + ~/Applications, so a moved install keeps launching), with
 *  an explicit dialog when even that fails, plus the same 25s second chance. */
export function buildEarlyLaunchCommand(
  node: string,
  cli: string,
  port: number,
  zcodeApp: string,
  logFile: string
): string {
  const appName = path.basename(zcodeApp).replace(/\.app$/, "");
  return [
    "#!/bin/sh",
    "# zcode-wallpaper early launch zw-launch-v4 (generated by the plugin)",
    ...shServeAndHandshake(node, cli, port, logFile),
    `open -a "${appName}" --args --remote-debugging-port=$ZWCDP ${ANTI_OCCLUSION_FLAGS.join(" ")} || osascript -e 'display dialog "zcode-wallpaper: cannot find the ${appName} app. Start it once from /Applications - the plugin will repair this launcher." buttons {"OK"} default button "OK" with icon caution'`,
    "",
  ].join("\n");
}

/** macOS launcher .app bundle: the minimal Info.plist for the shell wrapper. */
export function buildAppBundlePlist(appName: string, bundleId: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>${appName}</string>
  <key>CFBundleDisplayName</key><string>${appName}</string>
  <key>CFBundleIdentifier</key><string>${bundleId}</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleExecutable</key><string>zw-launch</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>LSUIElement</key><true/>
</dict>
</plist>
`;
}

/** True when a .desktop Exec line already points at our wrapper. */
export function desktopEntryIsWrapped(execLine: string, wrapperPath: string): boolean {
  const t = execLine.trim();
  if (!t) return false;
  const first = t.split(/\s+/)[0].replace(/^(["'])(.*)\1$/, "$2");
  return path.resolve(first) === path.resolve(wrapperPath);
}

/** True when a .desktop Exec line launches ZCode (any absolute/relative
 *  form; binary names like zcode / ZCode / zcode-app all match — the exact
 *  "zcode" requirement was the Windows renamed-shortcut disease). */
export function desktopEntryIsZcode(execLine: string): boolean {
  const t = execLine.trim();
  if (!t) return false;
  const first = t.split(/\s+/)[0].replace(/^(["'])(.*)\1$/, "$2");
  const base = path.basename(first).toLowerCase();
  return base.startsWith("zcode");
}

/** Marker comment preserving the original Exec across rewrites. */
const DESKTOP_MARKER = "X-zcode-wallpaper-exec";

/**
 * Rewrites a .desktop entry's Exec to the wrapper. Returns the ORIGINAL Exec
 * line (from the marker when already wrapped, else the current line) — null
 * when the content has no Exec to work with.
 */
export function rewriteDesktopEntry(content: string, wrapperPath: string): { next: string; original: string } | null {
  const currentExec = content.match(/^Exec=(.*)$/m)?.[1] ?? "";
  if (!currentExec.trim()) return null;
  const original = content.match(/^#\s*X-zcode-wallpaper-exec=(.*)$/m)?.[1]?.trim() || currentExec.trim();
  if (desktopEntryIsWrapped(currentExec, wrapperPath)) return { next: content, original };
  const lines = content.split("\n");
  const markerLine = `# ${DESKTOP_MARKER}=${original}`;
  const out: string[] = [];
  let markerPlaced = false;
  for (const line of lines) {
    if (/^#\s*X-zcode-wallpaper-exec=/.test(line)) continue; // replaced below
    if (/^Exec=/.test(line)) {
      out.push(markerLine);
      markerPlaced = true;
      out.push(`Exec=${wrapperPath}`);
    } else {
      out.push(line);
    }
  }
  if (!markerPlaced) {
    // Exec vanished between read and map (shouldn't happen) — nothing to do
    return null;
  }
  return { next: out.join("\n"), original };
}

/** D33/D35: PowerShell that unwraps ONE shortcut back to a DIRECT ZCode.exe
 *  launch — the wrapper dependency goes, OUR LAUNCH FLAGS STAY (CDP port +
 *  anti-occlusion): a reinstall's first host can then inject into the running
 *  session without another restart (the flag-stripping variant made the
 *  wallpaper wait for a full extra launch cycle — the "why is re-wrap so
 *  slow" report). Skips anything that is not one of our wrapped entries;
 *  recovers the ZCode exe from the wrapper meta json next to the .vbs (else
 *  the probe fallback); idempotent — an already-plain entry is skipped. */
export function buildRestoreShortcutScript(lnk: string, zcodeFallback: string): string {
  const q = (s: string) => s.replace(/'/g, "''");
  return `
$ErrorActionPreference = 'Stop'
try {
  $ws = New-Object -ComObject WScript.Shell
  $s = $ws.CreateShortcut('${q(lnk)}')
  $t = [string]$s.TargetPath
  $a = [string]$s.Arguments
  if (-not ($t -match 'wscript\\.exe$' -and $a -match 'zw-launch\\.vbs')) { Write-Output 'not-ours'; exit }
  $vbsArg = ([regex]::Match($a, '"([^"]+zw-launch\\.vbs)"')).Groups[1].Value
  if (-not $vbsArg) { $vbsArg = (($a -split ' ')[0] -replace '^"|"$','') }
  $z = $null
  $metaPath = Join-Path (Split-Path $vbsArg -Parent) 'zw-launch.json'
  if ($vbsArg -and (Test-Path $metaPath)) { try { $z = (Get-Content -Raw $metaPath | ConvertFrom-Json).zcode } catch {} }
  if (-not $z -or -not (Test-Path $z)) { $z = '${q(zcodeFallback)}' }
  if (-not $z -or -not (Test-Path $z)) { Write-Output 'no-zcode'; exit }
  $rest = ($a -replace '^"[^"]*zw-launch\\.vbs"\\s*','') -replace '^\\S*zw-launch\\.vbs\\s*',''
  $parts = @($rest -split ' ' | Where-Object { $_ -ne '' })
  $s.TargetPath = $z
  $s.Arguments = ($parts -join ' ')
  $s.Save()
  Write-Output ('restored|' + $z)
} catch { Write-Output ('err|' + $_.Exception.Message) }`;
}

/** D33/D35: the uninstall-side of the shortcut contract. ZCode has no uninstall
 *  hook — but our serve survives the uninstall for a while (the host dies
 *  only at app quit), so the uninstall watch calls this BEFORE exiting:
 *  every wrapped entry goes back to a DIRECT ZCode.exe launch with our flags
 *  stripped. Best-effort; even when it never runs, the wrapper now lives in
 *  wrapperDir and stays launchable (built-in guards → plain ZCode). */
export async function restoreWrappedShortcuts(): Promise<string[]> {
  const restored: string[] = [];
  const zcode = await resolveZcodeExe();
  for (const lnk of collectLnkFiles(shortcutDirs())) {
    try {
      const { stdout } = await execFileP("powershell", ["-NoProfile", "-Command", buildRestoreShortcutScript(lnk, zcode)], {
        timeout: 15_000,
        windowsHide: true,
      });
      if (stdout.trim().startsWith("restored")) restored.push(lnk);
    } catch {
      /* best effort */
    }
  }
  if (restored.length) console.log(`serve: ${restored.length} shortcut(s) restored to plain ZCode launches`);
  return restored;
}

/** D38: PowerShell that COUNTS our wrapped entries across the shortcut dirs
 *  (one spawn instead of per-file). Pure builder — exported for the guard. */
export function buildCountWrappedScript(dirs: string[]): string {
  const list = dirs.map((d) => "'" + d.replace(/'/g, "''") + "'").join(", ");
  return `
$ErrorActionPreference = 'SilentlyContinue'
$ws = New-Object -ComObject WScript.Shell
$count = 0
$dirs = @(${list})
foreach ($d in $dirs) {
  if (-not (Test-Path $d)) { continue }
  $files = @(Get-ChildItem -Path $d -Filter '*.lnk' -File)
  foreach ($sub in @(Get-ChildItem -Path $d -Directory)) {
    $files += @(Get-ChildItem -Path $sub.FullName -Filter '*.lnk' -File)
  }
  foreach ($f in $files) {
    try {
      $s = $ws.CreateShortcut($f.FullName)
      if ([string]$s.TargetPath -match 'wscript\\.exe$' -and ([string]$s.Arguments) -match 'zw-launch\\.vbs') { $count++ }
    } catch {}
  }
}
Write-Output $count`;
}

/** How many scanned shortcuts still reference our wrapper. Any probe failure
 *  reports 1 (UNKNOWN) — the caller must keep the wrapper dir as the
 *  launch-safety net rather than delete on a blind guess. */
export async function wrappedShortcutsRemaining(): Promise<number> {
  try {
    const { stdout } = await execFileP("powershell", ["-NoProfile", "-Command", buildCountWrappedScript(shortcutDirs())], {
      timeout: 30_000,
      windowsHide: true,
    });
    const n = Number(stdout.trim());
    return Number.isFinite(n) && n >= 0 ? n : 1;
  } catch {
    return 1;
  }
}

/** D38: uninstall residue cleanup. Runs after the restore pass: when NOTHING
 *  references the wrapper anymore, the wrapperDir files are pure residue and
 *  go away; any remaining reference (or any uncertainty) keeps them — they
 *  are the launch-safety net. NEVER runs on darwin, where wrapperDir is the
 *  plugin-managed data dir (deleting it would take the user's data). */
export async function cleanupWrapperDirIfUnused(): Promise<boolean> {
  if (process.platform === "darwin") return false;
  if ((await wrappedShortcutsRemaining()) > 0) return false;
  try {
    fs.rmSync(wrapperDir(), { recursive: true, force: true });
    console.log("serve: wrapper dir removed (no shortcut references it anymore)");
    return true;
  } catch {
    return false;
  }
}

// --- platform dispatch --------------------------------------------------------

export async function ensureShortcutsHaveCdpFlag(port: number): Promise<ShortcutSyncResult> {
  if (process.platform === "darwin") return ensureMacLauncher(port);
  if (process.platform !== "win32") return ensureLinuxDesktopEntries(port);
  return ensureWindowsShortcuts(port);
}

// --- windows -------------------------------------------------------------------

/** The fallback launcher's file name (D30). It deliberately starts with
 *  "ZCode" so the NEXT ensure pass's name-scan recollects it and the
 *  target-probe recognizes it as already-wrapped — creation is one-shot and
 *  every later pass just fast-paths through it. */
export const FALLBACK_LNK_NAME = "ZCode Wallpaper.lnk";

/** Every .lnk under the given dirs, ONE subdirectory level included (desktop
 *  folders like "agent", start-menu groups). Absent/unreadable dirs
 *  contribute nothing. Shared by the wrap scan, the restore pass and the
 *  wrapper-reference count — three traversal policies that used to be three
 *  hand-rolled copies. */
function collectLnkFiles(dirs: string[]): string[] {
  const out: string[] = [];
  const collect = (dir: string) => {
    for (const f of fs.readdirSync(dir)) if (f.endsWith(".lnk")) out.push(path.join(dir, f));
  };
  for (const dir of dirs) {
    try {
      collect(dir);
      for (const sub of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!sub.isDirectory()) continue;
        try {
          collect(path.join(dir, sub.name));
        } catch {
          /* unreadable subdir */
        }
      }
    } catch {
      /* dir absent */
    }
  }
  return out;
}

/** Directories that hold ZCode launch shortcuts, in priority order. */
export function shortcutDirs(): string[] {
  const home = process.env.USERPROFILE ?? "";
  const appData = process.env.APPDATA ?? "";
  const pub = process.env.PUBLIC ?? "C:\\Users\\Public";
  return [
    // Desktop may be OneDrive-redirected; cover both physical locations.
    path.join(home, "Desktop"),
    ...(process.env.OneDrive ? [path.join(process.env.OneDrive, "Desktop")] : []),
    // The ALL-USERS desktop — installers commonly drop their shortcut here
    // (D30 Win10 report: the desktop .lnk "never got wrapped" because this
    // directory was never scanned; rewrites of admin-owned entries may still
    // fail without elevation, which the fallback launcher covers).
    path.join(pub, "Desktop"),
    path.join(appData, "Microsoft", "Windows", "Start Menu", "Programs"),
    path.join("C:", "ProgramData", "Microsoft", "Windows", "Start Menu", "Programs"),
    path.join(appData, "Microsoft", "Internet Explorer", "Quick Launch", "User Pinned", "TaskBar"),
  ];
}

/** Parses a per-lnk PowerShell outcome line ("updated|<zcode>",
 *  "ok|has-flag|<zcode>", "ok|not-zcode", "ok|zcode-missing|<zcode>",
 *  "err|<message>"). Exported for verify-shortcuts. */
export function parseLnkOutcome(out: string): { kind: string; zcode: string } {
  const seg = out.split("|");
  const kind = seg[0] === "ok" ? seg[1] ?? "" : seg[0];
  const rest = seg[0] === "ok" ? seg.slice(2) : seg.slice(1);
  return { kind: kind ?? "", zcode: rest.join("|") };
}

/** The standard-install candidate probe as an embeddable PowerShell fragment
 *  (assigns $<var>): ZCODE_WINDOWS_APP_INSTALL_DIR → Program Files →
 *  LOCALAPPDATA Programs. One source of truth for resolveZcodeExe and the
 *  per-lnk rewrite script — a candidate added in only one of them is exactly
 *  the D24-class drift that left renamed-shortcut machines unwrap-able. */
function psZcodeCandidateLines(v: "z" | "zcode"): string[] {
  return [
    "$cands = @()",
    "if ($env:ZCODE_WINDOWS_APP_INSTALL_DIR) { $cands += (Join-Path $env:ZCODE_WINDOWS_APP_INSTALL_DIR 'ZCode.exe') }",
    "$cands += 'C:\\Program Files\\ZCode\\ZCode.exe'",
    "$cands += (Join-Path $env:LOCALAPPDATA 'Programs\\ZCode\\ZCode.exe')",
    `foreach ($c in $cands) { if ($c -and (Test-Path $c)) { $${v} = $c; break } }`,
  ];
}

/** Finds a ZCode.exe without any shortcut to lean on: a running instance
 *  (any install location), then the standard install dirs, then the
 *  X:\ZCode\ZCode.exe root convention. Empty string when nothing resolves. */
async function resolveZcodeExe(): Promise<string> {
  const script = `
$z = $null
try { $z = (Get-CimInstance Win32_Process -Filter "Name='ZCode.exe'" | Select-Object -First 1).ExecutablePath } catch {}
if (-not $z -or -not (Test-Path $z)) {
${psZcodeCandidateLines("z").map((l) => "  " + l).join("\n")}
}
if (-not $z) { for ($d = 67; $d -le 90; $d++) { $p = ([char]$d + ':\\ZCode\\ZCode.exe'); if (Test-Path $p) { $z = $p; break } } }
if ($z -and (Test-Path $z)) { Write-Output $z }`;
  try {
    const { stdout } = await execFileP("powershell", ["-NoProfile", "-Command", script], { timeout: 20_000, windowsHide: true });
    return stdout.trim();
  } catch {
    return "";
  }
}

/** PowerShell that creates (or fast-path-skips) the fallback desktop
 *  launcher: wscript + our VBS, ZCode icon. Idempotent — an existing launcher
 *  with the exact wanted arguments is left untouched. */
export function buildCreateFallbackScript(vbsFile: string, zcode: string, lnkPath: string): string {
  const q = (s: string) => s.replace(/'/g, "''");
  return `
$ErrorActionPreference = 'Stop'
try {
  $ws = New-Object -ComObject WScript.Shell
  $s = $ws.CreateShortcut('${q(lnkPath)}')
  $want = '"' + '${q(vbsFile)}' + '"'
  if ((Test-Path '${q(lnkPath)}') -and ([string]$s.Arguments -eq $want)) { Write-Output 'skip'; exit }
  $s.TargetPath = 'wscript.exe'
  $s.Arguments = $want
  $s.IconLocation = '${q(zcode)}' + ',0'
  $s.WorkingDirectory = Split-Path '${q(zcode)}' -Parent
  $s.Save()
  Write-Output 'created'
} catch { Write-Output ('err|' + $_.Exception.Message) }`;
}

/** D30 fallback: when NO shortcut ended up wrapped (nothing found, or every
 *  attempt failed — e.g. an admin-owned Public Desktop entry), create a
 *  working launcher on the USER's own desktop. Returns the created (or
 *  already-correct) .lnk path, empty string on failure. */
async function createFallbackLauncher(launcher: { dir: string }, zcode: string): Promise<string> {
  const vbsFile = path.join(launcher.dir, "zw-launch.vbs");
  if (!fs.existsSync(vbsFile)) return "";
  const lnkPath = path.join(shortcutDirs()[0], FALLBACK_LNK_NAME);
  try {
    const { stdout } = await execFileP("powershell", ["-NoProfile", "-Command", buildCreateFallbackScript(vbsFile, zcode, lnkPath)], {
      timeout: 15_000,
      windowsHide: true,
    });
    const out = stdout.trim();
    if (out === "created") {
      console.log(`serve: no wrappable shortcut found — fallback launcher created (${lnkPath})`);
      return lnkPath;
    }
    if (out === "skip") return ""; // already correct — the next scan fast-paths it
  } catch {
    /* creation is best-effort */
  }
  return "";
}

async function ensureWindowsShortcuts(port: number): Promise<ShortcutSyncResult> {
  const result: ShortcutSyncResult = { updated: [], skipped: [], failed: [] };

  // Name-matched first (cheap), the rest resolved by target below; the flat
  // walk preserves traversal order within each bucket.
  const nameMatched: string[] = [];
  const others: string[] = [];
  for (const p of collectLnkFiles(shortcutDirs())) {
    if (/^zcode/i.test(path.basename(p))) nameMatched.push(p);
    else others.push(p);
  }

  // Discovery by TARGET, not just name (D24): name-prefix matching silently
  // skipped renamed or localized shortcuts — a "代码助手.lnk" pointing at
  // ZCode.exe was NEVER wrapped, leaving that machine without a debug port
  // on every launch ("installed but the panel never appears"). Resolve the
  // remaining .lnk files in one PowerShell pass and pick up anything that
  // targets ZCode.exe or an earlier wrapper generation.
  const targetMatched: string[] = [];
  for (let i = 0; i < others.length; i += 80) {
    const chunk = others.slice(i, i + 80);
    const probes = chunk
      .map((p) => {
        const esc = p.replace(/'/g, "''");
        return `try { $s = $ws.CreateShortcut('${esc}'); $t = [string]$s.TargetPath; if ($t -match 'ZCode\\.exe$' -or ($t -match 'wscript\\.exe$' -and ([string]$s.Arguments) -match 'zw-launch\\.vbs')) { $out += '${esc}' } } catch {}`;
      })
      .join("\n");
    const script = `
$ws = New-Object -ComObject WScript.Shell
$out = @()
${probes}
if ($out.Count) { $out -join [char]10 }`;
    try {
      const { stdout } = await execFileP("powershell", ["-NoProfile", "-Command", script], { timeout: 30_000, windowsHide: true });
      for (const line of stdout.split("\n")) {
        const t = line.trim();
        if (t) targetMatched.push(t);
      }
    } catch {
      /* discovery is best-effort — name-matched entries still process */
    }
  }

  const links = [...new Set([...nameMatched, ...targetMatched])];
  const launcher = launcherHome();

  // D30: nothing wrappable exists at all — a machine whose shortcuts were
  // deleted/renamed beyond recognition still deserves a working launcher.
  if (links.length === 0) {
    const zcode = await resolveZcodeExe();
    if (zcode) {
      writeEarlyLaunchVbs(port, zcode, launcher);
      const created = await createFallbackLauncher(launcher, zcode);
      if (created) result.updated.push(created);
    }
    return result;
  }

  // Early-launch wrapper (D18, hardened): the .lnk points at a generated
  // .vbs that starts the wallpaper serve hidden BEFORE ZCode — the renderer
  // page exists at ~1s while plugin hosts spawn ~10s later. The wrapper can
  // NEVER block a launch: the serve only runs when node AND the plugin both
  // exist, errors are swallowed, and the ZCode line runs unconditionally.
  // Node/cli paths are baked per machine and re-baked by every plugin
  // session (writeEarlyLaunchVbs below), so an nvm move degrades to "no
  // early serve" until the next session — never to "ZCode won't start".
  const vbsFile = path.join(launcher.dir, "zw-launch.vbs");
  const metaFile = path.join(launcher.dir, "zw-launch.json");
  let zcodeKnown = "";
  // D30: how many entries ended up a WORKING wrapped launcher this pass
  // (rewritten now, or already carrying the wrapper). The fallback creation
  // below only fires when this stays zero.
  let wrappedCount = 0;

  const antiOcclusion = ANTI_OCCLUSION_FLAGS;
  for (const lnk of links) {
    const script = `
$ErrorActionPreference = 'Stop'
try {
  $ws = New-Object -ComObject WScript.Shell
  $s = $ws.CreateShortcut('${lnk.replace(/'/g, "''")}')
  $vbs = '${vbsFile.replace(/'/g, "''")}'
  $meta = Get-Content -Raw '${metaFile.replace(/'/g, "''")}' -ErrorAction SilentlyContinue | ConvertFrom-Json
  $zcode = $null
  if ($s.TargetPath -match 'ZCode\\.exe$') { $zcode = $s.TargetPath }
  elseif ($s.TargetPath -match 'wscript\\.exe$' -and ([string]$s.Arguments) -match 'zw-launch\\.vbs') {
    # Already wrapped by this or an earlier install generation: recover the
    # ZCode exe from the wrapper's sibling meta json (ours first, then any
    # generation the .lnk itself names).
    if ($meta) { $zcode = $meta.zcode }
    if (-not $zcode) {
      $vbsArg = ([regex]::Match([string]$s.Arguments, '"([^"]+zw-launch\\.vbs)"')).Groups[1].Value
      if (-not $vbsArg) { $vbsArg = (([string]$s.Arguments -split ' ')[0] -replace '^"|"$','') }
      if ($vbsArg -and (Test-Path $vbsArg)) {
        $metaPath = Join-Path (Split-Path $vbsArg -Parent) 'zw-launch.json'
        if (Test-Path $metaPath) { try { $zcode = (Get-Content -Raw $metaPath | ConvertFrom-Json).zcode } catch {} }
      }
    }
  }
  # Last resort: a shortcut copied from ANOTHER machine (synced Desktop,
  # copied .zcode dir) points at a wrapper path that does not exist here and
  # its meta names a foreign ZCode.exe — the original target is unrecoverable
  # from the .lnk. Probe this machine's install locations instead so the sync
  # can rewrite the entry into a locally valid one instead of skipping forever.
  if (-not $zcode -or -not (Test-Path $zcode)) {
${psZcodeCandidateLines("zcode").map((l) => "  " + l).join("\n")}
  }
  if (-not $zcode) { Write-Output 'ok|not-zcode'; exit }
  if (-not (Test-Path $zcode)) { Write-Output ('ok|zcode-missing|' + $zcode); exit }
  $anti = @('${antiOcclusion.join("', '")}')
  # rebuild zcode args: strip any wrapper reference + managed flags, append canonical
  # (regex separators are DOUBLED in the TS template so PowerShell receives real
  #  escapes — single backslashes are eaten by JS string unescaping and the
  #  unquoted-arg form never matched; same disease as the v10 probe bug where
  #  the emitted path degenerated to "distcli.js")
  $argStr = ([string]$s.Arguments) -replace '^"[^"]*zw-launch\\.vbs"\\s*','' -replace '^\\S*zw-launch\\.vbs\\s*',''
  $parts = @($argStr -split ' ' | Where-Object { $_ -ne '' -and $_ -notlike '--remote-debugging-port=*' -and $anti -notcontains $_ })
  $canonical = @('--remote-debugging-port=${port}') + $anti
  $zargs = ($parts + $canonical) -join ' '
  $newArgs = '"' + $vbs + '" ' + $zargs
  # Fast path: already wrapped exactly as we would wrap it (the .vbs content
  # itself is refreshed from TypeScript below, no marker juggling needed).
  if ($s.TargetPath -eq 'wscript.exe' -and ([string]$s.Arguments) -eq $newArgs -and (Test-Path $vbs)) {
    Write-Output ('ok|has-flag|' + $zcode); exit
  }
  if (-not $s.IconLocation -or $s.IconLocation -eq ',0' -or $s.IconLocation -like '*zw-launch*') { $s.IconLocation = $zcode + ',0' }
  $s.WorkingDirectory = Split-Path $zcode -Parent
  $s.TargetPath = 'wscript.exe'
  $s.Arguments = $newArgs
  $s.Save()
  Write-Output ('updated|' + $zcode)
} catch { Write-Output ('err|' + $_.Exception.Message) }`;
    try {
      const { stdout } = await execFileP("powershell", ["-NoProfile", "-Command", script], { timeout: 15_000, windowsHide: true });
      const { kind, zcode } = parseLnkOutcome(stdout.trim());
      if (zcode && !zcodeKnown) zcodeKnown = zcode;
      if (kind === "updated" || kind === "has-flag") {
        // has-flag counts as wrapped: the entry already is a working launcher.
        wrappedCount++;
        if (kind === "updated") result.updated.push(lnk);
        else result.skipped.push(lnk);
      } else if (kind === "err") {
        result.failed.push({ path: lnk, reason: zcode });
      } else {
        result.skipped.push(lnk);
      }
    } catch (err) {
      result.failed.push({ path: lnk, reason: (err as Error).message });
    }
  }

  // Refresh the wrapper on EVERY pass (not only when a shortcut changed):
  // its baked node/cli paths must track nvm moves and plugin updates. The
  // vbs text embeds all four inputs (node, cli, zcode, port), so a content
  // compare against the file on disk is the complete staleness check.
  if (zcodeKnown) writeEarlyLaunchVbs(port, zcodeKnown, launcher);

  // D30 fallback: every pass must end with at least one working launcher —
  // when none did (admin-owned Public Desktop entries that can't be
  // rewritten without elevation, resolution failures), put one on the user's
  // OWN desktop, which is always writable.
  if (wrappedCount === 0) {
    const zcode = zcodeKnown || (await resolveZcodeExe());
    if (zcode) {
      writeEarlyLaunchVbs(port, zcode, launcher);
      const created = await createFallbackLauncher(launcher, zcode);
      if (created) result.updated.push(created);
    }
  }
  return result;
}

/** Writes the early-launch zw-launch.vbs (+ meta json with the ZCode exe for
 *  shortcut recovery). Hardened per D18: the serve step is guarded by BOTH
 *  node and plugin existence, every error is swallowed, and the ZCode launch
 *  line is unconditional — this file must never be able to stop ZCode from
 *  starting. Idempotent by content comparison. Exported for
 *  verify-ports.mjs: the generated wrapper is execution-critical (0.3.1
 *  lesson), so the guard runs the REAL generator against a scratch dir. */
export function writeEarlyLaunchVbs(port: number, zcode: string, launcher: { dir: string; root: string }): void {
  const anti = ANTI_OCCLUSION_FLAGS;
  const cli = path.join(launcher.root, "dist", "cli.js");
  const node = process.execPath;
  if (!fs.existsSync(cli) || !fs.existsSync(node)) return;
  // v6 observability: the serve now runs through a generated zw-serve.cmd
  // whose plain cmd quoting appends stdout+stderr to the shared serve log —
  // the same file every serve form's ring buffer tees into (server.ts). The
  // old sh.Run spawn discarded all output, so a serve failing at boot left
  // zero evidence (2026-10-28: two boots, no attribution possible).
  const DQ = String.fromCharCode(34);
  const logFile = path.join(launcher.dir, "zw-serve.log");
  const cmdFile = path.join(launcher.dir, "zw-serve.cmd");
  // D29 boot handshake: the serve writes zw-ports.txt after picking the
  // session ports; the wrapper deletes it before spawning (so "exists" means
  // "written THIS boot"), polls for it, and launches ZCode with the handshake
  // CDP port. Missing/unparsable → the baked literal below, never a block.
  const portsFile = path.join(launcher.dir, "zw-ports.txt");
  // D36: the plugin dir (ver\dist\cli.js -> up three levels) is where the v9
  // probe searches for the NEWEST install when the baked path went stale.
  const cliPluginDir = path.dirname(path.dirname(path.dirname(cli)));
  const serveBat = [
    "@echo off",
    `"${node}" %1 serve --early --port ${port} --api-port ${port + 1} --pick-ports >> "${logFile}" 2>&1`,
    "",
  ].join("\r\n");
  // FileExists takes a plain quoted literal — NOT the doubled sh.Run
  // command-line escaping (cscript compile-checks this).
  const lines = [
    String.fromCharCode(39) + " zcode-wallpaper early launch zw-wrapper-v10 (generated by the plugin)",
    String.fromCharCode(39) + " Starts the wallpaper serve hidden BEFORE ZCode so the renderer page",
    String.fromCharCode(39) + " is injected the moment it exists (plugin hosts spawn ~10s later).",
    String.fromCharCode(39) + " D18 HARD RULE: this wrapper must never block ZCode from starting -",
    String.fromCharCode(39) + " the serve only runs when node AND the plugin both exist, and the",
    String.fromCharCode(39) + " ZCode launch below runs unconditionally. If the baked ZCode path",
    String.fromCharCode(39) + " went stale (app moved/reinstalled elsewhere), the standard install",
    String.fromCharCode(39) + " locations are probed before giving up with an explicit message.",
    String.fromCharCode(39) + " v6: every step leaves a line in zw-serve.log (rotated at 256 KB);",
    String.fromCharCode(39) + " the serve itself runs via zw-serve.cmd so its output is captured.",
    String.fromCharCode(39) + " v7: 25s after launch the serve is health-checked once more and",
    String.fromCharCode(39) + " re-armed if it died (transient crash, host never spawned).",
    String.fromCharCode(39) + " v8: port-pool float (D29) - the serve picks the session ports from",
    String.fromCharCode(39) + " the 28256-28275 pool and writes zw-ports.txt; this wrapper deletes",
    String.fromCharCode(39) + " that file before spawning, polls ~4s for the fresh one and launches",
    String.fromCharCode(39) + " ZCode with the handshake CDP port (fallback: the baked literal).",
    String.fromCharCode(39) + " v9: if the baked cli.js path is stale (plugin update/reinstall),",
    String.fromCharCode(39) + " the wrapper probes the plugin cache for the NEWEST dist/cli.js and",
    String.fromCharCode(39) + " passes it to zw-serve.cmd as %1 - the very next launch after a",
    String.fromCharCode(39) + " reinstall is fully served again, no plugin session needed first.",
    "On Error Resume Next",
    "Set sh = CreateObject(\"WScript.Shell\")",
    "Set fso = CreateObject(\"Scripting.FileSystemObject\")",
    "logf = " + DQ + logFile + DQ,
    "If fso.FileExists(logf) Then",
    "  If fso.GetFile(logf).Size > 262144 Then",
    "    fso.DeleteFile logf & \".old\", True",
    "    fso.MoveFile logf, logf & \".old\"",
    "  End If",
    "End If",
    "Sub ZLog(m)",
    "  On Error Resume Next",
    "  Set lf = fso.OpenTextFile(logf, 8, True)",
    "  lf.WriteLine Year(Now) & \"-\" & Right(\"0\" & Month(Now), 2) & \"-\" & Right(\"0\" & Day(Now), 2) & \" \" & Right(\"0\" & Hour(Now), 2) & \":\" & Right(\"0\" & Minute(Now), 2) & \":\" & Right(\"0\" & Second(Now), 2) & \" vbs: \" & m",
    "  lf.Close",
    "End Sub",
    "ZLog \"wrapper v10 boot\"",
    "pf = " + DQ + portsFile + DQ,
    "fso.DeleteFile pf, True",
    "cliUse = " + DQ + cli + DQ,
    "If Not fso.FileExists(cliUse) Then",
    "  pd = " + DQ + cliPluginDir + DQ,
    "  If fso.FolderExists(pd) Then",
    "    newest = \"\"",
    "    Set pfold = fso.GetFolder(pd)",
    "    For Each v In pfold.SubFolders",
    // NOTE: this is a JS string feeding VBS — the separators MUST be doubled
    // here or JS unescaping eats them and the probe matches nothing (the
    // v10 bug biome's useless-escape check surfaced: emitted was
    // "distcli.js", self-consistently asserted by an equally degenerate
    // guard string, so both sides were wrong together).
    "      c = v.Path & \"\\dist\\cli.js\"",
    "      If fso.FileExists(c) Then",
    "        If newest = \"\" Then",
    "          newest = c",
    "        ElseIf fso.GetFile(c).DateLastModified > fso.GetFile(newest).DateLastModified Then",
    "          newest = c",
    "        End If",
    "      End If",
    "    Next",
    "    If newest <> \"\" Then",
    "      cliUse = newest",
    "      ZLog \"cli probed: \" & cliUse",
    "    End If",
    "  End If",
    "End If",
    "runline = " + DQ + cmdFile + DQ + " & \" \" & \"\"\"\" & cliUse & \"\"\"\"",
    "spawned = 0",
    "If fso.FileExists(" + DQ + node + DQ + ") And fso.FileExists(cliUse) Then",
    "  spawned = 1",
    "  ZLog \"spawning serve via zw-serve.cmd\"",
    "  sh.Run runline, 0, False",
    "Else",
    "  ZLog \"serve skipped: node or cli missing\"",
    "End If",
    "cdpUse = " + DQ + String(port) + DQ,
    "If spawned = 1 Then",
    "  For t = 1 To 20",
    "    If fso.FileExists(pf) Then Exit For",
    "    WScript.Sleep 200",
    "  Next",
    "  If fso.FileExists(pf) Then",
    "    Set ts = fso.OpenTextFile(pf, 1, False)",
    "    hs = ts.ReadAll",
    "    ts.Close",
    "    ph = InStr(hs, \"cdp=\")",
    "    If ph > 0 Then",
    "      v = \"\"",
    "      For i = ph + 4 To Len(hs)",
    "        c2 = Mid(hs, i, 1)",
    "        If c2 >= \"0\" And c2 <= \"9\" Then",
    "          v = v & c2",
    "        ElseIf v <> \"\" Then",
    "          Exit For",
    "        End If",
    "      Next",
    "      If v <> \"\" Then cdpUse = v",
    "    End If",
    "  End If",
    "  ZLog \"session cdp port: \" & cdpUse",
    "End If",
    "orig = " + DQ + zcode + DQ,
    "zc = orig",
    "If Not fso.FileExists(zc) Then",
    "  zc = " + DQ + DQ,
    "  p = sh.ExpandEnvironmentStrings(\"%ZCODE_WINDOWS_APP_INSTALL_DIR%\") & \"\\ZCode.exe\"",
    "  If fso.FileExists(p) Then zc = p",
    "  p = \"C:\\Program Files\\ZCode\\ZCode.exe\"",
    "  If zc = \"\" And fso.FileExists(p) Then zc = p",
    "  p = sh.ExpandEnvironmentStrings(\"%LOCALAPPDATA%\") & \"\\Programs\\ZCode\\ZCode.exe\"",
    "  If zc = \"\" And fso.FileExists(p) Then zc = p",
    // any install location: a running ZCode instance knows its own path
    "  If zc = \"\" Then",
    "    Set wmi = GetObject(\"winmgmts:\\\\.\\root\\cimv2\")",
    "    For Each pr In wmi.ExecQuery(\"Select ExecutablePath From Win32_Process Where Name = 'ZCode.exe'\")",
    "      If zc = \"\" And Len(pr.ExecutablePath) > 0 Then zc = pr.ExecutablePath",
    "    Next",
    "  End If",
    // any install location: a shortcut that still points at ZCode.exe (a
    // moved install's setup drops fresh ones before the plugin ever runs)
    "  If zc = \"\" Then",
    "    sfa = Array(sh.SpecialFolders(\"Desktop\"), sh.SpecialFolders(\"AllUsersDesktop\"), sh.SpecialFolders(\"Programs\"), sh.SpecialFolders(\"AllUsersPrograms\"))",
    "    For Each sd In sfa",
    "      If zc = \"\" And Len(sd) > 0 Then",
    "        For Each f In fso.GetFolder(sd).Files",
    "          If LCase(fso.GetExtensionName(f.Name)) = \"lnk\" Then",
    "            tp = sh.CreateShortcut(f.Path).TargetPath",
    "            If LCase(Right(tp, 9)) = \"zcode.exe\" And fso.FileExists(tp) Then zc = tp",
    "          End If",
    "        Next",
    "        For Each sf2 In fso.GetFolder(sd).SubFolders",
    "          For Each f In sf2.Files",
    "            If zc = \"\" And LCase(fso.GetExtensionName(f.Name)) = \"lnk\" Then",
    "              tp = sh.CreateShortcut(f.Path).TargetPath",
    "              If LCase(Right(tp, 9)) = \"zcode.exe\" And fso.FileExists(tp) Then zc = tp",
    "            End If",
    "          Next",
    "        Next",
    "      End If",
    "    Next",
    "  End If",
    // last ditch: root-level custom installs like D:\ZCode
    "  For d = 67 To 90",
    "    p = Chr(d) & \":\\ZCode\\ZCode.exe\"",
    "    If zc = \"\" And fso.FileExists(p) Then zc = p",
    "  Next",
    "End If",
    "fl = \"--remote-debugging-port=\" & cdpUse & \" " + anti.join(" ") + "\"",
    "If zc <> \"\" Then",
    "  ZLog \"launching zcode: \" & zc",
    "  sh.Run Chr(34) & zc & Chr(34) & \" \" & fl, 1, False",
    "Else",
    "  ZLog \"zcode not found - showing fallback dialog\"",
    "  MsgBox " + DQ + msgBoxText(zcode) + DQ + ", 48, \"zcode-wallpaper\"",
    "End If",
    // Second chance (D24): if the early serve died at boot and the plugin
    // host is late or never spawned (host races), re-arm it once ~25s in.
    // The host's own 10s retry loop is the wrapper-independent half of this
    // insurance — together every single-start failure has a second path.
    "WScript.Sleep 25000",
    "ok2 = 0",
    "Set hx = CreateObject(\"MSXML2.ServerXMLHTTP.6.0\")",
    "hx.setTimeouts 2000, 2000, 2000, 2000",
    "hx.Open \"GET\", " + DQ + `http://127.0.0.1:${port + 1}/api/health` + DQ + ", False",
    "hx.Send \"\"",
    "If hx.Status = 200 Then ok2 = 1",
    "If ok2 = 0 Then",
    "  ZLog \"second chance: serve not healthy after 25s - respawning\"",
    "  If fso.FileExists(" + DQ + node + DQ + ") And fso.FileExists(cliUse) Then",
    "    sh.Run runline, 0, False",
    "  End If",
    "Else",
    "  ZLog \"second chance: serve healthy\"",
    "End If",
  ];  const crlf = String.fromCharCode(13, 10);
  const want = lines.join(crlf) + crlf;
  const vbsFile = path.join(launcher.dir, "zw-launch.vbs");
  try {
    const metaPath = path.join(launcher.dir, "zw-launch.json");
    const prev = fs.existsSync(metaPath) ? (JSON.parse(fs.readFileSync(metaPath, "utf8")) as Record<string, unknown>) : {};
    const sameVbs = fs.existsSync(vbsFile) && fs.readFileSync(vbsFile, "utf8") === want;
    const meta = { ...prev, zcode, node, cli, port };
    if (!sameVbs) {
      fs.writeFileSync(vbsFile, want, { encoding: "utf8" });
      fs.writeFileSync(cmdFile, serveBat, { encoding: "utf8" });
      console.log(`serve: early-launch wrapper refreshed (node=${node})`);
    } else if (!fs.existsSync(cmdFile)) {
      fs.writeFileSync(cmdFile, serveBat, { encoding: "utf8" });
    }
    if (JSON.stringify(prev) !== JSON.stringify(meta)) fs.writeFileSync(metaPath, JSON.stringify(meta, null, 1));
  } catch {
    /* unwritable location - shortcuts fall back to plain flag mode */
  }
}

/** ASCII-only fallback dialog text — wscript reads non-BOM files as the ANSI
 *  codepage, so no non-ASCII may appear anywhere in the wrapper. */
function msgBoxText(staleZcode: string): string {
  return (
    `ZCode.exe not found (was: ${staleZcode}). ` +
    "Start ZCode once from its install folder - the plugin will repair this shortcut automatically."
  );
}

// --- macOS -----------------------------------------------------------------------

const MAC_ZCODE_CANDIDATES = ["/Applications/ZCode.app", path.join(os.homedir(), "Applications", "ZCode.app")];

/**
 * Generates "ZCode Wallpaper.app" in ~/Applications — the macOS equivalent of
 * the Windows shortcut wrapper. macOS has no supported way to inject launch
 * args into Dock/Spotlight launches, so while the wallpaper plugin is enabled
 * the user launches ZCode through this app. Idempotent; rewritten whenever
 * the node/cli paths change.
 */
async function ensureMacLauncher(port: number): Promise<ShortcutSyncResult> {
  const result: ShortcutSyncResult = { updated: [], skipped: [], failed: [] };
  const zcodeApp = MAC_ZCODE_CANDIDATES.find((p) => fs.existsSync(p));
  if (!zcodeApp) {
    result.skipped.push("ZCode.app not found");
    return result;
  }
  const { dir, root } = launcherHome();
  const cli = path.join(root, "dist", "cli.js");
  if (!fs.existsSync(cli)) {
    result.skipped.push("plugin install not found");
    return result;
  }
  const appName = "ZCode Wallpaper.app";
  const appDir = path.join(os.homedir(), "Applications", appName);
  const scriptPath = path.join(appDir, "Contents", "MacOS", "zw-launch");
  const plistPath = path.join(appDir, "Contents", "Info.plist");
  const want = buildEarlyLaunchCommand(process.execPath, cli, port, zcodeApp, path.join(dir, "early.log"));
  try {
    const same =
      fs.existsSync(scriptPath) && fs.existsSync(plistPath) && fs.readFileSync(scriptPath, "utf8") === want;
    if (same) {
      result.skipped.push(appDir);
    } else {
      fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
      fs.writeFileSync(scriptPath, want);
      fs.chmodSync(scriptPath, 0o755);
      fs.writeFileSync(plistPath, buildAppBundlePlist("ZCode Wallpaper", "com.zcode-wallpaper.early"));
      result.updated.push(appDir);
    }
  } catch (err) {
    result.failed.push({ path: appDir, reason: (err as Error).message });
  }
  return result;
}

// --- linux -----------------------------------------------------------------------

/**
 * Rewrites user-scope .desktop entries that launch ZCode to a wrapper script
 * that starts the serve first. System entries under /usr/share need root and
 * are left alone; a user who installed system-wide can copy one into
 * ~/.local/share/applications to opt in. Idempotent via the marker comment.
 */
async function ensureLinuxDesktopEntries(port: number): Promise<ShortcutSyncResult> {
  const result: ShortcutSyncResult = { updated: [], skipped: [], failed: [] };
  const base = path.join(os.homedir(), ".local", "share", "applications");
  const dirs = [base, path.join(base, "ZCode")];
  const entries: string[] = [];
  for (const d of dirs) {
    try {
      entries.push(...fs.readdirSync(d).filter((f) => f.endsWith(".desktop")).map((f) => path.join(d, f)));
    } catch {
      /* dir absent */
    }
  }
  if (entries.length === 0) return result;

  const { dir, root } = launcherHome();
  const cli = path.join(root, "dist", "cli.js");
  if (!fs.existsSync(cli)) {
    result.skipped.push("plugin install not found");
    return result;
  }
  const wrapper = path.join(dir, "zw-launch.sh");
  const logFile = path.join(dir, "early.log");

  for (const entry of entries) {
    try {
      const content = fs.readFileSync(entry, "utf8");
      const currentExec = content.match(/^Exec=(.*)$/m)?.[1] ?? "";
      if (!desktopEntryIsZcode(currentExec) && !desktopEntryIsWrapped(currentExec, wrapper)) {
        result.skipped.push(entry);
        continue;
      }
      const r = rewriteDesktopEntry(content, wrapper);
      if (!r) {
        result.skipped.push(entry);
        continue;
      }
      // refresh the wrapper every pass — paths may have changed across
      // reinstalls, and it is cheap to rewrite one small script
      fs.writeFileSync(wrapper, buildEarlyLaunchSh(process.execPath, cli, port, r.original, logFile));
      fs.chmodSync(wrapper, 0o755);
      if (r.next !== content) {
        fs.writeFileSync(entry, r.next);
        result.updated.push(entry);
      } else {
        result.skipped.push(entry);
      }
    } catch (err) {
      result.failed.push({ path: entry, reason: (err as Error).message });
    }
  }
  return result;
}

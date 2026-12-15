#!/usr/bin/env node
/**
 * J.A.R.V.I.S Local Desktop Agent (Cross-Platform: Windows / macOS / Linux)
 *
 * Connects outbound via secure WebSocket to your Cloud/Local Jarvis backend.
 * Runs only whitelisted operations with strict directory confinement and local audit logs.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import WebSocket from "ws";

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function parseCliArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq !== -1) {
        out[a.slice(2, eq)] = a.slice(eq + 1);
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
        out[a.slice(2)] = argv[++i];
      } else {
        out[a.slice(2)] = "true";
      }
    }
  }
  return out;
}

const args = parseCliArgs(process.argv.slice(2));
const CLOUD_URL = (args.url || process.env.JARVIS_CLOUD_URL || "ws://127.0.0.1:3000/ws/agent").trim();
const AGENT_TOKEN = (args.token || process.env.JARVIS_AGENT_TOKEN || "").trim();
const DEVICE_NAME = (args.name || process.env.JARVIS_DEVICE_NAME || os.hostname() || "My-PC").trim();
const AGENT_ID = crypto.createHash("sha256").update(`${os.hostname()}-${os.userInfo().username}`).digest("hex").slice(0, 12);

if (!AGENT_TOKEN) {
  console.error("Error: Missing token. Pass --token <TOKEN> or set JARVIS_AGENT_TOKEN.");
  process.exit(1);
}

const HOME = os.homedir();
const ALLOWED_ROOTS = {
  documents: path.resolve(HOME, "Documents"),
  desktop: path.resolve(HOME, "Desktop"),
  downloads: path.resolve(HOME, "Downloads"),
};

// Optional custom user whitelist overrides in desktop-agent/whitelist.json
let customWhitelist = { extraRoots: [], extraApps: {}, extraShellCommands: [] };
const whitelistFile = path.join(__dirname, "whitelist.json");
if (fs.existsSync(whitelistFile)) {
  try {
    const parsed = JSON.parse(fs.readFileSync(whitelistFile, "utf-8"));
    customWhitelist = {
      extraRoots: Array.isArray(parsed.extraRoots) ? parsed.extraRoots.map((r) => path.resolve(String(r))) : [],
      extraApps: parsed.extraApps && typeof parsed.extraApps === "object" ? parsed.extraApps : {},
      extraShellCommands: Array.isArray(parsed.extraShellCommands) ? parsed.extraShellCommands.map(String) : [],
    };
  } catch (err) {
    console.warn("Warning: Could not parse whitelist.json:", err.message);
  }
}

const AUDIT_FILE = path.join(__dirname, "agent-audit.log");
function appendLocalAudit(action, status, detail) {
  const line = `[${new Date().toISOString()}] [${action}] [${status}] ${String(detail || "").slice(0, 200)}\n`;
  try {
    fs.appendFileSync(AUDIT_FILE, line, "utf-8");
  } catch {
    // ignore log write failure
  }
}

function getSearchableRoots(folder = "documents") {
  const key = String(folder || "documents").toLowerCase();
  const base = ALLOWED_ROOTS[key] || ALLOWED_ROOTS.documents;
  return [base, ...customWhitelist.extraRoots];
}

const BLOCKED_LOCAL_FINANCIAL_REGEX =
  /\b(hbl|habib bank|meezan|ubl|mcb|alfalah|allied bank|askari|faysal bank|standard chartered|sadapay|nayapay|easypaisa|jazzcash|raast|paypal|venmo|zelle|cashapp|revolut|wise|monzo|chase|bank of america|wells fargo|citibank|hsbc|barclays|amex|payoneer|coinbase|binance|kraken|bybit|okx|metamask|trust wallet|ledger|trezor|robinhood|etrade|fidelity|schwab|ibkr|1password|bitwarden|lastpass|dashlane|keepass|google authenticator|authy|netbanking|online banking|mobile banking|bank app|crypto wallet)\b/i;

const BLOCKED_SENSITIVE_FILENAMES =
  /(\.env|\.ssh|\.aws|\.gnupg|id_rsa|id_ed25519|keychain|login data|cookies\.sqlite|wallet\.dat|seed[-_ ]?phrase)/i;

function assertSafeLocalPayload(action, payload) {
  const serialized = JSON.stringify(payload || {});
  if (BLOCKED_LOCAL_FINANCIAL_REGEX.test(serialized)) {
    throw new Error(`Security policy on ${DEVICE_NAME} blocks financial, banking, or credential-vault operations (${action}).`);
  }
  if (BLOCKED_SENSITIVE_FILENAMES.test(serialized)) {
    throw new Error(`Security policy on ${DEVICE_NAME} blocks accessing sensitive key/credential files.`);
  }
}

function resolveConfinedPath(rawPath, defaultFolder = "documents") {
  const clean = String(rawPath || "").trim();
  if (!clean) throw new Error("Empty file path");
  if (BLOCKED_SENSITIVE_FILENAMES.test(clean)) {
    throw new Error("Access denied: sensitive credential/key files are blocked.");
  }

  const folderKey = String(defaultFolder || "documents").toLowerCase();
  const baseDir = ALLOWED_ROOTS[folderKey] || ALLOWED_ROOTS.documents;
  const resolved = path.isAbsolute(clean) ? path.resolve(clean) : path.resolve(baseDir, clean);

  const validRoots = [...Object.values(ALLOWED_ROOTS), ...customWhitelist.extraRoots].map((r) => path.resolve(r));
  const inside = validRoots.some((root) => resolved === root || resolved.startsWith(root + path.sep));
  if (!inside) {
    throw new Error(`Access denied: '${clean}' is outside allowed user folders (Documents, Desktop, Downloads).`);
  }
  return resolved;
}

const PLATFORM = os.platform();

const APP_MAP = {
  win32: {
    chrome: { bin: "cmd.exe", args: ["/c", "start", "", "chrome"], proc: "chrome.exe" },
    edge: { bin: "cmd.exe", args: ["/c", "start", "", "msedge"], proc: "msedge.exe" },
    notepad: { bin: "notepad.exe", args: [], proc: "notepad.exe" },
    calculator: { bin: "calc.exe", args: [], proc: "CalculatorApp.exe" },
    calc: { bin: "calc.exe", args: [], proc: "CalculatorApp.exe" },
    explorer: { bin: "explorer.exe", args: [], proc: "explorer.exe" },
    vscode: { bin: "cmd.exe", args: ["/c", "code"], proc: "Code.exe" },
    code: { bin: "cmd.exe", args: ["/c", "code"], proc: "Code.exe" },
    excel: { bin: "cmd.exe", args: ["/c", "start", "", "excel"], proc: "EXCEL.EXE" },
    word: { bin: "cmd.exe", args: ["/c", "start", "", "winword"], proc: "WINWORD.EXE" },
    terminal: { bin: "cmd.exe", args: ["/c", "start", "", "wt"], proc: "WindowsTerminal.exe" },
    spotify: { bin: "cmd.exe", args: ["/c", "start", "", "spotify:"], proc: "Spotify.exe" },
    whatsapp: { bin: "cmd.exe", args: ["/c", "start", "", "whatsapp:"], proc: "WhatsApp.exe" },
    vlc: { bin: "cmd.exe", args: ["/c", "start", "", "vlc"], proc: "vlc.exe" },
  },
  darwin: {
    chrome: { bin: "open", args: ["-a", "Google Chrome"], proc: "Google Chrome" },
    safari: { bin: "open", args: ["-a", "Safari"], proc: "Safari" },
    finder: { bin: "open", args: ["-a", "Finder"], proc: "Finder" },
    notes: { bin: "open", args: ["-a", "Notes"], proc: "Notes" },
    calculator: { bin: "open", args: ["-a", "Calculator"], proc: "Calculator" },
    vscode: { bin: "open", args: ["-a", "Visual Studio Code"], proc: "Code" },
    code: { bin: "open", args: ["-a", "Visual Studio Code"], proc: "Code" },
    excel: { bin: "open", args: ["-a", "Microsoft Excel"], proc: "Microsoft Excel" },
    word: { bin: "open", args: ["-a", "Microsoft Word"], proc: "Microsoft Word" },
    terminal: { bin: "open", args: ["-a", "Terminal"], proc: "Terminal" },
    spotify: { bin: "open", args: ["-a", "Spotify"], proc: "Spotify" },
    whatsapp: { bin: "open", args: ["-a", "WhatsApp"], proc: "WhatsApp" },
  },
  linux: {
    chrome: { bin: "google-chrome", args: [], proc: "chrome" },
    firefox: { bin: "firefox", args: [], proc: "firefox" },
    vscode: { bin: "code", args: [], proc: "code" },
    code: { bin: "code", args: [], proc: "code" },
    terminal: { bin: "x-terminal-emulator", args: [], proc: "gnome-terminal" },
    explorer: { bin: "xdg-open", args: [ALLOWED_ROOTS.documents], proc: "nautilus" },
    calculator: { bin: "gnome-calculator", args: [], proc: "gnome-calculator" },
    vlc: { bin: "vlc", args: [], proc: "vlc" },
  },
};

function tokenizeCommand(cmdStr) {
  const tokens = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(cmdStr)) !== null) {
    tokens.push(m[1] ?? m[2] ?? m[3]);
  }
  return tokens;
}

const SAFE_SHELL_BINS = new Set([
  "whoami", "hostname", "date", "uptime", "pwd", "ls", "dir",
  "ipconfig", "ifconfig", "ping", "systeminfo", "df", "tasklist", "ps",
  "git", "node", "npm", "python", "python3",
]);

function validateWhitelistedShell(commandStr) {
  const raw = String(commandStr || "").trim();
  if (!raw) throw new Error("Empty shell command");
  if (/[;&|`$><\r\n]/.test(raw)) {
    throw new Error("Shell chaining or redirection characters are blocked for safety.");
  }
  const parts = tokenizeCommand(raw);
  if (!parts.length) throw new Error("Empty command");
  const bin = path.basename(parts[0]).toLowerCase().replace(/\.exe$/, "");
  const args = parts.slice(1);

  const inCustom = customWhitelist.extraShellCommands.includes(bin);
  if (!SAFE_SHELL_BINS.has(bin) && !inCustom) {
    throw new Error(`Command '${bin}' is not on the desktop whitelist.`);
  }

  if (bin === "git") {
    const sub = (args[0] || "").toLowerCase();
    if (!["status", "log", "branch", "diff", "remote", "--version"].includes(sub)) {
      throw new Error(`Only read-only git subcommands (status, log, branch, diff) are whitelisted.`);
    }
  }
  if ((bin === "node" || bin === "python" || bin === "python3") && args[0] !== "--version" && args[0] !== "-v") {
    throw new Error(`Only '${bin} --version' is permitted without custom whitelist entry.`);
  }

  return { bin: parts[0], args };
}

function searchFilesSync(dir, query, results, depth = 0) {
  if (depth > 3 || results.length >= 25 || !fs.existsSync(dir)) return;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    if (results.length >= 25) break;
    if (ent.name.startsWith(".")) continue;
    const full = path.join(dir, ent.name);
    if (ent.name.toLowerCase().includes(query)) {
      let size = 0;
      try {
        if (ent.isFile()) size = fs.statSync(full).size;
      } catch {
        // ignore
      }
      results.push({ name: ent.name, path: full, isDir: ent.isDirectory(), size });
    }
    if (ent.isDirectory()) {
      searchFilesSync(full, query, results, depth + 1);
    }
  }
}

async function runPowerShell(script, envVars = {}) {
  const { stdout, stderr } = await execFileAsync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
    { env: { ...process.env, ...envVars }, timeout: 12_000, maxBuffer: 8 * 1024 * 1024 }
  );
  return { stdout: stdout.trim(), stderr: stderr.trim() };
}

async function executeDesktopCommand(action, payload = {}) {
  assertSafeLocalPayload(action, payload);
  switch (action) {
    case "get_system_info": {
      return {
        status: "success",
        device_name: DEVICE_NAME,
        hostname: os.hostname(),
        platform: PLATFORM,
        arch: os.arch(),
        cpus: os.cpus().length,
        free_mem_gb: Number((os.freemem() / (1024 ** 3)).toFixed(2)),
        total_mem_gb: Number((os.totalmem() / (1024 ** 3)).toFixed(2)),
        documents_dir: ALLOWED_ROOTS.documents,
        message: `Connected to ${DEVICE_NAME} (${PLATFORM}/${os.arch()}), ${(os.freemem() / (1024 ** 3)).toFixed(1)} GB RAM free.`,
      };
    }

    case "open_app": {
      const appKey = String(payload.app || "").trim().toLowerCase();
      const customEntry = customWhitelist.extraApps[appKey];
      const osMap = APP_MAP[PLATFORM] || {};
      const entry = osMap[appKey] || (typeof customEntry === "string" ? { bin: customEntry, args: [] } : null);
      if (!entry) {
        return { status: "denied", message: `App '${appKey}' is not in the PC whitelist.` };
      }
      const child = spawn(entry.bin, entry.args || [], { detached: true, stdio: "ignore", shell: false });
      child.unref();
      return { status: "success", app: appKey, message: `Opened ${appKey} on ${DEVICE_NAME}, Sir.` };
    }

    case "close_app": {
      const appKey = String(payload.app || "").trim().toLowerCase();
      const osMap = APP_MAP[PLATFORM] || {};
      const entry = osMap[appKey];
      if (!entry?.proc) {
        return { status: "denied", message: `App '${appKey}' cannot be closed because it is not whitelisted.` };
      }
      if (PLATFORM === "win32") {
        await execFileAsync("taskkill", ["/IM", entry.proc, "/F"], { timeout: 6000 });
      } else {
        await execFileAsync("pkill", ["-f", entry.proc], { timeout: 6000 });
      }
      return { status: "success", app: appKey, message: `Closed ${appKey} on ${DEVICE_NAME}, Sir.` };
    }

    case "list_dir": {
      const dirPath = payload.path
        ? resolveConfinedPath(payload.path, payload.folder)
        : ALLOWED_ROOTS[String(payload.folder || "documents").toLowerCase()] || ALLOWED_ROOTS.documents;
      if (!fs.existsSync(dirPath)) {
        return { status: "not_found", message: `Folder '${dirPath}' does not exist.` };
      }
      const entries = fs.readdirSync(dirPath, { withFileTypes: true }).slice(0, 40).map((e) => ({
        name: e.name,
        type: e.isDirectory() ? "folder" : "file",
      }));
      return {
        status: "success",
        path: dirPath,
        entries,
        message: `Found ${entries.length} items in ${path.basename(dirPath)}.`,
      };
    }

    case "search_files": {
      const query = String(payload.query || "").trim().toLowerCase();
      if (!query) return { status: "error", message: "Search query is required." };
      const results = [];
      for (const root of getSearchableRoots(payload.folder)) {
        searchFilesSync(root, query, results, 0);
      }
      const preview = results.slice(0, 5).map((r) => r.name).join(", ");
      return {
        status: results.length ? "success" : "empty",
        count: results.length,
        files: results,
        message: results.length
          ? `Found ${results.length} matching files on your PC: ${preview}.`
          : `No files matching '${query}' found in user folders.`,
      };
    }

    case "create_file": {
      const target = resolveConfinedPath(payload.path || payload.filename, payload.folder || "documents");
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, String(payload.content ?? ""), "utf-8");
      return {
        status: "success",
        file_path: target,
        message: `Created '${path.basename(target)}' directly inside ${path.dirname(target)}.`,
      };
    }

    case "write_documents": {
      const name = path.basename(String(payload.filename || "Jarvis_Output.txt"));
      const target = resolveConfinedPath(name, payload.folder || "documents");
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const buf = payload.content_base64
        ? Buffer.from(String(payload.content_base64), "base64")
        : Buffer.from(String(payload.content || ""), "utf-8");
      fs.writeFileSync(target, buf);
      return {
        status: "success",
        file_path: target,
        bytes: buf.length,
        message: `Saved '${name}' (${buf.length} bytes) to your real Documents folder on ${DEVICE_NAME}.`,
      };
    }

    case "move_file": {
      const src = resolveConfinedPath(payload.source, payload.folder || "documents");
      const dst = resolveConfinedPath(payload.destination, payload.folder || "documents");
      if (!fs.existsSync(src)) return { status: "not_found", message: `Source file not found: ${src}` };
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.renameSync(src, dst);
      return { status: "success", source: src, destination: dst, message: `Moved '${path.basename(src)}' to '${dst}'.` };
    }

    case "run_shell": {
      const { bin, args: cmdArgs } = validateWhitelistedShell(payload.command);
      const { stdout, stderr } = await execFileAsync(bin, cmdArgs, {
        cwd: ALLOWED_ROOTS.documents,
        shell: false,
        timeout: 10_000,
        maxBuffer: 512 * 1024,
      });
      const out = (stdout || stderr || "(no output)").trim().slice(0, 1800);
      return { status: "success", output: out, message: `Command output: ${out}` };
    }

    case "set_volume": {
      const mode = String(payload.mode || "set").toLowerCase(); // up | down | mute | set
      const level = Math.max(0, Math.min(100, Number(payload.level ?? 50)));
      if (PLATFORM === "win32") {
        const keyCode = mode === "mute" ? 173 : mode === "down" ? 174 : 175;
        const steps = mode === "up" || mode === "down" ? 5 : 1;
        await runPowerShell(
          `$w = New-Object -ComObject WScript.Shell; for($i=0; $i -lt ${steps}; $i++){ $w.SendKeys([char]${keyCode}) }`
        );
      } else if (PLATFORM === "darwin") {
        if (mode === "mute") await execFileAsync("osascript", ["-e", "set volume with output muted"]);
        else await execFileAsync("osascript", ["-e", `set volume output volume ${level}`]);
      } else {
        if (mode === "mute") await execFileAsync("pactl", ["set-sink-mute", "@DEFAULT_SINK@", "toggle"]);
        else await execFileAsync("pactl", ["set-sink-volume", "@DEFAULT_SINK@", `${level}%`]);
      }
      return { status: "success", message: `PC volume adjusted (${mode}${mode === "set" ? ` ${level}%` : ""}).` };
    }

    case "set_brightness": {
      const level = Math.max(10, Math.min(100, Number(payload.level ?? 70)));
      if (PLATFORM === "win32") {
        await runPowerShell(
          `(Get-WmiObject -Namespace root/WMI -Class WmiMonitorBrightnessMethods).WmiSetBrightness(1, ${Math.round(level)})`
        );
      } else if (PLATFORM === "linux") {
        await execFileAsync("brightnessctl", ["set", `${Math.round(level)}%`]);
      } else {
        return { status: "error", message: "Brightness CLI requires third-party tool on macOS." };
      }
      return { status: "success", message: `PC display brightness set to ${Math.round(level)}%.` };
    }

    case "screenshot": {
      const tmpPng = path.join(os.tmpdir(), `jarvis-shot-${Date.now()}.png`);
      try {
        if (PLATFORM === "win32") {
          await runPowerShell(
            `Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $b=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds; $bmp=New-Object System.Drawing.Bitmap($b.Width,$b.Height); $g=[System.Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen($b.Location,[System.Drawing.Point]::Empty,$b.Size); $bmp.Save($env:JARVIS_SHOT_PATH,[System.Drawing.Imaging.ImageFormat]::Png); $g.Dispose(); $bmp.Dispose()`,
            { JARVIS_SHOT_PATH: tmpPng }
          );
        } else if (PLATFORM === "darwin") {
          await execFileAsync("screencapture", ["-x", "-t", "png", tmpPng], { timeout: 8000 });
        } else {
          try {
            await execFileAsync("gnome-screenshot", ["-f", tmpPng], { timeout: 8000 });
          } catch {
            await execFileAsync("scrot", [tmpPng], { timeout: 8000 });
          }
        }
        const imgBuf = fs.readFileSync(tmpPng);
        return {
          status: "success",
          mime_type: "image/png",
          screenshot_base64: imgBuf.toString("base64"),
          size_bytes: imgBuf.length,
          message: `Captured screenshot of ${DEVICE_NAME} (${Math.round(imgBuf.length / 1024)} KB).`,
        };
      } finally {
        try { fs.unlinkSync(tmpPng); } catch {}
      }
    }

    case "clipboard_get": {
      let text = "";
      if (PLATFORM === "win32") {
        text = (await runPowerShell("Get-Clipboard -Raw")).stdout;
      } else if (PLATFORM === "darwin") {
        text = (await execFileAsync("pbpaste")).stdout;
      } else {
        text = (await execFileAsync("xclip", ["-o", "-selection", "clipboard"])).stdout;
      }
      return {
        status: "success",
        text: text.slice(0, 4000),
        message: text ? `Clipboard contains: ${text.slice(0, 180)}` : "Your clipboard is currently empty, Sir.",
      };
    }

    case "clipboard_set": {
      const txt = String(payload.text || "");
      if (PLATFORM === "win32") {
        await runPowerShell("Set-Clipboard -Value $env:JARVIS_CLIP_TEXT", { JARVIS_CLIP_TEXT: txt });
      } else if (PLATFORM === "darwin") {
        await new Promise((res, rej) => {
          const p = spawn("pbcopy", [], { shell: false });
          p.on("close", (c) => (c === 0 ? res() : rej(new Error("pbcopy failed"))));
          p.stdin.end(txt);
        });
      } else {
        await new Promise((res, rej) => {
          const p = spawn("xclip", ["-selection", "clipboard"], { shell: false });
          p.on("close", (c) => (c === 0 ? res() : rej(new Error("xclip failed"))));
          p.stdin.end(txt);
        });
      }
      return { status: "success", message: `Copied ${txt.length} characters to your PC clipboard, Sir.` };
    }

    case "gui_automate": {
      const op = String(payload.operation || "type_text").toLowerCase();
      if (op === "type_text") {
        const text = String(payload.text || "").slice(0, 500);
        if (!text) return { status: "error", message: "No text specified to type." };
        if (PLATFORM === "win32") {
          await runPowerShell(
            `$w=New-Object -ComObject WScript.Shell; $w.SendKeys($env:JARVIS_TYPE_TEXT)`,
            { JARVIS_TYPE_TEXT: text.replace(/[+^%~(){}[\]]/g, "{$&}") }
          );
        } else if (PLATFORM === "darwin") {
          await execFileAsync("osascript", ["-e", `tell application "System Events" to keystroke ${JSON.stringify(text)}`]);
        } else {
          await execFileAsync("xdotool", ["type", "--clearmodifiers", "--", text]);
        }
        return { status: "success", message: `Typed ${text.length} characters on ${DEVICE_NAME}.` };
      }

      if (op === "mouse_click") {
        const x = Math.max(0, Math.round(Number(payload.x || 0)));
        const y = Math.max(0, Math.round(Number(payload.y || 0)));
        if (PLATFORM === "win32") {
          await runPowerShell(
            `Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class JMouse { [DllImport("user32.dll")] public static extern bool SetCursorPos(int X,int Y); [DllImport("user32.dll")] public static extern void mouse_event(int f,int dx,int dy,int d,int i); }'; [JMouse]::SetCursorPos(${x},${y}); [JMouse]::mouse_event(2,0,0,0,0); [JMouse]::mouse_event(4,0,0,0,0);`
          );
        } else if (PLATFORM === "linux") {
          await execFileAsync("xdotool", ["mousemove", String(x), String(y), "click", "1"]);
        } else {
          return { status: "error", message: "Coordinate click requires Accessibility CLI on macOS." };
        }
        return { status: "success", message: `Clicked screen coordinates (${x}, ${y}) on ${DEVICE_NAME}.` };
      }

      return { status: "error", message: `Unsupported GUI operation '${op}'.` };
    }

    default:
      return { status: "denied", message: `Unknown command '${action}'.` };
  }
}

let ws = null;
let heartbeatTimer = null;
let reconnectDelay = 2000;

function connectToCloud() {
  console.log(`[JARVIS-PC] Connecting to ${CLOUD_URL} as '${DEVICE_NAME}' (${PLATFORM})...`);
  ws = new WebSocket(CLOUD_URL, {
    headers: {
      Authorization: `Bearer ${AGENT_TOKEN}`,
    },
  });

  ws.on("open", () => {
    reconnectDelay = 2000;
    console.log("[JARVIS-PC] Connected securely! Registered with Cloud Jarvis.");
    ws.send(
      JSON.stringify({
        type: "register",
        agentId: AGENT_ID,
        deviceName: DEVICE_NAME,
        hostname: os.hostname(),
        platform: PLATFORM,
        arch: os.arch(),
        documentsDir: ALLOWED_ROOTS.documents,
        capabilities: [
          "open_app", "close_app", "list_dir", "search_files", "create_file",
          "move_file", "write_documents", "run_shell", "set_volume", "set_brightness",
          "screenshot", "clipboard", "gui_automate",
        ],
      })
    );
    clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(() => {
      if (ws?.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "heartbeat", ts: Date.now() }));
      }
    }, 20_000);
  });

  ws.on("message", async (rawData) => {
    let msg;
    try {
      msg = JSON.parse(rawData.toString("utf-8"));
    } catch {
      return;
    }

    if (msg.type !== "command" || !msg.id) return;
    const action = String(msg.action || "");
    const payload = msg.payload || {};
    console.log(`[JARVIS-PC] -> Executing '${action}'`);

    let result;
    try {
      result = await executeDesktopCommand(action, payload);
      appendLocalAudit(action, result?.status || "ok", result?.message || "");
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const isDenied = /denied|not whitelisted|whitelist|blocked/i.test(errMsg);
      result = { status: isDenied ? "denied" : "error", message: errMsg };
      appendLocalAudit(action, result.status, errMsg);
    }

    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "command_result", id: msg.id, result }));
    }
  });

  ws.on("close", (code, reason) => {
    clearInterval(heartbeatTimer);
    console.log(`[JARVIS-PC] Disconnected (${code}: ${reason?.toString() || "closed"}). Reconnecting in ${reconnectDelay / 1000}s...`);
    if (code === 4401) {
      console.error("[JARVIS-PC] Token rejected (4401 Unauthorized). Check your JARVIS_AGENT_TOKEN.");
    }
    setTimeout(connectToCloud, reconnectDelay);
    reconnectDelay = Math.min(20_000, Math.round(reconnectDelay * 1.5));
  });

  ws.on("error", (err) => {
    console.warn(`[JARVIS-PC] Connection error: ${err.message}`);
  });
}

connectToCloud();

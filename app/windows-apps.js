const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { statSync, realpathSync, readdirSync } = require("node:fs");
const { win32: path } = require("node:path");

const office = (exe) => [
  "Microsoft Office/root/Office16/" + exe,
  "Microsoft Office/Office16/" + exe,
];
const chrome = "Google/Chrome/Application/chrome.exe";
const apps = {
  chrome: { label: "Google Chrome", paths: [chrome], user: chrome },
  edge: {
    label: "Microsoft Edge",
    paths: ["Microsoft/Edge/Application/msedge.exe"],
  },
  word: { label: "Word", paths: office("WINWORD.EXE") },
  excel: { label: "Excel", paths: office("EXCEL.EXE") },
  vscode: {
    label: "VS Code",
    paths: ["Microsoft VS Code/Code.exe"],
    user: "Programs/Microsoft VS Code/Code.exe",
  },
  discord: { label: "Discord", shortcut: true },
  whatsapp: {
    label: "WhatsApp",
    id: "5319275A.WhatsAppDesktop_cv1g1gvanyjgm!App",
  },
  teams: { label: "Teams", id: "MSTeams_8wekyb3d8bbwe!MSTeams" },
};
const windowsApps = Object.freeze(Object.keys(apps));

function safeAppName(name) {
  return (
    typeof name === "string" &&
    name.length <= 80 &&
    /^[\p{L}\p{N}][\p{L}\p{N} .&()+_-]*$/u.test(name) &&
    !["__proto__", "prototype", "constructor"].includes(name.toLowerCase()) &&
    !/\.(?:exe|lnk|bat|cmd|ps1)$/i.test(name)
  );
}

function shortcutName(file) {
  return path
    .basename(file)
    .replace(/\.lnk$/i, "")
    .replace(/\s+-\s+shortcut$/i, "")
    .normalize("NFKC")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

function startMenuShortcuts(name, env, readDir = readdirSync) {
  const wanted = name
    .normalize("NFKC")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
  const roots = [
    env.AppData &&
      path.join(env.AppData, "Microsoft", "Windows", "Start Menu", "Programs"),
    env.ProgramData &&
      path.join(
        env.ProgramData,
        "Microsoft",
        "Windows",
        "Start Menu",
        "Programs",
      ),
  ].filter((root) => root && /^[a-z]:[\\/]/i.test(root));
  const found = [];
  let visited = 0;
  for (const root of roots) {
    const walk = (folder, depth) => {
      if (depth > 4 || visited >= 512) return;
      let entries;
      try {
        entries = readDir(folder, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (++visited > 512) return;
        const file = path.join(folder, entry.name);
        if (entry.isDirectory() && !entry.isSymbolicLink())
          walk(file, depth + 1);
        else if (
          entry.isFile() &&
          /\.lnk$/i.test(entry.name) &&
          shortcutName(file) === wanted
        )
          found.push(file);
      }
    };
    walk(root, 0);
  }
  return found;
}

function discordFiles(env, readDir = readdirSync) {
  const root = env.LOCALAPPDATA;
  if (!root || !/^[a-z]:[\\/]/i.test(root)) return [];
  const folder = path.join(root, "Discord");
  const files = [
    path.join(folder, "Update.exe"),
    path.join(folder, "Discord.exe"),
  ];
  try {
    for (const name of readDir(folder))
      if (/^app-[a-z0-9.-]+$/i.test(name))
        files.push(path.join(folder, name, "Discord.exe"));
  } catch {}
  return files;
}

function isFile(file) {
  try {
    // Do not follow an install directory or executable redirected elsewhere.
    return (
      statSync(file).isFile() &&
      realpathSync.native(file).toLowerCase() === file.toLowerCase()
    );
  } catch {
    return false;
  }
}

let getPackages;
function registered(family) {
  // A size query checks registration for this user without listing their apps.
  getPackages ??= require("koffi")
    .load("kernel32.dll")
    .func(
      "int GetPackagesByPackageFamily(const char16_t *, void *, void *, void *, void *)",
    );
  const count = Buffer.alloc(4);
  const result = getPackages(family, count, null, Buffer.alloc(4), null);
  return result === 122 && count.readUInt32LE() > 0; // ERROR_INSUFFICIENT_BUFFER
}

// No PATH search. Fallbacks use only an exact Start Menu shortcut name.
async function openWindowsApp(
  name,
  {
    env = process.env,
    exists = isFile,
    installed = registered,
    run = spawn,
    readDir = readdirSync,
  } = {},
) {
  if (!safeAppName(name)) throw Error("Unsupported app");
  name = name.trim().toLowerCase();
  const app = Object.hasOwn(apps, name)
    ? apps[name]
    : { label: name, shortcut: true };
  const candidates = [];
  const add = (root, relative) => {
    if (/^[a-z]:[\\/]/i.test(root) && !root.split(/[\\/]/).includes(".."))
      candidates.push(path.join(root, relative));
  };
  const args = [];
  if (name === "discord") {
    for (const file of discordFiles(env, readDir)) {
      if (exists(file)) {
        candidates.push(file);
        break;
      }
    }
    if (candidates[0]?.endsWith("Update.exe"))
      args.push("--processStart", "Discord.exe");
  } else if (app.id) {
    try {
      if (installed(app.id.split("!")[0])) add(env.SystemRoot, "explorer.exe");
    } catch {
      throw Error("Could not check whether " + app.label + " is installed.");
    }
    args.push("shell:AppsFolder\\" + app.id);
  } else if (!app.shortcut) {
    for (const root of new Set([
      env.ProgramFiles,
      env.ProgramW6432,
      env["ProgramFiles(x86)"],
    ]))
      for (const relative of app.paths) add(root, relative);
    if (app.user) add(env.LOCALAPPDATA, app.user);
  }
  if (!candidates.length && app.shortcut) {
    const shortcuts = startMenuShortcuts(name, env, readDir).filter(exists);
    if (shortcuts.length > 1)
      throw Error(app.label + " matches more than one Start Menu shortcut.");
    if (shortcuts.length === 1) {
      add(env.SystemRoot, "explorer.exe");
      args.push(shortcuts[0]);
    }
  }
  const file = candidates.find(exists);
  if (!file)
    throw Error(
      app.label + " was not found in a standard Windows installation.",
    );
  try {
    const child = run(file, args, {
      detached: true,
      stdio: "ignore",
      shell: false,
    });
    await once(child, "spawn");
    child.unref();
    // Store apps use Explorer to launch. It isn't the app that should get input.
    if (
      !app.id &&
      (!app.shortcut ||
        (name === "discord" && /(?:Discord|Update)\.exe$/i.test(file)))
    )
      return name === "discord" && /\\Update\.exe$/i.test(file)
        ? "Discord.exe"
        : path.basename(file);
  } catch {
    // A spawn error can contain the user's full installation path.
    throw Error("Could not open " + app.label + ".");
  }
}

module.exports = { windowsApps, safeAppName, openWindowsApp };

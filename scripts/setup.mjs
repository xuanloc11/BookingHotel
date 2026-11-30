import { existsSync, copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";

const root = fileURLToPath(new URL("../", import.meta.url));
function run(command, args) {
  const result = spawnSync(command, args, { cwd: root, stdio: "inherit", shell: process.platform === "win32" && command.endsWith(".cmd") });
  if (result.error || result.status !== 0) throw new Error(result.error?.message || `${command} failed.`);
}
const python = process.env.PYTHON || (process.platform === "win32" ? "python" : "python3");
const virtualPython = join(root, "BE", ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
if (!existsSync(virtualPython)) run(python, ["-m", "venv", "BE/.venv"]);
run(virtualPython, ["-m", "pip", "install", "-r", "requirements.txt"]);
run(process.platform === "win32" ? "npm.cmd" : "npm", ["ci", "--no-audit", "--no-fund"]);
const backendEnv = join(root, "BE/.env");
if (!existsSync(backendEnv)) {
  const template = readFileSync(join(root, "BE/.env.example"), "utf8");
  writeFileSync(backendEnv, template.replace("SECRET_KEY=replace-me", `SECRET_KEY=${randomBytes(48).toString("base64url")}`), { flag: "wx" });
}
if (!existsSync(join(root, "FE/.env.local"))) copyFileSync(join(root, "FE/.env.local.example"), join(root, "FE/.env.local"));
console.log("Dependencies and local environment files are ready. Configure the database, then run npm run migrate and npm run dev.");

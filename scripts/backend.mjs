import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { spawn } from "node:child_process";

const directory = fileURLToPath(new URL("../BE/", import.meta.url));
const virtualPython = join(directory, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
const python = process.env.PYTHON || (existsSync(virtualPython) ? virtualPython : process.platform === "win32" ? "python" : "python3");
const child = spawn(python, ["-B", "manage.py", ...process.argv.slice(2)], { cwd: directory, stdio: "inherit", env: process.env });
child.on("error", error => { console.error(`Cannot start Python: ${error.message}. Run npm run setup first.`); process.exitCode = 1; });
child.on("exit", code => { process.exitCode = code ?? 1; });

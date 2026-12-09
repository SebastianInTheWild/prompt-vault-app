import { execFile } from "node:child_process";

/** Entfernt Zugangsdaten aus Fehlermeldungen (User-Info in URLs und den Token selbst). */
export function redact(s: string, token?: string): string {
  let out = s.replace(/\/\/[^/\s@]+@/g, "//***@");
  if (token) out = out.split(token).join("***");
  return out;
}

/**
 * Führt git ohne Shell aus. Ein Token wird nur über die Prozess-Umgebung an einen Credential-Helper
 * übergeben (nie in URL, Argumenten oder .git/config) und aus Fehlermeldungen entfernt.
 */
export function gitRun(args: string[], cwd: string, token?: string): Promise<string> {
  const pre = token
    ? ["-c", "credential.helper=", "-c", "credential.helper=!f() { echo username=x-access-token; echo password=$PV_GIT_TOKEN; }; f"]
    : [];
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", ...(token ? { PV_GIT_TOKEN: token } : {}) };
  return new Promise((resolve, reject) => {
    execFile("git", [...pre, ...args], { cwd, env, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(redact(`git ${args.join(" ")}: ${stderr || err.message}`, token)));
      else resolve(stdout);
    });
  });
}

import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const DEV_HOST = "wc-test.localhost";
const DEV_PORT = 5173;
const CERT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), ".cert");
const KEY_PATH = path.join(CERT_DIR, `${DEV_HOST}.key`);
const CERT_PATH = path.join(CERT_DIR, `${DEV_HOST}.crt`);

function loadOrGenerateDevCert(): { key: Buffer; cert: Buffer } {
  if (!existsSync(KEY_PATH) || !existsSync(CERT_PATH)) {
    mkdirSync(CERT_DIR, { recursive: true, mode: 0o700 });
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        KEY_PATH,
        "-out",
        CERT_PATH,
        "-days",
        "365",
        "-subj",
        `/CN=${DEV_HOST}`,
        "-addext",
        `subjectAltName=DNS:${DEV_HOST},DNS:localhost,IP:127.0.0.1`,
      ],
      { stdio: "pipe" },
    );
    chmodSync(KEY_PATH, 0o600);
  }
  return {
    key: readFileSync(KEY_PATH),
    cert: readFileSync(CERT_PATH),
  };
}

export default defineConfig(({ command }) => {
  const https = command === "serve" ? loadOrGenerateDevCert() : undefined;
  return {
    server: {
      host: DEV_HOST,
      port: DEV_PORT,
      strictPort: true,
      https,
    },
    preview: {
      host: DEV_HOST,
      port: DEV_PORT,
      strictPort: true,
      https,
    },
  };
});

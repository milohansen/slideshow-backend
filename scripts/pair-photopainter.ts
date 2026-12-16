import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { ambientUrl, googleJson, tokenUrl, type AmbientClient, type FrameConfig } from "../src/services/ambient.ts";

async function authorize(client: AmbientClient, requestId: string, displayName: string): Promise<{
  accessToken: string;
  refreshToken: string;
}> {
  const code = await googleJson("https://oauth2.googleapis.com/device/code", {
    method: "POST",
    body: new URLSearchParams({
      client_id: client.client_id,
      scope: "https://www.googleapis.com/auth/photosambient.mediaitems",
      state: JSON.stringify({ requestId, displayName }),
    }),
  });
  if (typeof code.device_code !== "string" || typeof code.user_code !== "string"
    || typeof code.verification_url !== "string" || typeof code.expires_in !== "number") {
    throw new Error("Invalid Google device authorization response");
  }
  console.log(`Visit ${code.verification_url} and enter ${code.user_code} to authorize ${displayName}.`);
  const deadline = Date.now() + code.expires_in * 1000;
  let interval = typeof code.interval === "number" ? code.interval : 5;
  while (Date.now() < deadline) {
    await sleep(interval * 1000);
    const response = await fetch(tokenUrl, {
      method: "POST",
      body: new URLSearchParams({
        ...client, device_code: code.device_code, grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      }),
      signal: AbortSignal.timeout(15000),
    });
    const token: Record<string, unknown> = await response.json();
    if (response.ok && typeof token.access_token === "string" && typeof token.refresh_token === "string") {
      return { accessToken: token.access_token, refreshToken: token.refresh_token };
    }
    if (token.error === "slow_down") interval += 5;
    else if (token.error !== "authorization_pending") {
      throw new Error(`Google authorization failed: ${token.error ?? "missing offline grant"}`);
    }
  }
  throw new Error("Google device authorization expired");
}

async function pair(clientPath: string, displayName: string, password: string): Promise<FrameConfig> {
  if (clientPath === "--library") return { source: "library", password };
  const { installed } = JSON.parse(await readFile(clientPath, "utf8"));
  if (typeof installed?.client_id !== "string" || typeof installed.client_secret !== "string") {
    throw new Error("Expected a Google OAuth client download for TVs and Limited Input devices");
  }
  const client: AmbientClient = { client_id: installed.client_id, client_secret: installed.client_secret };
  const requestId = randomUUID();
  const { accessToken, refreshToken } = await authorize(client, requestId, displayName);
  const device = await googleJson(`${ambientUrl}/devices?requestId=${requestId}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ displayName }),
  });
  if (typeof device.id !== "string" || !device.id) throw new Error("Google did not issue an Ambient device ID");
  console.log("Select the albums to display in Google Photos.", device.settingsUri ?? "");
  return { source: "ambient", ...client, refresh_token: refreshToken, deviceId: device.id, password };
}

const [, , clientPath, project, displayName = "Hallway PhotoPainter"] = process.argv;
if (!clientPath || !project || !process.stdout.isTTY) {
  throw new Error("Run in a private terminal: node scripts/pair-photopainter.ts <TV client JSON or --library> <project ID> [display name]");
}
const config = await pair(clientPath, displayName, randomBytes(32).toString("base64url"));
execFileSync("gcloud", ["secrets", "versions", "add", "photopainter", `--project=${project}`, "--data-file=-"], {
  input: JSON.stringify(config), stdio: ["pipe", "inherit", "inherit"],
});
console.log(`Home Assistant Generic Camera username: photopainter\nPassword: ${config.password}`);

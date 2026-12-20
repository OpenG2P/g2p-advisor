/**
 * mcp:key — manage API keys for the OpenG2P MCP server's subscriber tier.
 *
 *   npm run mcp:key -- create <tenant> "<label>"   # prints the secret ONCE
 *   npm run mcp:key -- list
 *   npm run mcp:key -- revoke <key-id>
 *   npm run mcp:key -- limits <key-id> <per-minute> <per-day>   # override defaults (30/min, 1000/day)
 *
 * Only a sha256 hash of each secret is stored, in data/mcp-keys.json
 * (gitignored; override with MCP_KEYS_FILE). The server re-reads the file on
 * every request, so new and revoked keys take effect without a restart.
 *
 * A tenant is the organisation or country team the key belongs to; it tags
 * every call, gap report and feedback entry made with that key.
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

const KEYS_FILE = resolve(process.env.MCP_KEYS_FILE ?? "data/mcp-keys.json");

interface KeyRecord {
  id: string;
  tenant: string;
  label: string;
  hash: string;
  created: string;
  revoked?: string;
  limits?: { per_minute?: number; per_day?: number };
}

async function load(): Promise<KeyRecord[]> {
  try {
    return JSON.parse(await readFile(KEYS_FILE, "utf8")) as KeyRecord[];
  } catch {
    return [];
  }
}

async function save(keys: KeyRecord[]): Promise<void> {
  await mkdir(dirname(KEYS_FILE), { recursive: true });
  await writeFile(KEYS_FILE, `${JSON.stringify(keys, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
}

async function main(): Promise<void> {
  const [cmd, a, b] = process.argv.slice(2);
  const keys = await load();

  if (cmd === "create") {
    const tenant = (a ?? "").trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{1,40}$/.test(tenant)) throw new Error('Usage: create <tenant> "<label>"  (tenant: lowercase letters, digits, hyphens)');
    const id = `k_${randomBytes(4).toString("hex")}`;
    const secret = `og2p_${randomBytes(24).toString("base64url")}`;
    keys.push({ id, tenant, label: b ?? "", hash: createHash("sha256").update(secret).digest("hex"), created: new Date().toISOString() });
    await save(keys);
    console.log(`Created ${id} for tenant "${tenant}".\n\nAPI key (shown once — store it now):\n  ${secret}\n`);
    console.log(`Claude Code:\n  claude mcp add --transport http openg2p http://localhost:3333/mcp -s user --header "Authorization: Bearer ${secret}"`);
    return;
  }

  if (cmd === "list") {
    if (keys.length === 0) return console.log("No keys yet.");
    for (const k of keys)
      console.log(
        `${k.id}  ${k.tenant.padEnd(20)} ${k.revoked ? `REVOKED ${k.revoked.slice(0, 10)}` : "active".padEnd(18)} ${k.created.slice(0, 10)}  ` +
          `${k.limits ? `${k.limits.per_minute ?? "-"}/min ${k.limits.per_day ?? "-"}/day` : "default limits"}  ${k.label}`,
      );
    return;
  }

  if (cmd === "revoke") {
    const k = keys.find((x) => x.id === a);
    if (!k) throw new Error(`No key ${a}. See: npm run mcp:key -- list`);
    k.revoked = new Date().toISOString();
    await save(keys);
    console.log(`Revoked ${k.id} (${k.tenant}). Effective on the next request.`);
    return;
  }

  if (cmd === "limits") {
    const k = keys.find((x) => x.id === a);
    const [perMinute, perDay] = [Number(b), Number(process.argv[5])];
    if (!k || !(perMinute > 0) || !(perDay > 0)) throw new Error("Usage: limits <key-id> <per-minute> <per-day>");
    k.limits = { per_minute: perMinute, per_day: perDay };
    await save(keys);
    console.log(`${k.id} (${k.tenant}): ${perMinute}/min, ${perDay}/day. Effective on the next request.`);
    return;
  }

  console.log('Usage:\n  npm run mcp:key -- create <tenant> "<label>"\n  npm run mcp:key -- list\n  npm run mcp:key -- revoke <key-id>\n  npm run mcp:key -- limits <key-id> <per-minute> <per-day>');
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});

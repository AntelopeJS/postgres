import { expect } from "chai";
import { createServer, connect, type Server } from "node:net";

import { GetOptions, type ResolvedOptions } from "../config";
import { Connect, Query } from "../connection";
import { StartReaper } from "../implementations/database/reaper";
import { PortOf } from "../test-external/relays";

const ROLE = "session_settings_role";
const PASSWORD = "session-settings";
const DROPPED = new Set(["TimeZone", "DateStyle"]);
const SETTINGS_SQL =
  "SELECT current_setting('TimeZone') AS zone, current_setting('DateStyle') AS style, (SELECT source FROM pg_settings WHERE name = 'TimeZone') AS source";

interface Settings {
  zone: string;
  style: string;
  source: string;
}

function AsRole(url: string): string {
  const target = new URL(url);
  target.username = ROLE;
  target.password = PASSWORD;
  return target.toString();
}

function WithoutPinnedParameters(startup: Buffer): Buffer {
  const fields = startup
    .subarray(8, startup.length - 2)
    .toString()
    .split("\0");
  const kept: string[] = [];
  for (let i = 0; i < fields.length; i += 2) {
    if (!DROPPED.has(fields[i])) kept.push(fields[i], fields[i + 1]);
  }
  const body = Buffer.from(`${kept.join("\0")}\0\0`);
  const header = Buffer.alloc(8);
  header.writeInt32BE(8 + body.length, 0);
  startup.copy(header, 4, 4, 8);
  return Buffer.concat([header, body]);
}

/** Forwards to `url`'s server, dropping TimeZone and DateStyle from the startup packet as a pooler may. */
async function DroppingProxy(
  url: string,
): Promise<{ proxy: Server; host: string }> {
  const target = new URL(url);
  const proxy = createServer((socket) => {
    const upstream = connect(Number(target.port), target.hostname);
    socket.once("data", (startup) => {
      upstream.write(WithoutPinnedParameters(startup));
      socket.pipe(upstream);
      upstream.pipe(socket);
    });
    socket.on("error", () => upstream.destroy());
    upstream.on("error", () => socket.destroy());
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  return { proxy, host: `127.0.0.1:${PortOf(proxy)}` };
}

async function SettingsOf(options: ResolvedOptions): Promise<Settings> {
  await Connect(options);
  return (await Query<Settings>(SETTINGS_SQL)).rows[0];
}

describe("the session settings of a pooled connection", () => {
  let original: ResolvedOptions;

  before(async () => {
    original = GetOptions();
    await Query(`DROP ROLE IF EXISTS ${ROLE}`);
    await Query(`CREATE ROLE ${ROLE} LOGIN PASSWORD '${PASSWORD}'`);
    await Query(`ALTER ROLE ${ROLE} SET TimeZone = 'America/New_York'`);
    await Query(`ALTER ROLE ${ROLE} SET DateStyle = 'German, DMY'`);
  });

  after(async () => {
    await Connect(original);
    StartReaper();
    await Query(`DROP ROLE IF EXISTS ${ROLE}`);
  });

  it("arrive in the startup packet, with no SET, on a plain server", async () => {
    expect(await SettingsOf(original)).to.deep.equal({
      zone: "UTC",
      style: "ISO, MDY",
      source: "client",
    });
  });

  it("arrive in the startup packet, with no SET, for a role whose defaults differ", async () => {
    expect(
      await SettingsOf({ ...original, url: AsRole(original.url) }),
    ).to.deep.equal({ zone: "UTC", style: "ISO, MDY", source: "client" });
  });

  it("are SET when the server reports other values because the startup packet lost them", async () => {
    const { proxy, host } = await DroppingProxy(original.url);
    const url = new URL(AsRole(original.url));
    url.host = host;
    try {
      expect(
        await SettingsOf({ ...original, url: url.toString() }),
      ).to.deep.equal({
        zone: "UTC",
        style: "ISO, MDY",
        source: "session",
      });
    } finally {
      await Connect(original);
      proxy.close();
    }
  });
});

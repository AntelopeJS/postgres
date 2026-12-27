import { execFile } from "node:child_process";
import { createServer, type Socket } from "node:net";
import path from "node:path";

import { expect } from "chai";

import { PortOf, SIGNED_IN } from "../../test-external/relays";

const CONFIG_MODULE = path.join(__dirname, "../../config.js");
const CONNECTION_MODULE = path.join(__dirname, "../../connection.js");
const LISTENER_MODULE = path.join(
  __dirname,
  "../../implementations/database/listener.js",
);

const LOAD = `
const [config, connection, listener, url] = process.argv.slice(1);
require(config).SetOptions({ url });
const { Disconnect } = require(connection);
const { EnsureListening } = require(listener);
`;

/** Opens the listener, and says so once it outlived whatever the server did to it. */
const LISTEN_SCRIPT = `${LOAD}
EnsureListening();
setTimeout(() => {
  console.log("alive");
  process.exit();
}, 1000);
`;

/** Disconnects while the listener is still connecting; only an open socket keeps the process up. */
const DISCONNECT_SCRIPT = `${LOAD}
EnsureListening();
Disconnect().then(() => console.log("disconnected"));
`;

interface Ending {
  connections: number;
  exited: boolean;
  output: string;
}

/** Runs a script against a server that signs every client in, then hangs up on its first query. */
async function RunAgainstServer(script: string): Promise<Ending> {
  const sockets = new Set<Socket>();
  let connections = 0;
  const server = createServer((socket) => {
    connections++;
    sockets.add(socket);
    socket.once("data", () => {
      socket.write(SIGNED_IN);
      socket.once("data", () => socket.destroy());
    });
    socket.on("error", () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `postgres://u:p@127.0.0.1:${PortOf(server)}/db`;
  const modules = [CONFIG_MODULE, CONNECTION_MODULE, LISTENER_MODULE];
  const ending = await new Promise<Omit<Ending, "connections">>((resolve) => {
    execFile(
      process.execPath,
      ["-e", script, ...modules, url],
      { timeout: 5_000 },
      (err, stdout) => resolve({ exited: err === null, output: stdout.trim() }),
    );
  });
  for (const socket of sockets) {
    socket.destroy();
  }
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return { ...ending, connections };
}

describe("the change listener's own connection", () => {
  it("reconnects when it is lost on LISTEN, instead of ending the process", async () => {
    const { exited, output, connections } =
      await RunAgainstServer(LISTEN_SCRIPT);
    expect(output).to.contain("alive");
    expect(exited).to.equal(true);
    expect(connections).to.be.greaterThan(1);
  });

  it("does not outlive a disconnect that overtakes its connection", async () => {
    const { exited, output } = await RunAgainstServer(DISCONNECT_SCRIPT);
    expect(output).to.contain("disconnected");
    expect(exited).to.equal(true);
  });
});

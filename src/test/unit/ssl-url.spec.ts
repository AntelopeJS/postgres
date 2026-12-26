import { execFile } from "node:child_process";
import { type AddressInfo, type Server, Socket, createServer } from "node:net";
import path from "node:path";

import { expect } from "chai";

import { GetOptions, type Options } from "../../config";
import { WithOptions } from "./spec-fixture";

const BASE = "postgres://reader:secret@client-db/erp";

/** Values `pg` keeps as text and then fails on, outside any promise, once TLS starts. */
const UNUSABLE = ["false", "require", "abc", "FALSE"];

/** Values `pg` turns into a TLS setting or skips, and a text `sslmode` replaces before `pg` reads it. */
const USABLE = [
  "ssl=true",
  "ssl=1",
  "ssl=0",
  "ssl=",
  "ssl=no-verify",
  "sslmode=require&ssl=false",
];

/**
 * Connects in a process of its own, with the options it is given as JSON, and prints how it ended.
 * The process this spec runs in hosts a live, constructed adapter that `Connect` would disconnect.
 */
const CONNECT_SCRIPT = `
const { Connect, Disconnect } = require(process.argv[1]);
Connect(JSON.parse(process.argv[2])).then(
  () => Disconnect().then(() => console.log("connected")),
  (err) => console.log("refused: " + err.message),
);
`;

const CONNECTION_MODULE = path.join(__dirname, "..", "..", "connection.js");

/** Opens the change-feed listener alone, as {@link CONNECT_SCRIPT} opens the pool. */
const LISTEN_SCRIPT = `
require(process.argv[1]).SetOptions(JSON.parse(process.argv[2]));
require(process.argv[3]).EnsureListening().then(() => process.exit());
`;

const CONFIG_MODULE = path.join(__dirname, "..", "..", "config.js");

const LISTENER_MODULE = path.join(
  __dirname,
  "../../implementations/database/listener.js",
);

/** PostgreSQL's SSLRequest: length 8, then the request code 80877103. */
const SSL_REQUEST = Buffer.from([0, 0, 0, 8, 0x04, 0xd2, 0x16, 0x2f]);

/** A server that gives every SSLRequest one answer, and keeps what each connection sent first. */
interface TlsServer {
  port: number;
  connections: () => number;
  firstRequests: () => Buffer[];
  close: () => Promise<void>;
}

function IsTcpAddress(
  address: ReturnType<Server["address"]>,
): address is AddressInfo {
  return address !== null && typeof address !== "string";
}

/** Starts a {@link TlsServer} that answers yes, `S`, or no, `N`. */
async function StartTlsServer(answer: "S" | "N" = "S"): Promise<TlsServer> {
  const sockets = new Set<Socket>();
  const firstRequests: Buffer[] = [];
  let connections = 0;
  const server = createServer((socket) => {
    connections += 1;
    sockets.add(socket);
    socket.once("data", (request) => firstRequests.push(request));
    socket.on("data", () => socket.write(answer));
    socket.on("error", () => undefined);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!IsTcpAddress(address)) {
    throw new Error("the server is not listening on a TCP port");
  }
  return {
    port: address.port,
    connections: () => connections,
    firstRequests: () => firstRequests,
    close: async () => {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

interface Ending {
  exited: boolean;
  output: string;
}

function RunElsewhere(...script: string[]): Promise<Ending> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ["-e", ...script],
      { timeout: 10_000 },
      (error, stdout, stderr) => {
        resolve({ exited: error !== null, output: `${stdout}${stderr}` });
      },
    );
  });
}

/** Where an unusable `ssl` can come from, the source the refusal must name, and the options as JSON. */
function UnusableConfigs(port: number): [string, string][] {
  const url = `postgres://reader:secret@127.0.0.1:${port}/erp`;
  const unusable = `${url}?ssl=false`;
  return [
    ['config.url sets ssl to "false"', JSON.stringify({ url: unusable })],
    [
      'config.url sets ssl to "false"',
      JSON.stringify({ url: unusable, pool: { connectionString: url } }),
    ],
    [
      'config.pool.connectionString sets ssl to "false"',
      JSON.stringify({ url, pool: { connectionString: unusable } }),
    ],
    [
      'config.pool.connectionString sets ssl to "false"',
      JSON.stringify({ url, pool: { connectionString: unusable, ssl: false } }),
    ],
    [
      'config.pool.ssl is "false"',
      JSON.stringify({ url, pool: { ssl: "false" } }),
    ],
    ["config.pool.ssl is 1", JSON.stringify({ url, pool: { ssl: 1 } })],
  ];
}

function Configured(options: Options): string {
  return WithOptions(options, () => GetOptions().url);
}

describe("a config.url with an ssl value pg cannot use", function () {
  this.timeout(30_000);

  it("fails at start against a server that accepts TLS, naming the value, and the process lives", async () => {
    const server = await StartTlsServer();
    try {
      for (const [source, optionsJson] of UnusableConfigs(server.port)) {
        const ending = await RunElsewhere(
          CONNECT_SCRIPT,
          CONNECTION_MODULE,
          optionsJson,
        );
        expect(ending.exited, ending.output).to.equal(false);
        expect(ending.output).to.contain(`refused: ${source}, `);
      }
      expect(server.connections()).to.equal(0);
    } finally {
      await server.close();
    }
  });

  for (const value of UNUSABLE) {
    it(`is refused for ssl=${value}, naming it`, () => {
      expect(() => Configured({ url: `${BASE}?ssl=${value}` })).to.throw(
        `config.url sets ssl to "${value}"`,
      );
    });
  }

  for (const [ssl, shown] of [
    [Symbol("x"), "Symbol(x)"],
    [BigInt(1), "1"],
  ] as const) {
    it(`is refused for a programmatic pool.ssl of ${shown}, naming it`, () => {
      const pool = Object.fromEntries([["ssl", ssl]]);
      expect(() => Configured({ url: BASE, pool })).to.throw(
        `config.pool.ssl is ${shown}, `,
      );
    });
  }

  it("never calls a pool.stream factory while checking", () => {
    let calls = 0;
    const stream = () => {
      calls += 1;
      return new Socket();
    };
    expect(Configured({ url: BASE, pool: { stream } })).to.equal(BASE);
    expect(calls).to.equal(0);
  });

  it("is accepted for a socket URL with ssl=true, which pg converts", () => {
    const url = "socket:///var/run/postgresql?db=erp&ssl=true";
    expect(Configured({ url })).to.equal(url);
  });

  it("is accepted for pool.ssl set to true or false", () => {
    for (const ssl of [true, false]) {
      expect(Configured({ url: BASE, pool: { ssl } })).to.equal(BASE);
    }
  });

  for (const query of USABLE) {
    it(`is accepted for ${query}`, () => {
      expect(Configured({ url: `${BASE}?${query}` })).to.contain(query);
    });
  }
});

describe("the change-feed listener of a config whose pool asks for TLS", function () {
  this.timeout(30_000);

  const configs: [string, (url: string) => Options][] = [
    ["pool.ssl beside url", (url) => ({ url, pool: { ssl: true } })],
    [
      "pool.ssl beside pool.connectionString",
      (url) => ({ url: BASE, pool: { connectionString: url, ssl: true } }),
    ],
  ];
  for (const [name, options] of configs) {
    it(`asks for TLS before anything else with ${name}`, async () => {
      const server = await StartTlsServer("N");
      try {
        await RunElsewhere(
          LISTEN_SCRIPT,
          CONFIG_MODULE,
          JSON.stringify(
            options(`postgres://reader:secret@127.0.0.1:${server.port}/erp`),
          ),
          LISTENER_MODULE,
        );
        expect(server.firstRequests()).to.deep.equal([SSL_REQUEST]);
      } finally {
        await server.close();
      }
    });
  }
});

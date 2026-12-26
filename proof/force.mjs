// Keep only one real ClickHouse alive at once. The spare and its replacement are real.
// Both cold asks and the refill have their own fake handles. The first try of cold ask
// two fails on the spare's HTTP port, without touching that port or its owner.
import { writeFileSync } from "node:fs";

const listen = Bun.listen, spawn = Bun.spawn, request = fetch;
let sockets = 0, starts = 0, sparePort;
const paths = new Map();

Bun.listen = options => {
  const index = sockets++;
  const start = 1 + Math.floor(index / 2);
  if (start === 2 || start === 6) {
    const socket = listen(options);
    if (index === 2) sparePort = socket.port;
    if (socket.port < 20200) throw Error("unexpected ephemeral port range");
    return socket;
  }
  return { port: index === 4 ? sparePort : 20101 + index, stop() {} };
};

globalThis.fetch = (url, options) => {
  const path = paths.get(new URL(url).port);
  if (!path) return request(url, options);
  return Promise.resolve(new Response(options?.body ? path + "\n" : "Ok."));
};

Bun.spawn = (argv, options) => {
  const id = ++starts;
  const path = argv.find(a => a.startsWith("--path=")).slice(7);
  const port = argv.find(a => a.startsWith("--http_port=")).slice(12);
  if (id === 2 || id === 6) {
    const proc = spawn(argv, options);
    console.log(id === 2 ? "REAL_SPARE" : "REAL_REPLACEMENT");
    return proc;
  }
  if (id > 6) throw Error("unexpected start");
  const failed = id === 3;
  const done = Promise.withResolvers();
  if (failed) {
    if (port !== String(sparePort)) throw Error("missed the shared port");
    console.log("LOST_SPARE_PORT");
    done.resolve(1);
  } else {
    paths.set(port, path);
    writeFileSync(options.cwd + "/server.log", "Application: Ready for connections.");
  }
  return {
    pid: 900000 + id, exitCode: failed ? 1 : null, signalCode: null, exited: done.promise,
    kill() {
      if (failed) return;
      paths.delete(port);
      this.exitCode = 137;
      done.resolve(137);
    },
  };
};

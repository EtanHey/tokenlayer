// Port 2 is outside automatic port allocation on macOS and Linux, and
// Linux reserves it for privileged binds by default. The TCP probe and
// ClickHouse retry tests verify ECONNREFUSED through net.connect and fetch.
export const refusedPort = 2;
export const refusedUrl = `http://127.0.0.1:${refusedPort}`;

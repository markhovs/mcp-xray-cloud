#!/usr/bin/env node
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { XrayCloudClient } from "./client.js";
import { createServer, SERVER_VERSION } from "./server.js";

// stdout carries JSON-RPC: log only to stderr.
const client = new XrayCloudClient();
const handle = serveStdio(() => createServer(client));
console.error(`mcp-xray-cloud ${SERVER_VERSION} listening on stdio`);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    void handle.close().finally(() => process.exit(0));
  });
}

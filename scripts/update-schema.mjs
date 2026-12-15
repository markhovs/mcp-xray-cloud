#!/usr/bin/env node
// Refresh schema/xray.graphql from Xray Cloud by introspection.
// Needs XRAY_CLIENT_ID / XRAY_CLIENT_SECRET (and optionally XRAY_BASE_URL) in the environment.
import { writeFileSync } from "node:fs";
import { buildClientSchema, getIntrospectionQuery, printSchema } from "graphql";

const base = (process.env.XRAY_BASE_URL ?? "https://xray.cloud.getxray.app").replace(/\/$/, "");
const { XRAY_CLIENT_ID: client_id, XRAY_CLIENT_SECRET: client_secret } = process.env;
if (!client_id || !client_secret) {
  console.error("Set XRAY_CLIENT_ID and XRAY_CLIENT_SECRET.");
  process.exit(1);
}

const auth = await fetch(`${base}/api/v2/authenticate`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ client_id, client_secret }),
});
if (!auth.ok) throw new Error(`authentication failed (${auth.status})`);
const token = (await auth.text()).replace(/^"|"$/g, "");

const res = await fetch(`${base}/api/v2/graphql`, {
  method: "POST",
  headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
  body: JSON.stringify({ query: getIntrospectionQuery() }),
});
const json = await res.json();
if (!res.ok || json.errors) throw new Error(`introspection failed: ${JSON.stringify(json).slice(0, 300)}`);

const schema = buildClientSchema(json.data);
const out = new URL("../schema/xray.graphql", import.meta.url);
writeFileSync(
  out,
  `# Xray Cloud GraphQL schema (api/v2), fetched by introspection on ${new Date().toISOString().slice(0, 10)}.\n# Refresh: npm run schema:update\n\n${printSchema(schema)}\n`,
);
console.error(
  `Wrote ${out.pathname}: ${Object.keys(schema.getQueryType().getFields()).length} queries, ${Object.keys(schema.getMutationType().getFields()).length} mutations.`,
);

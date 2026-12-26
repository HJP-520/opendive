#!/usr/bin/env node
const crypto = require("node:crypto");
const { createMcpServer } = require("../app/headless/mcp");

const sessionId =
  process.env.OPENSKY_MCP_SESSION ||
  `mcp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
const server = createMcpServer({ sessionId });
server.startStdio();

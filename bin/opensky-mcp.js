#!/usr/bin/env node
const { createMcpServer } = require("../app/headless/mcp");

const server = createMcpServer();
server.startStdio();

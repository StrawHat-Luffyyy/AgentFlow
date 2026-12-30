#!/usr/bin/env node
// For use inside this repository: runs the sources through tsx. The package runs dist/agentflow.js instead.
import { register } from "tsx/esm/api";

register();
await import("../src/main.ts");

#!/usr/bin/env node

import { main } from '../api-probe.mjs';

main().catch((error) => {
  console.error(error && error.message ? error.message : error);
  process.exit(1);
});

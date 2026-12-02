'use strict';
// Starts the in-process MOCK unless BASE_URL points at a real service.
const { once } = require('events');
const { createMock } = require('../mock/server');

async function boot() {
  if (process.env.BASE_URL) return { base: process.env.BASE_URL.replace(/\/$/, ''), mock: false, close: async () => {} };
  const server = createMock();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    base: `http://127.0.0.1:${server.address().port}/api/v1`,
    mock: true,
    close: () => new Promise((r) => server.close(r)),
  };
}
module.exports = { boot };

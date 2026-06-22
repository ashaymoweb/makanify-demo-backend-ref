/* eslint-disable no-console */

import 'tsconfig-paths/register.js'; // 👈 this must be first
import http, { type Server } from 'http';

import app from '@/app.js';
import connectToDatabase from '@/shared/config/dbConfig.js';
import config from '@/shared/config/config.js';
import { sendProcessErrorToSlack } from '@/shared/services/slack.service.js';
import { initSocket } from '@/shared/socket/socket.service.js';

// Import workers
import '@/workers/index.js';

let server: Server;

connectToDatabase().then(() => {
  console.info('Connected to MongoDB');
  server = http.createServer(app);
  initSocket(server);
  server.listen(config.port, () => {
    console.info(`Listening to port ${config.port}`);
  });
});

const exitHandler = () => {
  if (server)
    server.close(() => {
      console.info('Server closed');
      process.exit(1);
    });
  else process.exit(1);
};

const unexpectedErrorHandler = (error: unknown) => {
  console.error(error);
  void sendProcessErrorToSlack(error)
    .catch((e) => {
      console.error('Slack process error notification failed', e);
    })
    .finally(() => {
      exitHandler();
    });
};

process.on('uncaughtException', unexpectedErrorHandler);
process.on('unhandledRejection', unexpectedErrorHandler);

process.on('SIGTERM', () => {
  console.info('SIGTERM received');
  if (server) server.close();
});

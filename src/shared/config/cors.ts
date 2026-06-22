import { CorsOptions } from 'cors';
import config from './config';

const NODE_ENV = config.env || 'development';

let corsOptions: CorsOptions;

if (NODE_ENV === 'development') {
  corsOptions = {
    origin: true,
    credentials: true,
  };
} else {
  const rawOrigins = config.corsOrigin?.split(',').map((o) => o.trim()) || [];

  const exactOrigins = new Set<string>();
  const wildcardRegex: RegExp[] = [];

  for (const origin of rawOrigins)
    if (origin.startsWith('*.')) {
      const domain = origin.replace('*.', '').replace('.', '\\.');
      wildcardRegex.push(
        new RegExp(`^https?:\\/\\/([a-z0-9-]+\\.)*${domain}$`, 'i'),
      );
    } else {
      exactOrigins.add(origin);
    }

  corsOptions = {
    origin(origin, callback) {
      if (!origin) return callback(null, true);

      if (exactOrigins.has(origin)) return callback(null, true);

      for (const regex of wildcardRegex)
        if (regex.test(origin)) return callback(null, true);

      callback(new Error('Not allowed by CORS'));
    },
    credentials: true,
  };
}

export { corsOptions };

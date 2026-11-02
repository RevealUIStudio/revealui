import config from '@revealui/config';
import { buildConfig, universalPostgresAdapter } from '@revealui/core';
import { Projects } from './src/collections/Projects';

export default buildConfig({
  serverURL: config.reveal.publicServerURL || 'http://localhost:4000',
  secret: config.reveal.secret,
  db: universalPostgresAdapter({ connectionString: config.database.url }),
  admin: {
    user: 'users',
  },
  collections: [Projects],
  globals: [],
  plugins: [],
});

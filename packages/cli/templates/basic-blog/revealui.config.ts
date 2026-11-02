import config from '@revealui/config';
import { buildConfig, universalPostgresAdapter } from '@revealui/core';
import { Posts } from './src/collections/Posts';

export default buildConfig({
  serverURL: config.reveal.publicServerURL || 'http://localhost:4000',
  secret: config.reveal.secret,
  db: universalPostgresAdapter({ connectionString: config.database.url }),
  admin: {
    user: 'users',
  },
  collections: [Posts],
  globals: [],
  plugins: [],
});

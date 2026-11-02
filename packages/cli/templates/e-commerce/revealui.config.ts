import config from '@revealui/config';
import { buildConfig, universalPostgresAdapter } from '@revealui/core';
import { Orders } from './src/collections/Orders';
import { Products } from './src/collections/Products';

export default buildConfig({
  serverURL: config.reveal.publicServerURL || 'http://localhost:4000',
  secret: config.reveal.secret,
  db: universalPostgresAdapter({ connectionString: config.database.url }),
  admin: {
    user: 'users',
  },
  collections: [Products, Orders],
  globals: [],
  plugins: [],
});

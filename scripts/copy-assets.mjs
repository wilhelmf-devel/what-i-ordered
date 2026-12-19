// Copies non-TypeScript assets (SQL migrations, templates, static files, i18n) from src/ to dist/.
import { cpSync } from 'node:fs';

const ASSET = /\.(sql|eta|css|js|json|svg|ico)$/;
cpSync('src', 'dist', {
  recursive: true,
  filter: (src) => !src.endsWith('.ts') && (ASSET.test(src) || !src.includes('.')),
});

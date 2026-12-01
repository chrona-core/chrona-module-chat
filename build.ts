import { createHash } from 'node:crypto';
import { buildChronaPage } from '@chrona/web-ui/build-page';

const page = await buildChronaPage({ entry: 'browser-entry.ts', module: 'chat', css: await Bun.file('ui.css').text() });
const artifacts = Object.entries({ 'dist/ui.js': page.javascript, 'dist/ui.css': page.css ?? '' });
await Promise.all(artifacts.map(([path, contents]) => Bun.write(path, contents)));
const material = await Bun.file('chrona-material.json').json();
material.artifacts = artifacts.map(([path, contents]) => ({ path, sha256: createHash('sha256').update(contents).digest('hex') }));
await Bun.write('chrona-material.json', JSON.stringify(material, null, 2) + '\n');

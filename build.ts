import { buildChronaPage } from './test-support/build-page.js';

const page = await buildChronaPage({ entry: 'browser-entry.ts', module: 'chat', css: await Bun.file('ui.css').text() });
await Promise.all([Bun.write('dist/ui.js', page.javascript), Bun.write('dist/ui.css', page.css ?? '')]);
